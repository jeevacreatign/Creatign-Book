// MYSQL_TEST_URL=mysql://user:password@localhost:3306/test npm run test:mysql
import { defineConfig } from 'vitest/config';

if (!process.env.MYSQL_TEST_URL) throw new Error('Set MYSQL_TEST_URL to a MySQL server URL for the integration tests.');

export default defineConfig({
  test: {
    include: ['tests/mysql.test.ts'],
    environment: 'node',
    env: { AUTH_DISABLED: '1', MYSQL_TEST_URL: process.env.MYSQL_TEST_URL },
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
