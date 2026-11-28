// Each planted notification bug manifests in the outbox; negatives stay clean.
import { expect, test, type Page } from '@playwright/test';
import { login, outbox, resetState } from './helpers';

const MEMBER = 'member@sink.test';

test.beforeEach(async ({ request }) => { await resetState(request); });

async function click(page: Page, route: string, name: string | RegExp) {
  await page.goto(route);
  await page.getByRole('button', { name }).click();
  await expect(page.getByRole('status')).toHaveText(/sent|added/);
}

test('welcome email contains a raw {{first_name}} tag', async ({ page, request }) => {
  await login(page);
  await click(page, '/settings/account', 'Resend welcome email');
  const [m] = (await outbox(request, MEMBER)).messages.filter((x) => x.template === 'welcome');
  expect(m!.text).toContain('{{first_name}}');
});

test('one add-on purchase sends two receipts', async ({ page, request }) => {
  await login(page);
  await click(page, '/billing', /Add 50 GB storage/);
  expect((await outbox(request, MEMBER)).messages.filter((x) => x.template === 'receipt')).toHaveLength(2);
});

test('product update is still sent after unsubscribing (headers present)', async ({ page, request }) => {
  await login(page);
  await page.goto('/settings/notifications');
  await page.getByLabel('Email me product updates').uncheck();
  await expect(page.getByRole('status')).toHaveText('Unsubscribed from product updates');
  await page.getByRole('button', { name: 'Send me the latest product update' }).click();
  await expect(page.getByRole('status')).toHaveText('Product update sent');
  const [m] = (await outbox(request, MEMBER)).messages.filter((x) => x.template === 'product_update');
  expect(m).toBeDefined();
  expect(m!.headers['List-Unsubscribe']).toMatch(/unsubscribe/);
  expect(m!.html).toMatch(/Unsubscribe/);
});

test('newsletter has no List-Unsubscribe header or footer link', async ({ page, request }) => {
  await login(page);
  await click(page, '/settings/notifications', 'Send me the newsletter');
  const [m] = (await outbox(request, MEMBER)).messages.filter((x) => x.template === 'newsletter');
  expect(m!.headers['List-Unsubscribe']).toBeUndefined();
  expect(m!.html).not.toMatch(/unsubscribe/i);
});

test('password reset link is broken; the real reset page works', async ({ page, request }) => {
  await page.goto('/forgot-password');
  await page.getByLabel('Email').fill(MEMBER);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByRole('status')).toHaveText(/on its way/);
  const [m] = (await outbox(request, MEMBER)).messages.filter((x) => x.template === 'password_reset');
  const link = /https?:\/\/\S+/.exec(m!.text)![0];
  expect((await request.get(link)).status()).toBe(404);
  const token = link.split('/').pop()!;
  await page.goto(`/reset/${token}`);
  await expect(page.getByLabel('New password')).toBeVisible();
});

test('sign-in alert ignores the fr-FR locale (negative for en-US)', async ({ page, request }) => {
  await login(page, 'admin');
  await click(page, '/settings/account', 'Send a test sign-in alert');
  const [fr] = (await outbox(request, 'admin@sink.test')).messages;
  expect(fr!.text).toMatch(/We noticed a new sign-in/);
});

test('verification SMS uses an emoji and needs two UCS-2 segments; login code fits one GSM-7 segment', async ({ page, request }) => {
  await login(page);
  await click(page, '/settings/phone', 'Verify this number');
  await click(page, '/settings/phone', 'Text me a login code');
  const sms = (await outbox(request, '+15005550006')).messages;
  const verify = sms.find((m) => m.template === 'phone_verify')!;
  const code = sms.find((m) => m.template === 'login_code')!;
  // GSM-7 basic charset check: printable ASCII without a few symbols that need escaping.
  const isGsm = (s: string) => /^[A-Za-z0-9 @$\n\r.,:;!?'"()+\-=/%&#*<>]*$/.test(s);
  expect(isGsm(verify.text)).toBe(false);
  expect(verify.text.length).toBeGreaterThan(70);            // > 1 UCS-2 segment
  expect(verify.text.length).toBeLessThanOrEqual(160);       // would be 1 GSM-7 segment without the emoji
  expect(isGsm(code.text)).toBe(true);
  expect(code.text.length).toBeLessThanOrEqual(160);
});

test('team invite email is clean (negative case)', async ({ page, request }) => {
  await login(page);
  await page.goto('/team');
  await page.getByLabel("Teammate's email").fill('sam@sink.test');
  await page.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByRole('status')).toHaveText(/Invite sent/);
  const msgs = (await outbox(request, 'sam@sink.test')).messages;
  expect(msgs).toHaveLength(1);
  expect(msgs[0]!.text).not.toMatch(/\{\{|\}\}|undefined|null|NaN|\[object Object\]/);
  const link = /https?:\/\/\S+/.exec(msgs[0]!.text)![0];
  expect((await request.get(link)).status()).toBe(200);
});

test('data export says it was sent but no email goes out', async ({ page, request }) => {
  await login(page);
  await click(page, '/settings/account', 'Send me a data export');
  expect((await outbox(request, MEMBER)).messages).toEqual([]);
});
