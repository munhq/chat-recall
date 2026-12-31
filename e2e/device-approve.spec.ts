import { expect, test } from '@playwright/test';

// These pages exist only in the hosted build (VITE_CLOUD=1).
test.beforeEach(async ({ page }) => {
  await page.route('**/api/auth/device**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true}' }));
});

test('an approved computer opens Home', async ({ page }) => {
  await page.goto('/device?user_code=WDJB-MJHT');
  test.skip(await page.getByTestId('brand').isVisible(), 'this is the self-hosted build');
  await expect(page.getByText('WDJB-MJHT')).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('device-approved')).toBeVisible();
  await page.waitForURL(/\/app/, { timeout: 10_000 });
});

test('a link without a code says so', async ({ page }) => {
  await page.goto('/device');
  test.skip(await page.getByTestId('brand').isVisible(), 'this is the self-hosted build');
  await expect(page.getByTestId('device-missing')).toBeVisible();
});
