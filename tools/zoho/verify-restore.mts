// Restores a migration backup into a fresh in-memory copy of the app, exactly as
// Settings > Data & Backup > Restore Backup does, and prints the key balances afterwards.
//   npx tsx tools/zoho/verify-restore.mts <backup.json> <zoho-csv-folder>
process.env.DB_FILE = ':memory:';
process.env.UPLOAD_DIR = '/tmp/zoho-verify-uploads';
process.env.BACKUP_DIR = '/tmp/zoho-verify-backups';
process.env.AUTH_DISABLED = '1';
process.env.MAIL_TRANSPORT = 'outbox';
process.env.FX_AUTO_REFRESH = '0';
import fs from 'node:fs';
import path from 'node:path';

const [file, zohoDir] = process.argv.slice(2);
const request = (await import('supertest')).default;
const appMod = await import('../../server/app.ts');
const { resetDb } = await import('../../server/db.ts');
resetDb(true); // start from the sample books, like a fresh server
appMod.boot();
const app = appMod.createApp();

const backup = JSON.parse(fs.readFileSync(file, 'utf8'));
const r = await request(app).post('/api/admin/restore').send({ backup, confirm: 'RESTORE' });
if (r.status >= 400) {
  console.error('Restore failed:', r.body?.error || r.text);
  process.exit(1);
}
console.log('Restore OK:', r.body.ok, 'mismatched:', r.body.mismatched, 'unbalanced:', r.body.unbalancedJournals);
const get = async (u: string) => (await request(app).get(u)).body;
const tb = await get('/api/reports/trial-balance?to=2999-12-31');
const bal = (id: string) => {
  const row = tb.rows.find((x: { accountId: string }) => x.accountId === id);
  return row ? row.debit - row.credit : 0;
};
const fmt = (x: number) => x.toLocaleString('en-IN', { minimumFractionDigits: 2 });
console.log('Trial balance balanced:', Math.abs(tb.totalDebit - tb.totalCredit) < 0.01);
console.log('Clients:', (await get('/api/contacts?kind=customer&status=all')).length, ' Invoices:', (await get('/api/docs?kind=invoice&status=all')).length, ' Expenses:', (await get('/api/expenses')).length);
console.log('HDFC bank balance (Creatign):', fmt(bal('acc_bank_hdfc')));
console.log('Accounts receivable:', fmt(bal('acc_ar')));
console.log('TDS receivable:', fmt(bal('acc_tds_receivable')));
console.log('Output CGST / SGST / IGST:', fmt(-bal('acc_output_cgst')), '/', fmt(-bal('acc_output_sgst')), '/', fmt(-bal('acc_output_igst')));

// Zoho's own figures for the same things, straight from the CSVs
if (zohoDir) {
  const parse = (await import('./migrate-csv.mts')).parseCsv;
  const rows = (n: string) => parse(fs.readFileSync(path.join(zohoDir, n), 'utf8'));
  const inv = rows('Invoice.csv').filter((x) => !['Draft', 'Void'].includes(x['Invoice Status']));
  const s = (k: string) => inv.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  console.log('Zoho output CGST / SGST / IGST:', fmt(s('CGST')), '/', fmt(s('SGST')), '/', fmt(s('IGST')));
  const pay = new Map<string, number>();
  for (const p of rows('Customer_Payment.csv')) pay.set(p['CustomerPayment ID'], Number(p.Amount));
  const spent = rows('Expense.csv').reduce((a, x) => a + Number(x.Total), 0);
  const got = [...pay.values()].reduce((a, x) => a + x, 0);
  console.log('Zoho HDFC movement from these records (received - spent):', fmt(got - spent));
}
process.exit(0);
