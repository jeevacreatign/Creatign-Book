// One-off: records bank statements in the books from a spec file kept on the server (never in git).
//
//   sudo ./deploy/oracle/run-oneoff.sh bank-feed /path/to/spec.json
//
// Every statement line becomes a statement line in Banking and is then categorized (expense,
// drawings, transfer...) or matched to a client payment or journal created for it, so each bank
// account in the books ends with exactly the balance on the statement. Steps:
//  1. saves a full backup of the books (BACKUP_DIR/before-bank-feed-<time>.json)
//  2. stops if any listed account already has statement lines (the feed was already recorded)
//  3. creates the accounts and clients the spec lists, applies account edits and note fixes,
//     marks listed drafts as sent, removes the old entries the statements replace (each checked
//     by id, date and amount), adds the extra entries and corrects the opening balance
//  4. adds and categorizes every statement line, then any small write-offs
//  5. checks each account's balance against the statement; on any failure or mismatch the
//     backup is restored, so the books end exactly as they were
process.env.AUTH_DISABLED = '1'; // this process only, reachable only on 127.0.0.1 inside the container
process.env.MAIL_TRANSPORT = 'outbox';
process.env.FX_AUTO_REFRESH = '0';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

type Ref = string; // an id, or "@key" for something this spec creates
type Action = {
  as: string;
  account?: Ref;
  offset?: Ref;
  other?: Ref;
  contact?: Ref;
  allocations?: { number: string; amount: number }[];
  tds?: number;
  amount?: number;
  exchangeRate?: number;
  notes?: string;
};
type Line = { date: string; description: string; reference?: string | null; deposit: number; withdrawal: number; action: Action };
type Spec = {
  title?: string;
  accounts?: ({ key: string; name: string; type: string; subType: string } & Record<string, unknown>)[];
  contacts?: { key: string; displayName: string; kind: 'customer' | 'vendor' }[];
  accountUpdates?: { id: Ref; patch: Record<string, unknown> }[];
  noteReplacements?: { number: string; contact: Ref; from: string; to: string }[];
  markSent?: { number: string; contact: Ref }[];
  removals?: { type: 'payment' | 'expense'; id: string; date: string; amount: number }[];
  extraRecords?: ({ type: 'payment'; contact: Ref; date: string; amount: number; depositTo: Ref; allocations: { number: string; amount: number }[]; notes?: string } | { type: 'expense'; date: string; amount: number; account: Ref; paidThrough: Ref; notes?: string })[];
  openingAdjust?: { account: Ref; asOf: string; balance: number; offset: Ref; notes: string };
  statements: { account: Ref; lines: Line[] }[];
  writeOffs?: { number: string; contact: Ref; date: string; reason: string }[];
  expectBalances?: { account: Ref; date: string; balance: number }[];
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

// ---------------------------------------------------------------- 1. backup
const dir = process.env.BACKUP_DIR || '/data/backups';
fs.mkdirSync(dir, { recursive: true });
const backupFile = path.join(dir, `before-bank-feed-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(backupFile, JSON.stringify(await call('GET', '/admin/backup')));
console.log(`Backup saved: ${backupFile}`);

// An account id written into the spec from a test copy can differ on the live books (an account
// another tool created there gets its own id). spec.accountIdsByName maps such an id to the
// account's name; every use of the id in the spec is swapped for the live account's id.
if (spec.accountIdsByName) {
  const live = (await call('GET', '/accounts')) as { id: string; name: string }[];
  const swap = new Map<string, string>();
  for (const [oldId, name] of Object.entries(spec.accountIdsByName as Record<string, string>)) {
    const hit = live.filter((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
    if (hit.length !== 1) await finish(1, `Stopped: expected one account named "${name}" but found ${hit.length}. Nothing was changed.`);
    if (hit[0].id !== oldId) swap.set(oldId, hit[0].id);
  }
  const walk = (o: unknown): unknown =>
    typeof o === 'string' ? (swap.get(o) ?? o) : Array.isArray(o) ? o.map(walk) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, walk(v)])) : o;
  Object.assign(spec, walk(spec));
  for (const [a, b] of swap) console.log(`Using live account id ${b} for ${a}`);
}

const keys = new Map<string, string>();
const ref = (r?: Ref) => {
  if (!r) return undefined;
  if (!r.startsWith('@')) return r;
  const id = keys.get(r.slice(1));
  if (!id) throw new Error(`Unknown reference ${r}`);
  return id;
};

// ---------------------------------------------------------------- 2. already done?
{
  const accounts = (await call('GET', '/accounts')) as { id: string; name: string }[];
  for (const a of spec.accounts ?? []) {
    const found = accounts.find((x) => x.name.toLowerCase() === a.name.toLowerCase());
    if (found) keys.set(a.key, found.id);
  }
  for (const s of spec.statements) {
    let id: string | undefined;
    try {
      id = ref(s.account);
    } catch {
      continue; // created below, so it has no lines yet
    }
    const lines = (await call('GET', `/banking/accounts/${id}/statement-lines?status=all`)) as unknown[];
    if (lines.length) await finish(0, `Stopped: ${accounts.find((a) => a.id === id)?.name} already has ${lines.length} statement lines, so this feed looks recorded already. Nothing was changed.`);
  }
}

const log: string[] = [];
try {
  // ---------------------------------------------------------------- 3. set-up
  const existingCodes = new Set(((await call('GET', '/accounts')) as { code?: string }[]).map((a) => a.code));
  let code = 7100;
  for (const a of spec.accounts ?? []) {
    if (keys.has(a.key)) continue;
    while (existingCodes.has(String(code))) code++;
    const { key, ...body } = a;
    const created = await call('POST', '/accounts', { ...body, code: String(code), active: true });
    existingCodes.add(String(code));
    keys.set(key, created.id);
    log.push(`Added account: ${a.name}`);
  }
  const clients = (await call('GET', '/contacts?status=all')) as { id: string; displayName: string }[];
  for (const c of spec.contacts ?? []) {
    const found = clients.find((x) => x.displayName.toLowerCase() === c.displayName.toLowerCase());
    const id = found?.id ?? (await call('POST', '/contacts', { kind: c.kind, customerType: 'business', displayName: c.displayName, paymentTerms: 'due_on_receipt', billingAddress: {}, shippingAddress: {} })).id;
    keys.set(c.key, id);
    if (!found) log.push(`Added client: ${c.displayName}`);
  }
  for (const u of spec.accountUpdates ?? []) {
    const id = ref(u.id)!;
    const a = ((await call('GET', '/accounts')) as Record<string, unknown>[]).find((x) => x.id === id);
    if (!a) throw new Error(`Account ${id} not found`);
    await call('PUT', `/accounts/${id}`, { ...a, ...u.patch });
    log.push(`Updated account: ${a.name}`);
  }

  type Doc = { id: string; number: string; contactId: string; status: string; balance: number; customerNotes?: string; kind: string };
  const allDocs = async () => (await call('GET', '/docs?kind=invoice&status=all')) as Doc[];
  const findDoc = async (number: string, contact: Ref) => {
    const d = (await allDocs()).find((x) => x.number === number && x.contactId === ref(contact));
    if (!d) throw new Error(`Invoice ${number} not found`);
    return d;
  };
  for (const n of spec.noteReplacements ?? []) {
    const d = await findDoc(n.number, n.contact);
    const full = await call('GET', `/docs/${d.id}`);
    if ((full.customerNotes ?? '').includes(n.from)) {
      await call('PUT', `/docs/${d.id}`, { customerNotes: full.customerNotes.split(n.from).join(n.to) });
      log.push(`${n.number}: notes now say ${n.to} (was ${n.from})`);
    }
  }
  for (const m of spec.markSent ?? []) {
    const d = await findDoc(m.number, m.contact);
    if (d.status === 'draft') {
      await call('POST', `/docs/${d.id}/actions/mark_sent`, {});
      log.push(`${m.number}: marked as sent`);
    }
  }

  // old entries the statements replace: each must still be exactly as expected
  const payments = (await call('GET', '/payments-received')) as { id: string; date: string; amount: number }[];
  const expenses = (await call('GET', '/expenses')) as { id: string; date: string; amount: number }[];
  for (const rm of spec.removals ?? []) {
    const rec = (rm.type === 'payment' ? payments : expenses).find((x) => x.id === rm.id);
    if (!rec || rec.date !== rm.date || Math.abs(rec.amount - rm.amount) > 0.004) throw new Error(`The ${rm.type} of ${rm.amount} on ${rm.date} is no longer as expected (edited since?)`);
  }
  for (const rm of spec.removals ?? []) await call('DELETE', `/${rm.type === 'payment' ? 'payments-received' : 'expenses'}/${rm.id}`);
  if (spec.removals?.length) log.push(`Replaced ${spec.removals.length} entries from Zoho with the bank's own lines`);

  const allocs = async (contact: Ref, list: { number: string; amount: number }[] = []) =>
    Promise.all(list.map(async (a) => ({ docId: (await findDoc(a.number, contact)).id, amount: a.amount })));
  for (const x of spec.extraRecords ?? []) {
    if (x.type === 'payment') {
      await call('POST', '/payments-received', { contactId: ref(x.contact), amount: x.amount, date: x.date, mode: 'Bank Transfer', depositToAccountId: ref(x.depositTo), allocations: await allocs(x.contact, x.allocations), notes: x.notes });
    } else {
      await call('POST', '/expenses', { date: x.date, accountId: ref(x.account), amount: x.amount, paidThroughAccountId: ref(x.paidThrough), notes: x.notes });
    }
  }

  const balanceOf = async (accountId: string, date: string) => {
    const tb = await call('GET', `/reports/trial-balance?to=${date}`);
    const row = (tb.rows as { accountId: string; debit: number; credit: number }[]).find((x) => x.accountId === accountId);
    return row ? r2(row.debit - row.credit) : 0;
  };
  if (spec.openingAdjust) {
    const o = spec.openingAdjust;
    const acc = ref(o.account)!;
    const diff = r2(o.balance - (await balanceOf(acc, o.asOf)));
    if (Math.abs(diff) >= 0.005) {
      const lines = diff > 0
        ? [{ accountId: acc, debit: diff, credit: 0 }, { accountId: ref(o.offset), debit: 0, credit: diff }]
        : [{ accountId: ref(o.offset), debit: -diff, credit: 0 }, { accountId: acc, debit: 0, credit: -diff }];
      await call('POST', '/manual-journals', { date: o.asOf, notes: o.notes, status: 'published', lines });
      log.push(`Opening balance on ${o.asOf} corrected by ${money(diff)}`);
    }
  }

  // ---------------------------------------------------------------- 4. statement lines
  type Pending = Line & { accountId: string; lineId: string; order: number };
  const pending: Pending[] = [];
  let order = 0;
  for (const s of spec.statements) {
    const accountId = ref(s.account)!;
    for (const l of s.lines) {
      const sl = await call('POST', `/banking/accounts/${accountId}/statement-lines`, { date: l.date, description: l.description, reference: l.reference || undefined, deposit: l.deposit || undefined, withdrawal: l.withdrawal || undefined });
      pending.push({ ...l, accountId, lineId: sl.id, order: order++ });
    }
  }
  // a transfer is recorded once, on its outgoing side, and the incoming line is matched to it
  pending.sort((a, b) => a.date.localeCompare(b.date) || Number(a.action.as === 'match_transfer') - Number(b.action.as === 'match_transfer') || a.order - b.order);

  type Entry = { journalId: string; sourceId?: string; date: string; deposit: number; withdrawal: number };
  const findEntry = async (l: Pending, pick: (e: Entry) => boolean) => {
    const amt = l.deposit || l.withdrawal;
    const list = (await call('GET', `/banking/statement-lines/${l.lineId}/search?min=${amt}&max=${amt}&from=${l.date}&to=${l.date}`)) as Entry[];
    const e = list.find(pick);
    if (!e) throw new Error(`No book entry to match the ${l.date} line of ${money(amt)} (${l.description.slice(0, 60)})`);
    return e;
  };
  const counts: Record<string, number> = {};
  for (const l of pending) {
    const a = l.action;
    const amount = l.deposit || l.withdrawal;
    counts[a.as] = (counts[a.as] ?? 0) + 1;
    if (a.as === 'customer_payment') {
      const p = await call('POST', '/payments-received', {
        contactId: ref(a.contact), amount: a.amount ?? amount, exchangeRate: a.exchangeRate, date: l.date, mode: 'Bank Transfer', depositToAccountId: l.accountId,
        referenceNumber: l.reference || undefined, notes: a.notes, tdsDeducted: (a.tds ?? 0) > 0, tdsAmount: a.tds ?? 0, allocations: await allocs(a.contact!, a.allocations),
      });
      const e = await findEntry(l, (x) => x.sourceId === p.id);
      await call('POST', `/banking/statement-lines/${l.lineId}/match`, { journalId: e.journalId });
    } else if (a.as === 'journal') {
      const bankSide = l.deposit ? { accountId: l.accountId, debit: amount, credit: 0 } : { accountId: l.accountId, debit: 0, credit: amount };
      const otherSide = l.deposit ? { accountId: ref(a.other), debit: 0, credit: amount } : { accountId: ref(a.other), debit: amount, credit: 0 };
      const j = await call('POST', '/manual-journals', { date: l.date, notes: a.notes || l.description.slice(0, 200), status: 'published', lines: [bankSide, otherSide] });
      const e = await findEntry(l, (x) => x.journalId === j.id || x.sourceId === j.id);
      await call('POST', `/banking/statement-lines/${l.lineId}/match`, { journalId: e.journalId });
    } else if (a.as === 'match_transfer') {
      const e = await findEntry(l, () => true);
      await call('POST', `/banking/statement-lines/${l.lineId}/match`, { journalId: e.journalId });
    } else {
      await call('POST', `/banking/statement-lines/${l.lineId}/categorize`, { as: a.as, offsetAccountId: ref(a.account ?? a.offset), description: a.notes || undefined, referenceNumber: l.reference || undefined });
    }
  }
  log.push(`Recorded ${pending.length} statement lines: ${Object.entries(counts).map(([k, v]) => `${v} ${k.replace(/_/g, ' ')}`).join(', ')}`);

  for (const w of spec.writeOffs ?? []) {
    const d = await findDoc(w.number, w.contact);
    if (d.balance > 0 && d.balance < 1) {
      await call('POST', `/docs/${d.id}/actions/write_off`, { date: w.date, reason: w.reason });
      log.push(`${w.number}: wrote off ${money(d.balance)} (${w.reason})`);
    }
  }

  // ---------------------------------------------------------------- 5. check
  const wrong: string[] = [];
  const names = new Map(((await call('GET', '/accounts')) as { id: string; name: string }[]).map((a) => [a.id, a.name]));
  for (const x of spec.expectBalances ?? []) {
    const id = ref(x.account)!;
    const got = await balanceOf(id, x.date);
    const line = `${names.get(id)}: ${money(got)} on ${x.date} (statement ${money(x.balance)})`;
    if (Math.abs(got - x.balance) > 0.005) wrong.push(line);
    else log.push(`OK  ${line}`);
  }
  if (wrong.length) throw new Error(`balances differ from the statements:\n  ${wrong.join('\n  ')}`);
} catch (e) {
  await call('POST', '/admin/restore', { backup: JSON.parse(fs.readFileSync(backupFile, 'utf8')), confirm: 'RESTORE' });
  await finish(1, `${log.join('\n')}\nStopped: ${(e as Error).message}\nThe books were put back exactly as before.`);
}
if (process.env.TEST_DUMP) fs.writeFileSync(process.env.TEST_DUMP, JSON.stringify(await call('GET', '/admin/backup')));
await finish(0, `${log.join('\n')}\nDone.`);
