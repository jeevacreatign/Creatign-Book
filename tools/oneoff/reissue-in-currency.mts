// One-off: re-issue a client's draft invoices in another currency (for example USD for an
// overseas client), from a spec file that stays on the server and never goes to GitHub.
//
//   sudo ./deploy/oracle/run-oneoff.sh reissue-in-currency /path/to/spec.json
//
// Spec: { client, currency, gstTreatment?, bankAccount?: { name, accountNumber, bankName, ifsc,
//         description? }, invoices: [{ number, date, dueDate, exchangeRate, expectTotal, subject?,
//         notes?, lines: [[name, sac|null, qty, rate, description?], ...] }] }
//
//  1. saves a full backup of the books first (BACKUP_DIR/before-reissue-<time>.json)
//  2. changes nothing unless every listed invoice exists as a draft and the client has no
//     other invoices, quotes or payments (a client's currency can only change when it has none)
//  3. deletes those drafts, switches the client's currency, recreates them as drafts
//  4. if any total differs from expectTotal, restores the backup and stops
process.env.AUTH_DISABLED = '1'; // this process only, reachable only on 127.0.0.1 inside the container
process.env.MAIL_TRANSPORT = 'outbox';
process.env.FX_AUTO_REFRESH = '0';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

type Line = [string, string | null, number, number, string?];
type Spec = {
  client: string;
  currency: string;
  gstTreatment?: string;
  bankAccount?: { name: string; accountNumber: string; bankName: string; ifsc: string; description?: string };
  invoices: { number: string; date: string; dueDate: string; exchangeRate: number; expectTotal: number; subject?: string; notes?: string; lines: Line[] }[];
};
const specPath = process.argv[2] || '/spec.json';
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8')) as Spec;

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

// a test run can start from a backup file instead of the live database
if (process.env.TEST_RESTORE) await call('POST', '/admin/restore', { backup: JSON.parse(fs.readFileSync(process.env.TEST_RESTORE, 'utf8')), confirm: 'RESTORE' });

// ---------------------------------------------------------------- 1. backup
const dir = process.env.BACKUP_DIR || '/data/backups';
fs.mkdirSync(dir, { recursive: true });
const backupFile = path.join(dir, `before-reissue-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(backupFile, JSON.stringify(await call('GET', '/admin/backup')));
console.log(`Backup saved: ${backupFile}`);

// ---------------------------------------------------------------- 2. checks
type Doc = { id: string; number: string; status: string; kind: string; total: number; contactId: string; currencyCode?: string; exchangeRate?: number };
const numbers = spec.invoices.map((i) => i.number);
const clients = (await call('GET', '/contacts?kind=customer&status=all')) as { id: string; displayName: string; currencyCode: string }[];
const client = clients.find((c) => c.displayName.trim().toLowerCase() === spec.client.trim().toLowerCase());
if (!client) await finish(1, `Stopped: no client named "${spec.client}". Nothing was changed.`);
const c = client!;
const mine = ((await call('GET', '/docs?status=all')) as Doc[]).filter((d) => d.contactId === c.id);
if (c.currencyCode === spec.currency && numbers.every((n) => mine.some((d) => d.number === n && d.currencyCode === spec.currency))) {
  await finish(0, `Already done: ${c.displayName} is in ${spec.currency} and ${numbers.join(', ')} are in ${spec.currency}. Nothing was changed.`);
}
const targets = mine.filter((d) => d.kind === 'invoice' && numbers.includes(d.number));
const others = mine.filter((d) => !targets.includes(d));
const payments = ((await call('GET', '/payments-received')) as { contactId: string }[]).filter((p) => p.contactId === c.id);
if (targets.length !== numbers.length) await finish(1, `Stopped: expected ${numbers.join(', ')} for ${c.displayName}, found ${targets.map((d) => d.number).join(', ') || 'none'}. Nothing was changed.`);
if (targets.some((d) => d.status !== 'draft')) await finish(1, `Stopped: ${targets.filter((d) => d.status !== 'draft').map((d) => `${d.number} is ${d.status}`).join(', ')}; only drafts are re-issued. Nothing was changed.`);
if (others.length || payments.length) await finish(1, `Stopped: ${c.displayName} has other records (${others.map((d) => `${d.kind} ${d.number}`).join(', ')}${payments.length ? `, ${payments.length} payment(s)` : ''}), so its currency cannot change. Nothing was changed.`);

// ---------------------------------------------------------------- 3. changes
try {
  const currencies = (await call('GET', '/currencies')) as { code: string }[];
  if (!currencies.some((x) => x.code === spec.currency)) await call('POST', '/currencies', { code: spec.currency });

  if (spec.bankAccount) {
    const accounts = (await call('GET', '/accounts')) as { code: string; accountNumber?: string }[];
    if (!accounts.some((a) => a.accountNumber === spec.bankAccount!.accountNumber)) {
      const used = new Set(accounts.map((a) => a.code));
      let code = 1030;
      while (used.has(String(code))) code++;
      await call('POST', '/accounts', { ...spec.bankAccount, code: String(code), type: 'asset', subType: 'bank', currencyCode: 'INR', active: true });
      console.log(`Added bank account: ${spec.bankAccount.name}`);
    }
  }

  for (const d of targets) await call('DELETE', `/docs/${d.id}`);
  console.log(`Deleted the drafts ${numbers.join(', ')}`);
  await call('PUT', `/contacts/${c.id}`, { currencyCode: spec.currency, ...(spec.gstTreatment ? { gstTreatment: spec.gstTreatment } : {}) });
  console.log(`${c.displayName} now billed in ${spec.currency}`);

  const items = (await call('GET', '/items')) as { id: string; name: string }[];
  const itemId = (name: string) => items.find((i) => i.name.trim().toLowerCase() === name.toLowerCase())?.id;
  const results: string[] = [];
  let ok = true;
  for (const inv of spec.invoices) {
    const d = (await call('POST', '/docs', {
      kind: 'invoice', mode: 'draft', contactId: c.id, number: inv.number, date: inv.date, dueDate: inv.dueDate,
      exchangeRate: inv.exchangeRate, gstTreatment: spec.gstTreatment, subject: inv.subject, customerNotes: inv.notes,
      discountPercent: 0, tdsRate: 0, tcsRate: 0, adjustment: 0,
      lineItems: inv.lines.map(([name, sac, quantity, rate, description]) => ({ itemId: itemId(name), name, description, hsnSac: sac ?? undefined, quantity, rate, taxId: 'gst0' })),
    })) as Doc;
    const good = Math.abs(d.total - inv.expectTotal) < 0.005 && d.currencyCode === spec.currency && d.exchangeRate === inv.exchangeRate;
    ok &&= good;
    results.push(`${d.number}: ${d.currencyCode} ${d.total.toFixed(2)} at ${d.exchangeRate} (draft)${good ? '' : `  <- expected ${inv.expectTotal.toFixed(2)}`}`);
  }
  console.log(results.join('\n'));
  if (!ok) throw new Error('a total did not match the spec');
} catch (e) {
  await call('POST', '/admin/restore', { backup: JSON.parse(fs.readFileSync(backupFile, 'utf8')), confirm: 'RESTORE' });
  await finish(1, `Stopped (${(e as Error).message}); the books were put back exactly as before.`);
}
if (process.env.TEST_DUMP) fs.writeFileSync(process.env.TEST_DUMP, JSON.stringify(await call('GET', '/admin/backup')));
await finish(0, `Done. ${numbers.join(' and ')} match the spec and are saved as drafts.`);
