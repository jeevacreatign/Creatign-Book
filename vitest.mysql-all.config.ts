// The whole test suite on a real MySQL server; every test file gets its own new database.
// MYSQL_TEST_URL=mysql://user:password@localhost:3306/test npm run test:mysql:all
import { defineConfig } from 'vitest/config';

if (!process.env.MYSQL_TEST_URL) throw new Error('Set MYSQL_TEST_URL to a MySQL server URL for the integration tests.');

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // mysql.test.ts makes its own database (npm run test:mysql); deploy.test.ts checks connection settings only
    exclude: ['tests/mysql.test.ts', 'tests/deploy.test.ts'],
    environment: 'node',
    env: { AUTH_DISABLED: '1', MYSQL_TEST_URL: process.env.MYSQL_TEST_URL },
    setupFiles: ['tests/_mysql-suite-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
