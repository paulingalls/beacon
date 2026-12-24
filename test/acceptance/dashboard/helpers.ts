import type { Page } from '@playwright/test';

export const ADMIN_PORT = 3917;
export const DENY_PORT = 3918;
export const CUSTOM_PORT = 3919;
export const DASH = `http://127.0.0.1:${ADMIN_PORT}/analytics/dashboard`;
export const DENY = `http://127.0.0.1:${DENY_PORT}/analytics/dashboard`;
export const CUSTOM = `http://127.0.0.1:${CUSTOM_PORT}/custom/analytics/dashboard`;
export const widget = (page: Page, name: string) =>
  page.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) });
export const metric = (page: Page, name = 'Events') =>
  widget(page, 'Overview').getByText(name, { exact: true }).locator('..');
