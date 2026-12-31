import { expect, test } from '@playwright/test';

test('a computer with a problem comes first and says what is wrong', async ({ page }) => {
  await page.goto('/?view=health');
  await expect(page.getByRole('heading', { name: 'Computers', level: 1 })).toBeVisible();
  await expect(page.getByText('1 of 2 has a problem.')).toBeVisible();
  await expect(page.getByText('Runs version 1.8.1. The current version is 1.8.2.')).toBeVisible();
  await expect(page.getByText(/npx chat-recall init/)).toBeVisible();
});

test('the reports keep their filter in the address', async ({ page }) => {
  await page.goto('/?view=health');
  await page.getByRole('button', { name: 'Reports' }).click();
  await expect(page).toHaveURL(/show=log/);
  await page.getByText('Only problems').click();
  await expect(page.getByText('An upload failed')).toBeVisible();
  await expect(page.getByText('Sent conversations')).toHaveCount(0);
});

test('Computers opens from the navigation', async ({ page }) => {
  await page.goto('/?view=home');
  await page.getByTestId('nav-health').click();
  await expect(page).toHaveURL(/view=health/);
});
