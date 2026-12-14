// いろいろな画面の幅・入力・データ量・再読み込みで動かして、表示崩れや不具合の疑いを探す（声で野帳）
// ここで見つけたことはテストの失敗にはせず、「見つかった点」として結果に載せる
const { test, expect, freshGoto, closeDialogs, settleServiceWorker, checkLayout, shot, tryInputs, corruptStorage, note, TRICKY, VIEWPORTS } = require('./harness');
test.use({ soft: true });

const FREE = [{ name: '無償版', path: '/index.html' }, { name: '声で野帳 2', path: '/v2.html' }];
const hasItems = async page => !/設定で項目を追加/.test(((await page.locator('#where').textContent().catch(() => '')) || ''));
async function enter(page, v) {
  await page.locator('#manualIn').fill(v);
  await page.locator('#manual button[type="submit"]').click({ timeout: 2000 }).catch(() => {});
}
const rowCount = page => page.locator('#tbl').evaluate(t => t.querySelectorAll('tbody tr, tr').length).catch(() => 0);

for (const vp of VIEWPORTS) {
  test.describe(`画面の幅：${vp.name}`, () => {
    test.use(vp.use);
    test(`表示の確認：声で野帳・${vp.name}`, async ({ page, watch }) => {
      for (const p of FREE) {
        const L = s => `${p.name}・${s}・${vp.name}`;
        await freshGoto(page, p.path); await closeDialogs(page);
        await checkLayout(page, L('最初の画面'), { mobile: vp.mobile }); await shot(page, L('最初'));
        if (await hasItems(page)) { for (const v of ['32.5', '28', '30.1', '12', '7.25']) await enter(page, v); }
        await checkLayout(page, L('値を5つ入れた画面'), { mobile: vp.mobile }); await shot(page, L('入力後'));
        watch.st.action = '「設定」を押した';
        await page.locator('#btnSettings').click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(400);
        await checkLayout(page, L('設定'), { mobile: vp.mobile }); await shot(page, L('設定'));
        await closeDialogs(page);
      }
      await freshGoto(page, '/pro.html');
      await page.locator('#gate').waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
      await checkLayout(page, `Pro・利用コードの確認画面・${vp.name}`, { mobile: vp.mobile }); await shot(page, `Pro・利用コード・${vp.name}`);
    });
  });
}

for (const p of FREE) {
  test(`入力の境界値：${p.name}`, async ({ page, watch }) => {
    await freshGoto(page, p.path); await closeDialogs(page);
    if (!(await hasItems(page))) return;
    for (const [pname, val] of TRICKY) {
      watch.st.action = `手入力に「${pname}」を入れて「入力」`;
      await enter(page, val);
      await page.waitForTimeout(200);
    }
    await checkLayout(page, `${p.name}・ふつうでない値を手入力したあと`, { root: '#tablebox' });
    // 設定の入力欄
    watch.st.action = '「設定」を押した';
    await page.locator('#btnSettings').click();
    await tryInputs(page, watch, { name: `${p.name}・設定の入力欄` });
    await closeDialogs(page);
    await page.waitForTimeout(300);
    await checkLayout(page, `${p.name}・設定にふつうでない値を入れて閉じたあと`);
  });

  test(`データが多いとき・再読み込み：${p.name}`, async ({ page, watch }) => {
    await freshGoto(page, p.path); await closeDialogs(page);
    if (!(await hasItems(page))) return;
    watch.st.action = '手入力で値を300回入れた';
    const t0 = Date.now();
    for (let i = 0; i < 300; i++) await enter(page, String((i % 50) + 0.5));
    const sec = (Date.now() - t0) / 1000;
    const rows = await rowCount(page);
    if (sec > 90) note('ux', 'たくさん入れると遅くなる', `手入力を300回するのに ${sec.toFixed(0)} 秒かかりました`, p.name);
    await checkLayout(page, `${p.name}・値を300件入れた画面`); await shot(page, `${p.name}・300件`);
    // 保存（Excel・CSV）がたくさんでも作れるか
    for (const id of ['#btnXlsx', '#btnCsv']) {
      watch.st.action = `300件で ${id === '#btnXlsx' ? 'Excel' : 'CSV'} に保存`;
      const dl = page.waitForEvent('download', { timeout: 15000 }).catch(() => null);
      await page.locator(id).click();
      if (!(await dl)) note('bug', 'たくさんだと保存できない', `値が300件あると${id === '#btnXlsx' ? 'Excel' : 'CSV'}の保存でファイルが作られません`, p.name);
    }
    watch.st.action = '300件入れたあと再読み込みした';
    await page.reload({ waitUntil: 'load' }); await closeDialogs(page); await page.waitForTimeout(500);
    const rows2 = await rowCount(page);
    if (rows > 3 && rows2 < rows * 0.9) note('bug', '再読み込みで入力が消える', `値を入れたあと再読み込みすると、表の行が ${rows} 行から ${rows2} 行に減ります`, p.name);
    // 端末に残したデータを壊して開き直す
    watch.st.action = '保存データを壊して開き直した';
    const k = await corruptStorage(page);
    await freshGoto(page, p.path); await closeDialogs(page); await page.waitForTimeout(500);
    const ok = await page.locator('#title').isVisible().catch(() => false);
    const hasMain = await page.locator('#manualIn, #btnSettings').first().isVisible().catch(() => false);
    if (!ok || !hasMain) note('bug', '保存データが壊れると開けない', `端末に残したデータ（${k} 件）が壊れていると、画面が正しく出ません`, p.name);
  });
}

test('Pro：オフラインで開き直す', async ({ page, context, watch }) => {
  await freshGoto(page, '/pro.html');
  await page.locator('#gate').waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  const sw = await settleServiceWorker(page, watch);
  if (!['ok', 'ready'].includes(sw)) { note('bug', 'オフライン対応が動かない', `Pro の Service Worker が動き出しません（${sw}）`, 'Pro'); return; }
  watch.st.action = 'ネットを切って開き直した';
  await context.setOffline(true);
  // 切れているあいだの読み込み失敗は当然なので、問題としては数えない
  const n0 = watch.issues.length;
  await page.reload({ waitUntil: 'load' }).catch(e => note('bug', 'オフラインで開けない', `ネットを切って開き直すと読み込めません：${String(e.message).split('\n')[0]}`, 'Pro'));
  await page.waitForTimeout(1500);
  const shown = await page.locator('#gate, #title').first().isVisible().catch(() => false);
  if (!shown) note('bug', 'オフラインで開けない', 'ネットを切って開き直すと、Pro の画面が出ません', 'Pro');
  watch.issues.splice(n0).filter(i => i.kind !== '読み込み失敗').forEach(i => watch.issues.push(i));
  await shot(page, 'Pro・オフライン');
  await context.setOffline(false);
});
