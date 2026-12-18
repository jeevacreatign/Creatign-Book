// Runs before each test file under `npm run test:mysql:all`: gives the file its own new, empty MySQL
// database (creatign_ledger_test_<random>) on the server in MYSQL_TEST_URL, and drops it afterwards.
// The database named in MYSQL_TEST_URL itself is never opened, written or dropped.
import { randomUUID } from 'node:crypto';
import { afterAll } from 'vitest';
import mysql from 'mysql2/promise';

const base = process.env.MYSQL_TEST_URL;
if (!base) throw new Error('Set MYSQL_TEST_URL to a MySQL server URL for the integration tests.');
if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run the test suite with NODE_ENV=production.');

const name = `creatign_ledger_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
const serverUrl = new URL(base);
serverUrl.pathname = '/';
const admin = await mysql.createConnection(serverUrl.toString());
try {
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
} finally {
  await admin.end();
}

const dbUrl = new URL(base);
dbUrl.pathname = `/${name}`;
process.env.DATABASE_URL = dbUrl.toString();
for (const k of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']) delete process.env[k];
// any value but ':memory:' keeps the test files (DB_FILE ??= ':memory:') on MySQL
process.env.DB_FILE = 'mysql';

const store = await import('../server/mysql');
store.connect(process.env.DATABASE_URL);
await store.migrate();

afterAll(async () => {
  const { closeDb } = await import('../server/db');
  await closeDb();
  if (!name.startsWith('creatign_ledger_test_')) return;
  const drop = await mysql.createConnection(serverUrl.toString());
  try {
    await drop.query(`DROP DATABASE IF EXISTS \`${name}\``);
  } finally {
    await drop.end();
  }
});
