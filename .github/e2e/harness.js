// ブラウザでの動作テストの共通部品（各リポジトリの .github/e2e/ に同じものを置いています）
// - 未捕捉の例外・console.error・同じサイト内の読み込み失敗（404など）を集める
// - 外部への通信は、決まった部品の配信元（GET）以外はすべて止める（書き込みをしないため）
// - 画面のボタンやタブを順に押して、例外が出ないかを見る
const { test: base, expect } = require('@playwright/test');

const ALLOW_HOSTS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const LIB_HOSTS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net'];   // 失敗したら知らせる外部部品（フォントは対象外）

const originOf = u => { try { return new URL(u).origin; } catch (e) { return ''; } };
const hostOf = u => { try { return new URL(u).hostname; } catch (e) { return ''; } };
const short = u => { try { const x = new URL(u); return x.host + x.pathname + x.hash; } catch (e) { return String(u); } };

function makeWatcher(page, siteOrigin) {
  const issues = [];
  const blocked = new Set();
  const st = { action: '開いた直後' };
  const add = (kind, msg) => {
    if (issues.length >= 100) return;
    const text = String(msg).slice(0, 600);
    if (issues.some(i => i.kind === kind && i.msg === text)) return;   // 同じものは1回だけ
    issues.push({ kind, msg: text, page: short(page.url()), action: st.action });
  };
  page.on('pageerror', e => add('未捕捉の例外', (e && (e.stack || e.message)) || e));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const t = m.text(); const loc = (m.location() && m.location().url) || '';
    if (/ERR_BLOCKED_BY_CLIENT/.test(t)) return;                           // テストが止めた外部通信
    if (/^Failed to load resource/.test(t)) {                              // 読み込み失敗は下の response / requestfailed で数える
      return;
    }
    if (loc && originOf(loc) !== siteOrigin && !LIB_HOSTS.includes(hostOf(loc))) return;
    add('console.error', t + (loc ? `（${short(loc)}）` : ''));
  });
  page.on('response', r => {
    const u = r.url();
    if (originOf(u) !== siteOrigin && !LIB_HOSTS.includes(hostOf(u))) return;
    if (r.status() >= 400) add('読み込み失敗', `${r.status()} ${short(u)}`);
  });
  page.on('requestfailed', rq => {
    const u = rq.url();
    if (originOf(u) !== siteOrigin && !LIB_HOSTS.includes(hostOf(u))) return;
    const t = (rq.failure() && rq.failure().errorText) || '';
    if (/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(t)) return;               // 画面の切り替えで中断されたものは数えない
    add('読み込み失敗', `${t} ${short(u)}`);
  });
  page.on('dialog', d => d.dismiss().catch(() => {}));                   // 確認・警告のダイアログは「キャンセル」で閉じる
  return { issues, blocked, st, add, origin: siteOrigin, clicked: [] };
}

// テストごとの準備：外部通信の制限、印刷の無効化、新しいタブを閉じる、問題の記録
const test = base.extend({
  siteOrigin: [async ({ baseURL }, use) => { await use(originOf(baseURL)); }, { option: true }],
  watch: async ({ page, context, siteOrigin }, use, testInfo) => {
    await context.route('**/*', route => {
      const req = route.request(); const u = req.url();
      if (originOf(u) === siteOrigin) return route.continue();
      if (req.method() === 'GET' && ALLOW_HOSTS.includes(hostOf(u))) return route.continue();
      w.blocked.add(`${req.method()} ${hostOf(u)}`);
      return route.abort('blockedbyclient');
    });
    await context.addInitScript(() => { window.print = () => {}; });
    context.on('page', p => { if (p !== page) p.close().catch(() => {}); });
    const w = makeWatcher(page, siteOrigin);
    await use(w);
    if (w.clicked.length) await testInfo.attach('押した部品', { body: w.clicked.join('\n'), contentType: 'text/plain' });
    if (w.blocked.size) await testInfo.attach('止めた外部通信', { body: [...w.blocked].join('\n'), contentType: 'text/plain' });
    if (w.issues.length) {
      await testInfo.attach('見つかった問題', { body: JSON.stringify(w.issues, null, 2), contentType: 'application/json' });
      const lines = w.issues.map(i => `- [${i.kind}] ${i.msg.split('\n')[0]}\n    画面: ${i.page} ／ 直前の操作: ${i.action}`);
      throw new Error(`問題が ${w.issues.length} 件見つかりました\n${lines.join('\n')}`);
    }
  },
});

// 「読み込み中」などの表示が消えるのを待つ（消えなければ問題として記録）
async function expectNotStuck(page, w, text, timeout = 15000) {
  const loc = page.getByText(text, { exact: false }).first();
  try { await loc.waitFor({ state: 'hidden', timeout }); }
  catch (e) { w.add('読み込みが終わらない', `「${text}」が ${timeout / 1000} 秒たっても消えません`); }
}

// サービスワーカーを登録するページは、制御が始まるまで待つ（初回の自動読み直しで操作が途切れないように）
async function settleServiceWorker(page, w, { required = false, timeout = 15000 } = {}) {
  const check = () => page.evaluate(async t => {
    if (!('serviceWorker' in navigator)) return 'none';
    const sleep = ms => new Promise(f => setTimeout(f, ms));
    const t0 = Date.now();
    while (Date.now() - t0 < 2500 && !(await navigator.serviceWorker.getRegistration())) await sleep(250);
    if (!(await navigator.serviceWorker.getRegistration())) return 'noreg';
    // ready は、このページの範囲で動いている Service Worker ができたときに解決する
    const r = await Promise.race([navigator.serviceWorker.ready.then(() => 'ready'), sleep(t).then(() => 'timeout')]);
    if (r !== 'ready') return r;
    const t1 = Date.now();
    while (Date.now() - t1 < 3000 && !navigator.serviceWorker.controller) await sleep(200);
    return navigator.serviceWorker.controller ? 'ok' : 'ready';
  }, timeout).catch(() => 'reloaded');
  let r = await check();
  if (r === 'reloaded') {   // 初回の自動読み直しで中断したときは、読み直した後でもう一度確かめる
    await page.waitForLoadState('load').catch(() => {});
    await page.waitForTimeout(500);
    r = await check();
    if (r === 'reloaded') r = 'ok';
  }
  await page.waitForLoadState('load').catch(() => {});
  await page.waitForTimeout(800);
  // 登録したのに動き出さない（キャッシュする一覧のファイルが無いなど）ときは常に知らせる。required のときは登録が無いことも知らせる
  if (r === 'timeout' || (required && ['none', 'noreg'].includes(r))) w.add('オフライン対応（Service Worker）', `Service Worker が ${timeout / 1000} 秒たっても動き出しません（${r}）`);
  return r;
}

const CLICKABLE = 'button, [role="button"], [role="tab"], a[href^="#"], summary, input[type="button"], input[type="checkbox"], input[type="radio"], label:has(> input[type="radio"]), label:has(> input[type="checkbox"])';

// 今の画面にある、見えていて押せる部品に番号を付ける（開いているダイアログがあれば、その中だけ）
async function mark(page, skip, rootSel) {
  return page.evaluate(({ sel, skip, rootSel }) => {
    document.querySelectorAll('[data-e2e-i]').forEach(e => e.removeAttribute('data-e2e-i'));
    const dlg = [...document.querySelectorAll('dialog[open]')].pop();
    const root = dlg || (rootSel && document.querySelector(rootSel)) || document;
    let i = 0; const labels = [];
    for (const el of root.querySelectorAll(sel)) {
      if (skip && el.matches(skip)) continue;
      if (el.closest('[hidden], [inert], [aria-hidden="true"]')) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') continue;
      el.setAttribute('data-e2e-i', String(i));
      labels.push((el.getAttribute('aria-label') || el.textContent || el.value || el.id || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 40));
      i++;
    }
    return { n: i, labels, inDialog: !!dlg };
  }, { sel: CLICKABLE, skip: (skip || []).join(', '), rootSel: rootSel || '' });
}

const openDialog = page => page.evaluate(() => !!document.querySelector('dialog[open]'));
async function closeDialogs(page) {
  for (let k = 0; k < 3 && await openDialog(page); k++) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(150);
  }
  if (await openDialog(page)) await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(d => { try { d.close(); } catch (e) { d.removeAttribute('open'); } }));
}

// 画面の部品を順に押す。
//  stateKey(page) が押す前と変わったら restore(page) で元の画面に戻して続ける。
//  ダイアログが開いたら、その中の部品も押してから閉じる。
// アプリが自分で再読み込みした（Service Worker の更新など）ときに、読み込みが終わるのを待ってやり直す
async function safeEval(page, fn, arg) {
  for (let k = 0; ; k++) {
    try { return await page.evaluate(fn, arg); }
    catch (e) {
      if (k >= 3 || !/Execution context was destroyed|navigation/.test(String(e.message || e))) throw e;
      await page.waitForLoadState('load').catch(() => {});
      await page.waitForTimeout(500);
    }
  }
}

async function explore(page, w, { name = '', skip = [], maxClicks = 40, stateKey, restore, maxRestores = 12, dialogs = true, depth = 0, deadline, root, afterClick } = {}) {
  deadline = deadline || Date.now() + 120000;
  const keyOf = async () => { try { return stateKey ? String(await stateKey(page)) : page.url(); } catch (e) { return '?'; } };
  if (afterClick) await afterClick(page, w);   // 開いた時点で出ている重ね表示を先に片付ける
  const startKey = await keyOf();
  let { n, labels } = await mark(page, skip, root);
  let clicks = 0, restores = 0; const failed = [];
  for (let i = 0; i < n && clicks < maxClicks && Date.now() < deadline; i++) {
    const loc = page.locator(`[data-e2e-i="${i}"]`).first();
    if (!(await loc.count()) || !(await loc.isVisible().catch(() => false))) continue;
    w.st.action = `${name ? name + '：' : ''}「${labels[i] || '?'}」を押した`;
    try { await loc.click({ timeout: 1500 }); } catch (e) { failed.push(`「${labels[i] || '?'}」${String(e.message || e).split('\n').find(l => /intercepts|not visible|outside|detached|not stable|not enabled/.test(l)) || String(e.message || e).split('\n')[0]}`.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').slice(0, 160)); continue; }
    clicks++;
    if (w.clicked.length < 2000) w.clicked.push(w.st.action);
    await page.waitForTimeout(250);
    if (afterClick && await afterClick(page, w)) ({ n, labels } = await mark(page, skip, root));   // アプリ独自の重ね表示（操作案内など）を片付けたら印を付け直す
    if (originOf(page.url()) !== w.origin) { if (restore) await restore(page); else await page.goBack().catch(() => {}); ({ n, labels } = await mark(page, skip, root)); restores++; continue; }
    if (dialogs && depth === 0 && await openDialog(page)) {
      await explore(page, w, { name: `${name}（${labels[i]}のダイアログ）`, skip, maxClicks: 15, dialogs: false, depth: 1, deadline, stateKey: () => openDialog(page).then(String), restore: async () => {}, afterClick });
      await closeDialogs(page);
      ({ n, labels } = await mark(page, skip, root));   // ダイアログの中で付け直した印を元の画面に戻す
    } else if (await openDialog(page)) {
      await closeDialogs(page);
    }
    if (depth > 0) { if (!(await openDialog(page))) break; continue; }
    const k = await keyOf();
    if (k !== startKey) {
      if (!restore || restores >= maxRestores) break;
      restores++;
      await restore(page);
      ({ n, labels } = await mark(page, skip, root));
    }
  }
  w.st.action = `${name || '画面'}の操作を終えた後`;
  try { base.info().annotations.push({ type: '押した数', description: `${name || '画面'}：${clicks}` }); } catch (e) { /* テストの外 */ }
  if (failed.length) try { base.info().annotations.push({ type: '押せなかった数', description: `${name || '画面'}：${failed.length}：${failed.slice(0, 3).join(' ／ ')}` }); } catch (e) { /* テストの外 */ }
  return clicks;
}

// about:blank を挟んで開き直す（アドレスの # だけが違うときも、ページを読み直すため）
async function freshGoto(page, url) {
  await page.goto('about:blank');
  await page.goto(url, { waitUntil: 'load' });
}

module.exports = { test, expect, explore, expectNotStuck, settleServiceWorker, closeDialogs, mark, freshGoto, safeEval };
