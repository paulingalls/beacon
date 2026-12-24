import { defineConfig, devices } from '@playwright/test';

import { ADMIN_PORT, CUSTOM_PORT, DASH, DENY_PORT } from './test/acceptance/dashboard/helpers';

export default defineConfig({
  testDir: './test/acceptance/dashboard',
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: 'list',
  use: {
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'bun test/acceptance/dashboard/serve.ts',
    url: DASH,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ADMIN_PORT: String(ADMIN_PORT),
      DENY_PORT: String(DENY_PORT),
      CUSTOM_PORT: String(CUSTOM_PORT),
    },
  },
});
