// 声で野帳（無償版 index.html・v2.html と Pro pro.html）をリポジトリの中身で開いて確かめる
// 音声認識やマイクは自動では動かせないので、押しても例外が出ないかだけを見る
const { test, expect, explore, expectNotStuck, settleServiceWorker, closeDialogs, freshGoto } = require('./harness');

const FREE = [
  { name: '無償版', path: '/index.html' },
  { name: '声で野帳 2', path: '/v2.html' },
];
const one = () => 'one';   // 1画面のアプリなので、画面の切り替えはない

for (const p of FREE) {
  test.describe(`声で野帳（${p.name}）`, () => {
    test(`${p.name}：手入力と保存`, async ({ page, watch }) => {
      await freshGoto(page, p.path);
      await expect(page.locator('#title')).toBeVisible();
      await closeDialogs(page);
      const where = ((await page.locator('#where').textContent()) || '').trim();
      if (/設定で項目を追加/.test(where)) {
        watch.add('初期状態', '最初に開いたとき、入力する項目がありません（「設定で項目を追加してください」）');
      } else {
        watch.st.action = '手入力欄に 32.5 を入れて「入力」';
        await page.locator('#manualIn').fill('32.5');
        await page.locator('#manual button[type="submit"]').click();
        await expect(page.locator('#tbl'), '手入力した値が表に入る').toContainText('32.5', { timeout: 5000 });
      }
      for (const [id, ext] of [['#btnXlsx', '.xlsx'], ['#btnCsv', '.csv']]) {
        watch.st.action = `${id === '#btnXlsx' ? 'Excelで保存' : 'CSVで保存'}を押した`;
        const dl = page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
        await page.locator(id).click();
        const d = await dl;
        if (!d) watch.add('保存できない', `${id === '#btnXlsx' ? 'Excel' : 'CSV'}の保存でファイルが作られません`);
        else if (!d.suggestedFilename().endsWith(ext)) watch.add('保存できない', `保存したファイル名がおかしい：${d.suggestedFilename()}`);
      }
    });

    test(`${p.name}：画面のボタンと設定`, async ({ page, watch }) => {
      await freshGoto(page, p.path);
      await closeDialogs(page);
      await explore(page, watch, { name: p.name, maxClicks: 40, stateKey: one, restore: null });
      // 設定の画面は別に開いて中の部品も押す
      watch.st.action = '「設定」を押した';
      await page.locator('#btnSettings').click();
      await expect(page.locator('#dlg'), '設定の画面が開く').toBeVisible();
      await explore(page, watch, { name: `${p.name}の設定`, maxClicks: 30, dialogs: false, depth: 1, stateKey: one, restore: null });
      await closeDialogs(page);
    });
  });
}

test.describe('声で野帳 Pro', () => {
  test('Pro：利用コードの確認画面', async ({ page, watch }) => {
    await freshGoto(page, '/pro.html');
    await expect(page.locator('#gate'), '利用コードの確認画面が出る').toBeVisible({ timeout: 15000 });
    await expectNotStuck(page, watch, '読み込んでいます…', 15000);
    await settleServiceWorker(page, watch);
    // 正しくないコードを入れると、例外ではなく分かりやすいエラーが出る
    watch.st.action = '正しくない利用コードで「同意して利用を開始」';
    const code = page.locator('#gateCode');
    if (await code.isVisible()) {
      await code.fill('KOE-TEST-0000-0000');
      await page.locator('#gateAgree').check();
      await page.locator('#gateGo').click();
      await expect(page.locator('#gateErr'), '正しくないコードにはエラーを出す').toBeVisible({ timeout: 8000 });
    }
    await explore(page, watch, { name: '利用コードの確認画面', root: '#gate', skip: ['#gateApplyLink'], maxClicks: 12, stateKey: one, restore: null });
  });
});
