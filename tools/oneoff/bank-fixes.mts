// One-off: corrects how recorded bank statement lines were booked, from a spec file kept on the
// server (never in git). Run on the VM with:
//   sudo ./deploy/oracle/run-oneoff.sh bank-fixes /path/to/spec.json
//
// It
//  1. saves a full backup of the books first (BACKUP_DIR/before-bank-fixes-<time>.json) and stops if
//     the spec's marker note is already in the books (the fixes look applied),
//  2. adds the accounts and clients the spec lists, marks listed drafts as sent, applies listed
//     invoice edits (each checked against its expected total first) and adds listed invoices,
//  3. re-books listed statement lines: each line is found by account, date, amount and a piece of
//     its description; what it was booked as is removed (a client payment only if no invoice uses
//     it) and the line is booked again as the spec says,
//  4. applies listed existing payments to invoices, records listed expenses and posts listed journals,
//  5. checks that bank balances, the tax accounts and any listed account balances are as expected;
//     on any failure the backup is restored, so the books end exactly as they were.
//
// Account and client references: an id, "@key" for one this spec creates, or "name:<exact name>".
process.env.AUTH_DISABLED = '1'; // this process only, reachable only on 127.0.0.1 inside the container
process.env.MAIL_TRANSPORT = 'outbox';
process.env.FX_AUTO_REFRESH = '0';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

type Ref = string;
type Alloc = { number: string; amount: number };
type LineRef = { account: Ref; date: string; amount: number; match: string };
type Action = { as: string; account?: Ref; contact?: Ref; allocations?: Alloc[]; notes?: string };
type Spec = {
  title?: string;
  marker: string; // text put in the first journal's notes; if found, the run stops
  accounts?: ({ key: string; name: string; type: string; subType: string } & Record<string, unknown>)[];
  contacts?: { key: string; displayName: string; kind: 'customer' | 'vendor' }[];
  markSent?: { number: string; contact: Ref }[];
  docUpdates?: { number: string; contact: Ref; expectTotal: number; patch: Record<string, unknown>; why: string }[];
  // expectTotal / expectTax: what the invoice must come to; with neither, the lines' rates and no tax.
  invoices?: { number: string; contact: Ref; date: string; subject?: string; notes?: string; gstTreatment?: string; placeOfSupply?: string; expectTotal?: number; expectTax?: number; lines: { name: string; description?: string; rate: number; taxId: string; account?: Ref; itemId?: string; hsnSac?: string }[] }[];
  relines?: { line: LineRef; action: Action }[];
  applyPayments?: { line: LineRef; allocations: Alloc[] }[];
  expenses?: { date: string; account: Ref; amount: number; paidThrough: Ref; notes?: string; reference?: string }[];
  journals?: { date: string; notes: string; lines: { account: Ref; debit?: number; credit?: number }[] }[];
  expectBalances?: { account: Ref; date: string; balance: number }[];
  taxAccountsUnchanged?: Ref[];
};
const spec = JSON.parse(fs.readFileSync(process.argv[2] || '/spec.json', 'utf8')) as Spec;

const appMod = await import('../../server/app.ts');
const dbMod = await import('../../server/db.ts');
await dbMod.initDb();
appMod.boot();
const server = appMod.createApp().listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

async function call(method: string, url: string, body?: unknown) {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!r.ok) throw new Error(`${method} ${url}: ${data?.error || text}`);
  return data;
}
async function finish(code: number, msg: string): Promise<never> {
  console.log(msg);
  server.close();
  await dbMod.flushDb();
  await dbMod.closeDb();
  process.exit(code);
}
const r2 = (x: number) => Math.round(x * 100) / 100;
const money = (x: number) => x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

if (process.env.TEST_RESTORE) await call('POST', '/admin/restore', { backup: JSON.parse(fs.readFileSync(process.env.TEST_RESTORE, 'utf8')), confirm: 'RESTORE' });

// ---------------------------------------------------------------- 1. backup, already done?
const dir = process.env.BACKUP_DIR || '/data/backups';
fs.mkdirSync(dir, { recursive: true });
const backupFile = path.join(dir, `before-bank-fixes-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(backupFile, JSON.stringify(await call('GET', '/admin/backup')));
console.log(`Backup saved: ${backupFile}`);
{
  const mjs = (await call('GET', '/manual-journals')) as { notes?: string }[];
  if (mjs.some((j) => (j.notes ?? '').includes(spec.marker))) await finish(0, 'Stopped: these fixes look applied already. Nothing was changed.');
}

type Named = { id: string; name?: string; displayName?: string };
const keys = new Map<string, string>();
let accounts: Named[] = [];
let contacts: Named[] = [];
const reload = async () => {
  accounts = await call('GET', '/accounts');
  contacts = await call('GET', '/contacts?status=all');
};
const byName = (list: Named[], name: string, what: string) => {
  const hit = list.filter((x) => (x.name ?? x.displayName ?? '').trim().toLowerCase() === name.trim().toLowerCase());
  if (hit.length !== 1) throw new Error(`Expected one ${what} named "${name}", found ${hit.length}`);
  return hit[0].id;
};
const acc = (r?: Ref) => (!r ? undefined : r.startsWith('@') ? keys.get(r.slice(1)) ?? fail(`Unknown ${r}`) : r.startsWith('name:') ? byName(accounts, r.slice(5), 'account') : r);
const con = (r?: Ref) => (!r ? undefined : r.startsWith('@') ? keys.get(r.slice(1)) ?? fail(`Unknown ${r}`) : r.startsWith('name:') ? byName(contacts, r.slice(5), 'client') : r);
function fail(m: string): never {
  throw new Error(m);
}

const balanceOf = async (accountId: string, date: string) => {
  const tb = await call('GET', `/reports/trial-balance?to=${date}`);
  const row = (tb.rows as { accountId: string; debit: number; credit: number }[]).find((x) => x.accountId === accountId);
  return row ? r2(row.debit - row.credit) : 0;
};
const today = new Date().toISOString().slice(0, 10);

const log: string[] = [];
try {
  await reload();
  // snapshot of what must not move: every bank account and the tax accounts
  const banks = ((await call('GET', '/banking/accounts')) as { id: string; name: string }[]).map((b) => b.id);
  const watch = [...new Set([...banks, ...(spec.taxAccountsUnchanged ?? []).map((r) => acc(r)!)])];
  const before = new Map<string, number>();
  for (const id of watch) before.set(id, await balanceOf(id, today));

  // ---------------------------------------------------------------- 2. set-up
  const codes = new Set(accounts.map((a) => (a as { code?: string }).code));
  let code = 7200;
  for (const a of spec.accounts ?? []) {
    const found = accounts.find((x) => (x.name ?? '').toLowerCase() === a.name.toLowerCase());
    if (found) {
      keys.set(a.key, found.id);
      continue;
    }
    while (codes.has(String(code))) code++;
    const { key, ...body } = a;
    const created = await call('POST', '/accounts', { ...body, code: String(code), active: true });
    codes.add(String(code));
    keys.set(key, created.id);
    log.push(`Added account: ${a.name}`);
  }
  for (const c of spec.contacts ?? []) {
    const found = contacts.find((x) => (x.displayName ?? '').toLowerCase() === c.displayName.toLowerCase());
    const id = found?.id ?? (await call('POST', '/contacts', { kind: c.kind, customerType: 'business', displayName: c.displayName, paymentTerms: 'due_on_receipt', billingAddress: {}, shippingAddress: {} })).id;
    keys.set(c.key, id);
    if (!found) log.push(`Added client: ${c.displayName}`);
  }
  await reload();

  type Doc = { id: string; number: string; contactId: string; status: string; total: number; balance: number };
  const findDoc = async (number: string, contact: Ref) => {
    const d = ((await call('GET', '/docs?kind=invoice&status=all')) as Doc[]).find((x) => x.number === number && x.contactId === con(contact));
    if (!d) throw new Error(`Invoice ${number} not found`);
    return d;
  };
  const allocs = async (contact: Ref, list: Alloc[] = []) => Promise.all(list.map(async (a) => ({ docId: (await findDoc(a.number, contact)).id, amount: a.amount })));

  for (const m of spec.markSent ?? []) {
    const d = await findDoc(m.number, m.contact);
    if (d.status === 'draft') {
      await call('POST', `/docs/${d.id}/actions/mark_sent`, {});
      log.push(`${m.number}: marked as sent`);
    }
  }
  for (const u of spec.docUpdates ?? []) {
    const d = await findDoc(u.number, u.contact);
    if (Math.abs(d.total - u.expectTotal) > 0.004) throw new Error(`${u.number} total is ${money(d.total)}, expected ${money(u.expectTotal)} (edited since?)`);
    const after = await call('PUT', `/docs/${d.id}`, u.patch);
    log.push(`${u.number}: ${u.why} (total now ${money(after.total)})`);
  }
  const counterBefore = (await call('GET', '/docs/next-number?kind=invoice')).number;
  for (const inv of spec.invoices ?? []) {
    const d = await call('POST', '/docs', {
      kind: 'invoice', mode: 'draft', number: inv.number, contactId: con(inv.contact), date: inv.date, dueDate: inv.date, paymentTerms: 'due_on_receipt', subject: inv.subject, customerNotes: inv.notes,
      gstTreatment: inv.gstTreatment, placeOfSupply: inv.placeOfSupply,
      lineItems: inv.lines.map((l) => ({ name: l.name, description: l.description, quantity: 1, rate: l.rate, taxId: l.taxId, accountId: acc(l.account), itemId: l.itemId, hsnSac: l.hsnSac })),
    });
    const total = inv.expectTotal ?? inv.lines.reduce((s, l) => s + l.rate, 0);
    const tax = inv.expectTax ?? 0;
    if (Math.abs(d.total - total) > 0.004 || Math.abs((d.taxAmount ?? 0) - tax) > 0.004) throw new Error(`${inv.number} came out at ${money(d.total)} with tax ${money(d.taxAmount ?? 0)}, expected ${money(total)} with tax ${money(tax)}`);
    await call('POST', `/docs/${d.id}/actions/mark_sent`, {});
    log.push(`${inv.number}: added for ${money(d.total)}, dated ${inv.date}, ${tax ? `GST ${money(tax)}` : 'no GST'}`);
  }
  if (spec.invoices?.length) log.push(`Next invoice number the app suggests: ${(await call('GET', '/docs/next-number?kind=invoice')).number} (was ${counterBefore})`);

  // ---------------------------------------------------------------- 3. re-book statement lines
  type SL = { id: string; accountId: string; date: string; description: string; reference?: string; deposit: number; withdrawal: number; status: string; match?: { type: string; id: string; journalId?: string } };
  const linesCache = new Map<string, SL[]>();
  const findLine = async (r: LineRef) => {
    const accountId = acc(r.account)!;
    if (!linesCache.has(accountId)) linesCache.set(accountId, await call('GET', `/banking/accounts/${accountId}/statement-lines?status=all`));
    const hit = linesCache.get(accountId)!.filter((l) => l.date === r.date && Math.abs((l.deposit || l.withdrawal) - r.amount) < 0.005 && l.description.replace(/\s+/g, '').toUpperCase().includes(r.match.replace(/\s+/g, '').toUpperCase()));
    if (hit.length !== 1) throw new Error(`Expected one statement line on ${r.date} for ${money(r.amount)} containing "${r.match}", found ${hit.length}`);
    return (await call('GET', `/banking/statement-lines/${hit[0].id}`)) as SL;
  };
  const counts: Record<string, number> = {};
  for (const x of spec.relines ?? []) {
    const l = await findLine(x.line);
    const amount = l.deposit || l.withdrawal;
    // remove what the line was booked as
    if (l.status === 'matched' && l.match?.type === 'payment_received') {
      const p = await call('GET', `/payments-received/${l.match.id}`);
      if ((p.allocations ?? []).length || (p.creditApplications ?? []).length || (p.refunds ?? []).length) throw new Error(`The ${l.date} payment of ${money(amount)} is already used against an invoice; not changing it`);
      await call('POST', `/banking/statement-lines/${l.id}/uncategorize`, {});
      await call('DELETE', `/payments-received/${p.id}`);
    } else if (l.status === 'categorized') {
      await call('POST', `/banking/statement-lines/${l.id}/uncategorize`, {});
    } else {
      throw new Error(`The ${l.date} line of ${money(amount)} is ${l.status}${l.match ? ` (${l.match.type})` : ''}; not changing it`);
    }
    // book it again
    const a = x.action;
    if (a.as === 'customer_payment') {
      const p = await call('POST', '/payments-received', { contactId: con(a.contact), amount, date: l.date, mode: 'Bank Transfer', depositToAccountId: l.accountId, referenceNumber: l.reference || undefined, notes: a.notes, allocations: await allocs(a.contact!, a.allocations) });
      const list = (await call('GET', `/banking/statement-lines/${l.id}/search?min=${amount}&max=${amount}&from=${l.date}&to=${l.date}`)) as { journalId: string; sourceId?: string }[];
      const e = list.find((y) => y.sourceId === p.id) ?? fail(`No book entry for the new ${l.date} payment`);
      await call('POST', `/banking/statement-lines/${l.id}/match`, { journalId: e.journalId });
    } else {
      await call('POST', `/banking/statement-lines/${l.id}/categorize`, { as: a.as, offsetAccountId: acc(a.account), contactId: con(a.contact), description: a.notes || undefined, referenceNumber: l.reference || undefined });
    }
    counts[a.as] = (counts[a.as] ?? 0) + 1;
  }
  if (spec.relines?.length) log.push(`Re-booked ${spec.relines.length} bank lines: ${Object.entries(counts).map(([k, v]) => `${v} ${k.replace(/_/g, ' ')}`).join(', ')}`);

  // ---------------------------------------------------------------- 4. payments onto invoices, journals
  for (const x of spec.applyPayments ?? []) {
    const l = await findLine(x.line);
    if (l.match?.type !== 'payment_received') throw new Error(`The ${l.date} line is not a client payment`);
    const p = await call('GET', `/payments-received/${l.match.id}`);
    if ((p.allocations ?? []).length) throw new Error(`The ${l.date} payment is already applied to an invoice`);
    const { invoices: _i, journals: _j, contact: _c, contactName: _n, ...body } = p;
    await call('PUT', `/payments-received/${p.id}`, { ...body, allocations: await allocs(p.contactId, x.allocations) });
    log.push(`${l.date} payment of ${money(l.deposit)} applied to ${x.allocations.map((a) => a.number).join(', ')}`);
  }
  if (spec.expenses?.length) {
    let total = 0;
    for (const x of spec.expenses) {
      await call('POST', '/expenses', { date: x.date, accountId: acc(x.account), amount: x.amount, paidThroughAccountId: acc(x.paidThrough), notes: x.notes, invoiceNumber: x.reference });
      total += x.amount;
    }
    log.push(`Recorded ${spec.expenses.length} expenses for ${money(r2(total))}`);
  }
  for (const [i, j] of (spec.journals ?? []).entries()) {
    const notes = i === 0 ? `${j.notes} [${spec.marker}]` : j.notes;
    await call('POST', '/manual-journals', { date: j.date, notes, status: 'published', lines: j.lines.map((y) => ({ accountId: acc(y.account), debit: y.debit ?? 0, credit: y.credit ?? 0 })) });
    log.push(`Journal ${j.date}: ${j.notes}`);
  }

  // ---------------------------------------------------------------- 5. check
  const names = new Map(((await call('GET', '/accounts')) as Named[]).map((a) => [a.id, a.name]));
  const wrong: string[] = [];
  for (const id of watch) {
    const now = await balanceOf(id, today);
    if (Math.abs(now - before.get(id)!) > 0.005) wrong.push(`${names.get(id)} moved from ${money(before.get(id)!)} to ${money(now)}`);
  }
  if (!wrong.length) log.push(`OK  ${banks.length} bank balances and ${watch.length - banks.length} tax accounts unchanged`);
  for (const x of spec.expectBalances ?? []) {
    const id = acc(x.account)!;
    const got = await balanceOf(id, x.date);
    const line = `${names.get(id)}: ${money(got)} on ${x.date} (expected ${money(x.balance)})`;
    if (Math.abs(got - x.balance) > 0.005) wrong.push(line);
    else log.push(`OK  ${line}`);
  }
  if (wrong.length) throw new Error(`checks failed:\n  ${wrong.join('\n  ')}`);
} catch (e) {
  await call('POST', '/admin/restore', { backup: JSON.parse(fs.readFileSync(backupFile, 'utf8')), confirm: 'RESTORE' });
  await finish(1, `${log.join('\n')}\nStopped: ${(e as Error).message}\nThe books were put back exactly as before.`);
}
if (process.env.TEST_DUMP) fs.writeFileSync(process.env.TEST_DUMP, JSON.stringify(await call('GET', '/admin/backup')));
await finish(0, `${log.join('\n')}\nDone.`);
