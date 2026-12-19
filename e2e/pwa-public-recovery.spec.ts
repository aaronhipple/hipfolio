import { expect, test } from '@playwright/test';

test('public build recovers from a failed route without exposing recording', async ({ page }) => {
  await page.route(/\/assets\/LibraryView-[^/]+\.js$/, (route) => route.abort());
  await page.goto('./');
  await expect(
    page.getByRole('heading', { name: 'This part of the app could not be loaded.' }),
  ).toBeVisible();
  await expect(page.getByText('Local diagnostics', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByText('Local diagnostics', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('hipfolio.diagnostics'))).toBeNull();
});
