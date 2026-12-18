// Regression tests for the December 2026 bug-fix round (BUG-01 to BUG-23 in the test report).
// Sign-in is on for this file, so roles are checked as they are in production.
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.DB_FILE ??= ':memory:';
process.env.AUTH_DISABLED = '0';
process.env.MAIL_TRANSPORT = 'outbox';
process.env.UPLOAD_DIR = '/tmp/creatign-ledger-bugfix-uploads';
process.env.BACKUP_DIR = '/tmp/creatign-ledger-bugfix-backups';

let app: Express;
const H = { 'X-CL-Request': '1' };
const cookieOf = (r: request.Response) => String((r.headers['set-cookie'] as unknown as string[] | undefined)?.[0] || '').split(';')[0];
let owner = '';
let staff = '';
let staff2 = '';

const as = (cookie: string) => ({
  get: (p: string) => request(app).get(`/api${p}`).set('Cookie', cookie),
  post: (p: string, body: object = {}) => request(app).post(`/api${p}`).set('Cookie', cookie).set(H).send(body),
  put: (p: string, body: object = {}) => request(app).put(`/api${p}`).set('Cookie', cookie).set(H).send(body),
  del: (p: string) => request(app).delete(`/api${p}`).set('Cookie', cookie).set(H),
});

async function member(role: string, email: string) {
  const inv = await as(owner).post('/team/invite', { name: `${role} ${email.split('@')[0]}`, email, role });
  expect(inv.status).toBe(200);
  const token = String(inv.body.inviteUrl).split('/invite/')[1];
  const r = await request(app).post(`/api/auth/invite/${token}`).send({ password: 'ledger2026' });
  expect(r.status).toBe(200);
  return cookieOf(r);
}

async function trialBalanced() {
  const tb = (await as(owner).get('/reports/trial-balance?to=2999-12-31')).body as { totalDebit: number; totalCredit: number };
  expect(tb.totalDebit).toBeCloseTo(tb.totalCredit, 2);
}

const line = { itemId: 'item_logo', name: 'Logo Design', quantity: 1, rate: 1000 };

beforeAll(async () => {
  const mod = await import('../server/app');
  const { resetDb } = await import('../server/db');
  resetDb(true);
  mod.boot();
  app = mod.createApp();
  owner = cookieOf(await request(app).post('/api/auth/signup').send({ name: 'Owner', email: 'owner@creatign.example', password: 'ledger2026' }));
  staff = await member('Staff', 'staff@creatign.example');
  staff2 = await member('Staff', 'staff2@creatign.example');
});

describe('BUG-01 sign-in links stay out of the email log', () => {
  it('keeps reset links out of the log and hides staff account mail from Staff', async () => {
    await request(app).post('/api/auth/forgot').send({ email: 'owner@creatign.example' });
    const list = (await as(staff).get('/mails')).body as { entityType?: string }[];
    expect(list.some((m) => m.entityType === 'staff_account')).toBe(false);
    const adminList = (await as(owner).get('/mails')).body as { id: string; entityType?: string }[];
    const reset = adminList.find((m) => m.entityType === 'staff_account')!;
    expect(reset).toBeTruthy();
    expect((await as(staff).get(`/mails/${reset.id}`)).status).toBe(404);
    const full = (await as(owner).get(`/mails/${reset.id}`)).body as { body: string; html: string };
    expect(full.body + full.html).not.toMatch(/\/reset-password\/[A-Za-z0-9_-]{8,}/);
  });
});

describe('BUG-02 / BUG-07 / BUG-19 dates', () => {
  it('refuses impossible or wrongly written dates everywhere and keeps working', async () => {
    for (const date of ['2026-02-30', '2026-13-01', '2026-02-29', 'not-a-date', '31/12/2026', '1800-01-01']) {
      const r = await as(staff).post('/docs', { kind: 'invoice', mode: 'draft', contactId: 'cus_ananya', date, lineItems: [line] });
      expect(r.status, date).toBe(400);
    }
    expect((await as(staff).post('/expenses', { date: '2026-31-12', accountId: 'acc_printing', amount: 10, paidThroughAccountId: 'acc_petty_cash' })).status).toBe(400);
    expect((await as(staff).post('/payments-received', { contactId: 'cus_ananya', date: '31-12-2026', amount: 10, depositToAccountId: 'acc_petty_cash' })).status).toBe(400);
    expect((await as(staff).post('/manual-journals', { date: '2026-04-31', notes: 'x', lines: [] })).status).toBe(400);
    expect((await as(staff).get('/report-data/profit-and-loss?from=2026-04-01&to=2026-13-40')).status).toBe(400);
    // a leap day is fine, and the app still answers
    expect((await as(staff).post('/docs', { kind: 'invoice', mode: 'draft', contactId: 'cus_ananya', date: '2028-02-29', lineItems: [line] })).status).toBe(200);
    expect((await as(staff).get('/docs?kind=invoice')).status).toBe(200);
  });

  it('refuses a due date before the invoice date', async () => {
    const r = await as(staff).post('/docs', { kind: 'invoice', mode: 'draft', contactId: 'cus_ananya', date: '2026-12-10', dueDate: '2026-12-01', lineItems: [line] });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Due Date cannot be earlier/);
  });
});

describe('BUG-03 accounts are checked', () => {
  it('refuses unknown or unsuitable accounts and keeps the trial balance balanced', async () => {
    expect((await as(staff).post('/payments-received', { contactId: 'cus_ananya', date: '2026-12-01', amount: 100, depositToAccountId: 'acc_nope' })).status).toBe(400);
    expect((await as(staff).post('/payments-received', { contactId: 'cus_ananya', date: '2026-12-01', amount: 100, depositToAccountId: 'acc_sales' })).status).toBe(400);
    expect((await as(staff).post('/expenses', { date: '2026-12-01', accountId: 'acc_nope', amount: 200, paidThroughAccountId: 'acc_petty_cash' })).status).toBe(400);
    expect((await as(staff).post('/expenses', { date: '2026-12-01', accountId: 'acc_printing', amount: 200, paidThroughAccountId: 'acc_nope' })).status).toBe(400);
    expect((await as(staff).post('/payments-made', { contactId: 'ven_murugan', date: '2026-12-01', amount: 50, paidThroughAccountId: 'acc_nope' })).status).toBe(400);
    const bill = await as(staff).post('/docs', { kind: 'bill', mode: 'open', contactId: 'ven_murugan', number: 'BF-BADACC', lineItems: [{ name: 'Paper', quantity: 1, rate: 100, accountId: 'acc_nope' }] });
    expect(bill.status).toBe(400);
    expect((await as(staff).post('/docs', { kind: 'bill', mode: 'open', contactId: 'ven_murugan', number: 'BF-AR', lineItems: [{ name: 'Paper', quantity: 1, rate: 100, accountId: 'acc_ar' }] })).status).toBe(400);
    expect((await as(staff).post('/recurring-expenses', { profileName: 'Bad', startDate: '2026-12-01', frequency: 'monthly', accountId: 'acc_printing', amount: 10, paidThroughAccountId: 'acc_nope' })).status).toBe(400);
    await trialBalanced();
  });
});

describe('BUG-04 period locks', () => {
  it('lets only an Admin lock or unlock, and records who did it', async () => {
    expect((await as(staff).post('/transaction-locks/sales/lock', { date: '2026-04-30', reason: 'staff try' })).status).toBe(403);
    expect((await as(owner).post('/transaction-locks/sales/lock', { date: '2026-04-30', reason: 'April closed' })).status).toBe(200);
    expect((await as(staff).post('/transaction-locks/sales/unlock', { reason: 'staff try' })).status).toBe(403);
    const locks = (await as(owner).get('/transaction-locks')).body as { history?: { action: string; userId?: string; userName?: string; reason?: string; at?: string }[] };
    const last = locks.history!.at(-1)!;
    expect(last).toMatchObject({ action: 'lock', userName: 'Owner', reason: 'April closed' });
    expect(last.userId).toBeTruthy();
    expect((await as(owner).post('/transaction-locks/sales/unlock', { reason: 'reopen' })).status).toBe(200);
  });
});

describe('BUG-05 my account', () => {
  it('changes the display name and the password', async () => {
    const me = await member('Staff', 'self@creatign.example');
    const name = await as(me).put('/auth/profile', { name: 'Self Service' });
    expect(name.status).toBe(200);
    expect((await as(me).get('/auth/me')).body.user?.name ?? (await as(me).get('/auth/me')).body.name).toBe('Self Service');
    expect((await as(me).post('/auth/change-password', { currentPassword: 'wrong-one', newPassword: 'ledger2027' })).status).toBe(400);
    expect((await as(me).post('/auth/change-password', { currentPassword: 'ledger2026', newPassword: 'ledger2027' })).status).toBe(200);
    expect((await request(app).post('/api/auth/signin').send({ email: 'self@creatign.example', password: 'ledger2027' })).status).toBe(200);
  });
});

describe('BUG-06 approvals', () => {
  it('stops people approving their own document and records the approver', async () => {
    const so = await as(staff).post('/docs', { kind: 'sales_order', mode: 'draft', contactId: 'cus_ananya', lineItems: [line] });
    expect(so.status).toBe(200);
    expect((await as(staff).post(`/docs/${so.body.id}/actions/submit_for_approval`)).body.status).toBe('pending_approval');
    expect((await as(staff).post(`/docs/${so.body.id}/actions/approve`)).status).toBe(403);
    const ok = await as(staff2).post(`/docs/${so.body.id}/actions/approve`);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'approved', approvedBy: 'Staff staff2' });
    expect(ok.body.approvedById).toBeTruthy();
    expect(ok.body.approvalHistory.map((h: { action: string }) => h.action)).toEqual(['submitted', 'approved']);
    // approval fields cannot be written through an edit
    const edit = await as(staff).put(`/docs/${so.body.id}`, { approvedBy: 'Someone Else' });
    expect(edit.body.approvedBy).not.toBe('Someone Else');
  });
});

describe('BUG-09 audit trail', () => {
  it('records sign-ins, failed sign-ins, role changes and settings changes with the user', async () => {
    await request(app).post('/api/auth/signin').send({ email: 'staff@creatign.example', password: 'wrong-password' });
    await request(app).post('/api/auth/signin').send({ email: 'staff@creatign.example', password: 'ledger2026' });
    await as(owner).put('/preferences', { invoiceTerms: 'Due on receipt' });
    const { getDb } = await import('../server/db');
    const msgs = getDb().activities.map((a) => `${a.entityType}:${a.message}`);
    expect(msgs.some((m) => /^user:Failed sign-in/.test(m))).toBe(true);
    expect(msgs.some((m) => /^user:Signed in/.test(m))).toBe(true);
    expect(msgs.some((m) => /^user:User invited/.test(m))).toBe(true);
    expect(msgs.some((m) => /^settings:Preferences/.test(m))).toBe(true);
    expect(msgs.some((m) => /^transaction_lock:/.test(m))).toBe(true);
    const settings = getDb().activities.filter((a) => a.entityType === 'settings').at(-1)!;
    expect(settings.author).toBe('Owner');
    expect(settings.userId).toBeTruthy();
  });
});

describe('BUG-14 / BUG-21 input checks', () => {
  it('refuses bad emails, text numbers, negative prices and huge amounts', async () => {
    expect((await as(staff).post('/contacts', { type: 'customer', displayName: 'Bad Mail', email: 'not-an-email' })).status).toBe(400);
    expect((await as(staff).post('/docs', { kind: 'invoice', mode: 'draft', contactId: 'cus_ananya', lineItems: [{ ...line, rate: 'abc' }] })).status).toBe(400);
    expect((await as(staff).post('/docs', { kind: 'invoice', mode: 'draft', contactId: 'cus_ananya', lineItems: [{ ...line, rate: 1e15 }] })).status).toBe(400);
    expect((await as(staff).post('/items', { name: 'Neg', type: 'service', sellingPrice: -5, costPrice: 5 })).status).toBe(400);
  });

  it('finds expenses by reference number', async () => {
    const e = await as(staff).post('/expenses', { date: '2026-12-02', accountId: 'acc_printing', amount: 75, paidThroughAccountId: 'acc_petty_cash', referenceNumber: 'REF-XYZ-77' });
    expect(e.status).toBe(200);
    const found = (await as(staff).get('/expenses?q=REF-XYZ-77')).body as { id: string }[];
    expect(found.map((x) => x.id)).toContain(e.body.id);
  });
});

describe('BUG-18 stock', () => {
  it('refuses to sell more than is on hand unless negative stock is allowed', async () => {
    const item = await as(owner).post('/items', { name: 'Boxed Kit', type: 'goods', sellingPrice: 100, costPrice: 60, trackInventory: true, openingStock: 3 });
    expect(item.status).toBe(200);
    const sell = (q: number) => as(staff).post('/docs', { kind: 'invoice', mode: 'open', contactId: 'cus_ananya', lineItems: [{ itemId: item.body.id, name: 'Boxed Kit', quantity: q, rate: 100 }] });
    const over = await sell(5);
    expect(over.status).toBe(400);
    expect(over.body.error).toMatch(/Not enough stock/);
    expect((await sell(3)).status).toBe(200);
    await as(owner).put('/preferences', { allowNegativeStock: true });
    expect((await sell(2)).status).toBe(200);
    await as(owner).put('/preferences', { allowNegativeStock: false });
  });
});

describe('BUG-20 comments', () => {
  it('lets only the author or an Admin delete a comment', async () => {
    const c = await as(staff).post('/comments', { entityType: 'invoice', entityId: 'inv_x', html: '<p>mine</p>' });
    expect((await as(staff2).del(`/comments/${c.body.id}`)).status).toBe(403);
    expect((await as(staff).del(`/comments/${c.body.id}`)).status).toBe(200);
    const c2 = await as(staff).post('/comments', { entityType: 'invoice', entityId: 'inv_x', html: '<p>again</p>' });
    expect((await as(owner).del(`/comments/${c2.body.id}`)).status).toBe(200);
  });
});

describe('BUG-17 restore', () => {
  it('lets only an Admin restore, checks the file, keeps a safety copy and keeps sign-ins', async () => {
    const backup = (await as(owner).get('/admin/backup')).body;
    expect((await as(staff).post('/admin/restore', { confirm: 'RESTORE', backup })).status).toBe(403);
    expect((await as(owner).post('/admin/restore', { backup })).status).toBe(400);
    expect((await as(owner).post('/admin/restore', { confirm: 'RESTORE', backup: { hello: 1 } })).status).toBe(400);
    const r = await as(owner).post('/admin/restore', { confirm: 'RESTORE', backup });
    expect(r.status).toBe(200);
    expect(r.body.safetyCopy).toMatch(/before-restore-/);
    expect(r.body).toMatchObject({ ok: true, mismatched: [], unbalancedJournals: [] });
    expect((await as(owner).get('/auth/me')).status).toBe(200);
    await trialBalanced();
  });
});
