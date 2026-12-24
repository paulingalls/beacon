import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';

const envFile = resolve(process.cwd(), '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
export const ADMIN_PORT = Number(process.env.ADMIN_PORT ?? 3917);
export const DENY_PORT = Number(process.env.DENY_PORT ?? 3918);
export const CUSTOM_PORT = Number(process.env.CUSTOM_PORT ?? 3919);
export const DASH = `http://127.0.0.1:${ADMIN_PORT}/analytics/dashboard`;
export const DENY = `http://127.0.0.1:${DENY_PORT}/analytics/dashboard`;
export const CUSTOM = `http://127.0.0.1:${CUSTOM_PORT}/custom/analytics/dashboard`;
export const widget = (page: Page, name: string) =>
  page.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) });
export const metric = (page: Page, name = 'Events') =>
  widget(page, 'Overview').getByText(name, { exact: true }).locator('..');
