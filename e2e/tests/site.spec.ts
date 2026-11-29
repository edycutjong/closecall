import { test, expect, type Page } from '@playwright/test';

const PAGES = [
  { path: '/', name: 'landing' },
  { path: '/deck/', name: 'pitch deck' },
  { path: '/architecture/', name: 'architecture' },
  { path: '/judge/', name: 'judge guide' },
];

async function collectErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  page.on('requestfailed', (r) => errors.push(`requestfailed: ${r.url()}`));
  page.on('response', (r) => { if (r.status() >= 400 && r.url().startsWith('http://localhost')) errors.push(`${r.status()}: ${r.url()}`); });
  return errors;
}

for (const { path, name } of PAGES) {
  test(`${name} loads with no auth, no errors and no broken local assets`, async ({ page }) => {
    const errors = await collectErrors(page);
    const res = await page.goto(path, { waitUntil: 'networkidle' });
    expect(res?.status()).toBe(200);
    await expect(page).toHaveTitle(/Close Call/);
    expect(errors).toEqual([]);
  });

  test(`${name} has no horizontal overflow`, async ({ page }) => {
    await page.goto(path, { waitUntil: 'networkidle' });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });
}

test('landing states testnet-only and links the deck and repo', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/testnet/i).first()).toBeVisible();
  await expect(page.locator('a[href="deck/"]:visible').first()).toBeVisible();
  await expect(page.locator('a[href="https://github.com/edycutjong/closecall"]').first()).toBeAttached();
});

test('judge guide carries the claim, the demo video and the repo, with no login', async ({ page }) => {
  await page.goto('/judge/');
  await expect(page.getByText(/candle close/i).first()).toBeVisible();
  await expect(page.locator('a[href="https://youtu.be/wTgOq2-RvEU"]').first()).toBeAttached();
  await expect(page.locator('a[href^="https://github.com/edycutjong/closecall"]').first()).toBeAttached();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});

test('every local image on the landing actually decodes', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.evaluate(async () => { for (const i of Array.from(document.images)) { i.loading = 'eager'; } window.scrollTo(0, document.body.scrollHeight); });
  await page.waitForTimeout(800);
  const broken = await page.evaluate(() => Array.from(document.images).filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src));
  expect(broken).toEqual([]);
});
