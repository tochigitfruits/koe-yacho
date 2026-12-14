// 公開中のページ（GitHub Pages）を開いて確かめる
const { test, expect, expectNotStuck, closeDialogs, checkServedFiles } = require('./harness');
const ROOT = require('path').resolve(__dirname, '..', '..');
test.use({ siteOrigin: 'https://tochigitfruits.github.io' });

test('公開ページ：声で野帳（無償版）', async ({ page, watch }) => {
  const res = await page.goto('https://tochigitfruits.github.io/koe-yacho/', { waitUntil: 'load' });
  expect(res && res.status(), '公開ページが開ける').toBeLessThan(400);
  await checkServedFiles(page, watch, ROOT);
  await expect(page).toHaveTitle(/声で野帳/);
  await closeDialogs(page);
  await expect(page.locator('#mic')).toBeVisible();
  await page.waitForFunction(() => typeof XLSX !== 'undefined', null, { timeout: 15000 }).catch(() => watch.add('読み込み失敗', 'Excel出力の部品（xlsx）が読み込めません'));
});

test('公開ページ：声で野帳 Pro', async ({ page, watch }) => {
  const res = await page.goto('https://tochigitfruits.github.io/koe-yacho/pro.html', { waitUntil: 'load' });
  expect(res && res.status(), '公開ページが開ける').toBeLessThan(400);
  await checkServedFiles(page, watch, ROOT);
  await expect(page).toHaveTitle(/声で野帳 Pro/);
  await expect(page.locator('#gate')).toBeVisible({ timeout: 15000 });
  await expectNotStuck(page, watch, '読み込んでいます…', 15000);
});
