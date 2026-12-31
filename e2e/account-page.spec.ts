import { expect, test } from '@playwright/test';

test('the plans have an address of their own, and yearly comes first', async ({ page }) => {
  await page.goto('/?view=account');
  await page.getByTestId('see-plans').click();
  await expect(page).toHaveURL(/show=plans/);
  await expect(page.getByRole('button', { name: 'Yearly' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('$120 each year')).toBeVisible();
  await page.getByRole('button', { name: 'Monthly' }).click();
  await expect(page.getByText('$15', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Plans' })).toBeVisible();
});

test('the account is deleted only after the person types the words', async ({ page }) => {
  const calls: unknown[] = [];
  await page.route('**/api/me', (r) => {
    if (r.request().method() !== 'DELETE') return r.fallback();
    calls.push(r.request().postDataJSON());
    return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Cancel your subscription first.' }) });
  });
  await page.goto('/?view=account');
  const data = page.getByTestId('account-data');
  await data.getByRole('button', { name: 'Delete the account' }).click();
  const go = data.locator('form').getByRole('button', { name: 'Delete the account' });
  await expect(go).toBeDisabled();
  await data.getByRole('textbox').fill('delete my account');
  await go.click();
  await expect(data.getByRole('alert')).toContainText('Cancel your subscription first.');
  expect(calls).toEqual([{ confirm: 'delete my account' }]);
});

test('a new name is saved', async ({ page }) => {
  await page.route('**/api/auth/update-user', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"status":true}' }));
  await page.goto('/?view=account');
  const profile = page.getByTestId('account-profile');
  await profile.getByLabel('Name').fill('Alice B');
  const sent = page.waitForRequest('**/api/auth/update-user');
  await profile.getByRole('button', { name: 'Save' }).click();
  expect((await sent).postDataJSON()).toEqual({ name: 'Alice B' });
});
