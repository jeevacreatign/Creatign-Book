import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mysql from 'mysql2/promise';
import request from 'supertest';
import type { Express } from 'express';

const TEST_URL = process.env.MYSQL_TEST_URL;
const TEST_DATABASE = `creatign_ledger_test_${randomUUID().replace(/-/g, '')}`;
let app: Express;
let client: mysql.Connection | undefined;
let databaseCreated = false;

describe.skipIf(!TEST_URL)('MySQL storage', () => {
  beforeAll(async () => {
    const adminUrl = new URL(TEST_URL!);
    adminUrl.pathname = '/';
    const admin = await mysql.createConnection(adminUrl.toString());
    try {
      await admin.query(`CREATE DATABASE \`${TEST_DATABASE}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      databaseCreated = true;
    } finally {
      await admin.end();
    }

    const testUrl = new URL(TEST_URL!);
    testUrl.pathname = `/${TEST_DATABASE}`;
    process.env.DATABASE_URL = testUrl.toString();
    delete process.env.DB_HOST;
    delete process.env.DB_PORT;
    delete process.env.DB_USER;
    delete process.env.DB_PASSWORD;
    delete process.env.DB_NAME;
    delete process.env.DB_FILE;
    process.env.AUTH_DISABLED = '1';
    process.env.MAIL_TRANSPORT = 'outbox';

    // decimalNumbers: DECIMAL columns come back as numbers, as they do for the app's own pool (server/mysql.ts)
    client = await mysql.createConnection({ uri: testUrl.toString(), decimalNumbers: true });
    const { initDb } = await import('../server/db');
    const mod = await import('../server/app');
    await initDb();
    mod.boot();
    app = mod.createApp();
  });

  afterAll(async () => {
    const { closeDb } = await import('../server/db');
    await closeDb();
    await client?.end();

    if (databaseCreated && TEST_URL) {
      const adminUrl = new URL(TEST_URL);
      adminUrl.pathname = '/';
      const admin = await mysql.createConnection(adminUrl.toString());
      try {
        await admin.query(`DROP DATABASE \`${TEST_DATABASE}\``);
      } finally {
        await admin.end();
      }
    }
  });

  it('creates tables and seeds the organisation', async () => {
    const [accounts] = await client!.query('SELECT COUNT(*) AS count FROM accounts');
    expect(Number((accounts as { count: number }[])[0].count)).toBeGreaterThan(20);

    const [rows] = await client!.query('SELECT data FROM settings WHERE `key` = ?', ['organization']);
    const organization = (rows as { data: string }[])[0];
    expect(JSON.parse(organization.data).name).toBe('Creatign');
  });

  it('persists API changes and reloads them after reconnecting', async () => {
    const contact = await request(app).post('/api/contacts').send({
      kind: 'customer',
      displayName: 'MySQL Test Co',
      customerType: 'business',
      placeOfSupply: 'TN',
    });
    expect(contact.status).toBe(200);
    const invoice = await request(app).post('/api/docs').send({
      kind: 'invoice',
      mode: 'open',
      contactId: contact.body.id,
      date: '2026-11-20',
      lineItems: [{ name: 'Consulting', quantity: 2, rate: 5000 }],
    });
    expect(invoice.status).toBe(200);

    const [rows] = await client!.query('SELECT data FROM transactions WHERE id = ?', [invoice.body.id]);
    const stored = (rows as { data: string }[])[0];
    expect(JSON.parse(stored.data)).toMatchObject({ kind: 'invoice', contactId: contact.body.id, total: invoice.body.total });

    const [lines] = await client!.query('SELECT debit, credit FROM journal_lines WHERE source_id = ?', [invoice.body.id]);
    const journalLines = lines as { debit: number; credit: number }[];
    expect(journalLines.length).toBeGreaterThan(0);
    expect(journalLines.reduce((sum, line) => sum + line.debit, 0)).toBeCloseTo(journalLines.reduce((sum, line) => sum + line.credit, 0), 2);

    const { closeDb, getDb, initDb } = await import('../server/db');
    const count = getDb().docs.length;
    await closeDb();
    await initDb();
    expect(getDb().docs.length).toBe(count);
    expect(getDb().contacts.some((item) => item.displayName === 'MySQL Test Co')).toBe(true);
  });
});
