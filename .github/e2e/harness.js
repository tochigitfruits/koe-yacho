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
  soft: [false, { option: true }],   // true のとき、見つかった問題はテストの失敗にせず「見つかった点」として記録する
  watch: async ({ page, context, siteOrigin, soft }, use, testInfo) => {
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
    if (w.issues.length && soft) {
      for (const i of w.issues) note('bug', i.kind, `${i.msg.split('\n')[0]}（直前の操作：${i.action}）`, i.page);
    } else if (w.issues.length) {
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


// ===== 表示の確かめ・いろいろな動かし方（patterns.spec.js で使う） =====
// 見つけたことは「見つかった点」として記録する（テストの失敗にはしない）。
//   cat: 'bug' ＝ 表示崩れ・不具合の疑い ／ 'ux' ＝ 使いやすさ・見やすさの改善の手がかり
function note(cat, kind, msg, where) {
  try { base.info().annotations.push({ type: '見つかった点', description: JSON.stringify({ cat, kind, msg: String(msg).slice(0, 500), where: String(where || '').slice(0, 120) }) }); } catch (e) { /* テストの外 */ }
}

// 表示に出てはいけない文字（計算や表示の失敗のしるし）
const BAD_TEXT = /(^|[^A-Za-z])(NaN|undefined|Infinity)(?![A-Za-z])|\[object Object\]/;
async function badText(page, root) {
  return safeEval(page, ({ root, src }) => {
    const re = new RegExp(src);
    const base = (root && document.querySelector(root)) || document.body;
    const out = [];
    const tw = document.createTreeWalker(base, NodeFilter.SHOW_TEXT);
    for (let n; (n = tw.nextNode()) && out.length < 4;) {
      const el = n.parentElement; if (!el || el.closest('script,style,code,pre,textarea,noscript,template')) continue;
      const t = n.nodeValue; if (!re.test(t)) continue;
      const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
      out.push(t.replace(/\s+/g, ' ').trim().slice(0, 60));
    }
    // 入力欄に入った値も見る（計算結果を入れる欄など）
    for (const el of base.querySelectorAll('input:not([type=hidden]), output')) if (out.length < 4 && re.test(el.value || el.textContent || '')) out.push(`入力欄 ${el.id || el.name || ''}：${String(el.value || el.textContent).slice(0, 40)}`);
    return out;
  }, { root: root || '', src: BAD_TEXT.source });
}

// 画面の見た目を数字で確かめる。label は「どの画面をどの幅で見たか」
async function checkLayout(page, label, { root, mobile = false } = {}) {
  const r = await safeEval(page, async ({ root, mobile }) => {
    const vw = document.documentElement.clientWidth;
    const desc = el => {
      let s = el.tagName.toLowerCase();
      if (el.id) s += '#' + el.id; else if (el.classList.length) s += '.' + [...el.classList].slice(0, 2).join('.');
      const t = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 20);
      return t ? `${s}「${t}」` : s;
    };
    const shown = el => {
      if (el.closest('[hidden], [aria-hidden="true"], template, noscript, script, style')) return false;
      if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;   // 閉じた details の中なども除く
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) return false;
      const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0;
    };
    const top = (root && document.querySelector(root)) || document.body;
    const dlg = [...document.querySelectorAll('dialog[open]')].pop();
    const scope = dlg || top;
    const all = [...scope.querySelectorAll('*')].filter(e => !(e instanceof SVGElement) && shown(e));
    const bug = [], ux = [];
    // 1. 横にはみ出して、画面が左右にずれる
    const sw = document.documentElement.scrollWidth;
    if (sw > vw + 2) {
      const clipped = el => { for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return true; return false; };
      const off = all.filter(el => el.getBoundingClientRect().right > vw + 2 && !clipped(el) && getComputedStyle(el).position !== 'fixed');
      const outer = off.filter(el => !off.includes(el.parentElement));
      bug.push(['横にはみ出す', `ページの幅（${sw}px）が画面の幅（${vw}px）より広く、左右にずれます。はみ出している部品：${outer.slice(0, 3).map(desc).join('、') || '特定できず'}`]);
    }
    // 2. 画像が表示されない
    const broken = all.filter(el => el.tagName === 'IMG' && el.complete && !el.naturalWidth && el.getAttribute('src'));
    if (broken.length) bug.push(['画像が出ない', `${broken.length} 枚：${broken.slice(0, 3).map(e => e.getAttribute('src').split('/').pop()).join('、')}`]);
    // 3. 文字が枠で切れる（「…」も出ない）
    const cut = all.filter(el => {
      if (!['BUTTON', 'A', 'LABEL', 'TH', 'TD', 'H1', 'H2', 'H3', 'H4', 'SUMMARY', 'LI', 'P', 'SPAN', 'DIV'].includes(el.tagName)) return false;
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim())) return false;
      const cs = getComputedStyle(el);
      if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none') return false;
      const hx = ['hidden', 'clip'].includes(cs.overflowX), hy = ['hidden', 'clip'].includes(cs.overflowY);
      if (el.clientHeight < 6 || el.clientWidth < 6) return false;   // 閉じたアコーディオンなど
      return (hx && cs.textOverflow !== 'ellipsis' && el.scrollWidth > el.clientWidth + 3) || (hy && el.scrollHeight > el.clientHeight + 3);
    });
    if (cut.length) bug.push(['文字が切れる', `${cut.length} か所：${cut.slice(0, 3).map(desc).join('、')}`]);
    // 4. 押す部品が他のものに覆われて押せない（真ん中の点を、別の要素がふさいでいる）
    //    画面を下まで少しずつ送りながら確かめる。上や下に留まる帯に隠れるのは、いちばん下まで送っても隠れるときだけ数える
    const ctl = all.filter(el => el.matches('button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], summary') && getComputedStyle(el).pointerEvents !== 'none');
    const pinned = el => { for (let p = el; p && p !== document.documentElement; p = p.parentElement) { const ps = getComputedStyle(p).position; if (ps === 'fixed' || ps === 'sticky') return p; } return null; };
    const clippedOut = (el, x, y) => {
      for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
        const r = p.getBoundingClientRect(); if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true;
      }
      return false;
    };
    const H = window.innerHeight; const total = document.documentElement.scrollHeight;
    const steps = dlg ? 1 : Math.min(10, Math.max(1, Math.ceil(total / (H * 0.85))));
    const covered = new Map(), hidden = new Map();
    for (let s = 0; s < steps; s++) {
      if (!dlg) { window.scrollTo(0, s === steps - 1 ? total : Math.round(s * H * 0.85)); await new Promise(f => requestAnimationFrame(() => requestAnimationFrame(f))); }
      const last = !dlg && window.scrollY + H >= document.documentElement.scrollHeight - 2;
      const first = !dlg && window.scrollY <= 1;
      for (const el of ctl) {
        const b = el.getBoundingClientRect();
        if (b.width < 4 || b.height < 4 || b.top < 0 || b.bottom > H || b.left < 0 || b.right > vw) continue;
        const x = b.left + b.width / 2, y = b.top + b.height / 2;
        if (clippedOut(el, x, y)) continue;   // 横に送る表や閉じた枠の中で、いまは見えていない部分
        const t = document.elementFromPoint(x, y);
        if (!t || el.contains(t) || t.contains(el)) continue;
        const lab = el.closest('label'); if (lab && lab.contains(t)) continue;
        const pt = pinned(t);
        if (pt && pt !== pinned(el)) {
          const pr = pt.getBoundingClientRect();
          if (pr.width * pr.height > vw * H * 0.5) continue;   // 画面全体をおおう案内・確認の窓は対象外
          // 下の帯はいちばん下まで送っても、上の帯はいちばん上に戻しても隠れているときだけ数える
          if ((last && pr.top > H / 2) || (first && pr.bottom < H / 2)) hidden.set(el, t);
          continue;
        }
        covered.set(el, t);
      }
    }
    if (!dlg) window.scrollTo(0, 0);
    if (covered.size) bug.push(['部品が覆われて押せない', `${covered.size} 個：${[...covered].slice(0, 3).map(([e, t]) => `${desc(e)} が ${desc(t)} の下`).join('、')}`]);
    if (hidden.size) bug.push(['画面の端の帯に隠れて押せない', `上下の端まで送っても ${hidden.size} 個が帯の下に隠れたまま：${[...hidden].slice(0, 3).map(([e, t]) => `${desc(e)}（${desc(t)} の下）`).join('、')}`]);
    // --- ここから使いやすさの手がかり ---
    // 5. 指で押しにくい小さな部品（スマホの幅のときだけ。32px 未満）
    if (mobile) {
      const tiny = ctl.filter(el => {
        if (el.matches('input[type=checkbox], input[type=radio]') && el.closest('label')) el = el.closest('label');
        if (el.tagName === 'A' && el.closest('p, li') && !el.matches('.btn, [class*=btn]')) return false;   // 文中のリンクは除く
        const b = el.getBoundingClientRect(); return b.width < 32 || b.height < 32;
      });
      if (tiny.length) ux.push(['押す部品が小さい', `高さか幅が 32px 未満の部品が ${tiny.length} 個：${tiny.slice(0, 4).map(e => { const b = e.getBoundingClientRect(); return `${desc(e)}（${Math.round(b.width)}×${Math.round(b.height)}）`; }).join('、')}`]);
      // 6. 小さすぎる文字（12px 未満）
      const small = all.filter(el => el.tagName !== 'RT' && [...el.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim()) && parseFloat(getComputedStyle(el).fontSize) < 12);
      if (small.length) ux.push(['文字が小さい', `12px 未満の文字が ${small.length} か所：${small.slice(0, 3).map(e => `${desc(e)}（${getComputedStyle(e).fontSize}）`).join('、')}`]);
    }
    // 7. 文字と背景の色の差が小さい（読みにくい）
    const parse = c => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const v = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [v[0], v[1], v[2], v.length > 3 ? v[3] : 1]; };
    const lum = ([r, g, b]) => { const f = x => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const bgOf = el => {
      for (let p = el; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;   // 写真やグラデーションの上は判定しない
        const c = parse(cs.backgroundColor); if (c && c[3] > 0.9) return c;
      }
      return [255, 255, 255, 1];
    };
    const low = [];
    for (const el of all) {
      if (low.length > 40) break;
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim().length > 1)) continue;
      if (el.closest('[disabled], [aria-disabled="true"]')) continue;
      const cs = getComputedStyle(el); const fg = parse(cs.color); const bg = bgOf(el);
      if (!fg || !bg || fg[3] < 0.5 || +cs.opacity < 1) continue;
      const L1 = lum(fg), L2 = lum(bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const px = parseFloat(cs.fontSize); const large = px >= 24 || (px >= 18.6 && +cs.fontWeight >= 700);
      if (ratio < (large ? 3 : 4.5)) low.push(`${desc(el)}（${ratio.toFixed(1)}）`);
    }
    if (low.length) ux.push(['文字が背景にまぎれて読みにくい', `色の差（コントラスト比）が基準より小さい文字が ${low.length > 40 ? '40 か所以上' : low.length + ' か所'}：${low.slice(0, 3).join('、')}`]);
    // 8. 名前のない入力欄（読み上げで何の欄か分からない）
    const noname = all.filter(el => el.matches('input:not([type=hidden]):not([type=button]):not([type=submit]), select, textarea') && !el.getAttribute('aria-label') && !el.getAttribute('title') && !el.getAttribute('placeholder') && !el.closest('label') && !(el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)));
    if (noname.length) ux.push(['名前のない入力欄', `${noname.length} 個：${noname.slice(0, 3).map(desc).join('、')}`]);
    return { bug, ux, vw, h: document.documentElement.scrollHeight };
  }, { root: root || '', mobile });
  for (const [k, m] of r.bug) note('bug', k, m, label);
  for (const [k, m] of r.ux) note('ux', k, m, label);
  const bt = await badText(page, root);
  if (bt.length) note('bug', '表示がおかしい文字', `NaN・undefined などがそのまま出ています：${bt.join('、')}`, label);
  return r;
}

// 画面の写真を撮る（e2e-status ブランチの shots/ に置いて、あとで見比べられるように）
const fs = require('fs');
const path = require('path');
async function shot(page, label) {
  const dir = path.join(__dirname, 'shots'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, label.replace(/[\\/:*?"<>|#\s]+/g, '_').slice(0, 80) + '.jpg');
  // 最初に見える1画面だけ撮る（ページ全体を撮ると、上下に留まる帯がページの途中に写り込んでしまうため）
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.screenshot({ path: file, type: 'jpeg', quality: 55, scale: 'css' }).catch(() => {});
}

// 入力欄に、ふつうでない値をいろいろ入れてみる
const TRICKY = [
  ['空', ''], ['0', '0'], ['マイナス', '-5'], ['ごく小さい数', '0.000001'], ['とても大きい数', '99999999999'], ['1e309', '1e309'],
  ['文字', 'あいう'], ['全角数字', '１２３'], ['長い文字', 'あ'.repeat(300)], ['記号', `<b>"'&;</b>`], ['絵文字', '🍐🐄'],
];
async function tryInputs(page, w, { root, name, skip = [], after, check } = {}) {
  let tried = 0;
  for (const [pname, val] of TRICKY) {
    w.st.action = `${name}：入力欄に「${pname}」を入れた`;
    const n = await safeEval(page, ({ root, val, skip }) => {
      const base = (root && document.querySelector(root)) || document;
      const dlg = [...document.querySelectorAll('dialog[open]')].pop();
      const els = [...(dlg || base).querySelectorAll('input:not([type]), input[type=text], input[type=number], input[type=search], input[type=tel], input[type=date], textarea')]
        .filter(el => !el.disabled && !el.readOnly && !(skip && el.matches(skip)) && el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== 'hidden');
      for (const el of els) {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
        for (const t of ['input', 'keyup', 'change']) el.dispatchEvent(new Event(t, { bubbles: true }));
        el.dispatchEvent(new FocusEvent('blur'));
      }
      return els.length;
    }, { root: root || '', val, skip: skip.join(', ') });
    if (!n) break;
    tried = n;
    await page.waitForTimeout(250);
    if (after) await after(page, pname);
    const bt = await badText(page, check || root);
    if (bt.length) note('bug', '入力で表示がおかしくなる', `入力欄に「${pname}」を入れると、${bt.join('、')} と出ます`, name);
  }
  return tried;
}

// localStorage に残したデータを壊してから開き直し、アプリが立ち上がるか（真っ白にならないか）
async function corruptStorage(page) {
  return page.evaluate(() => {
    const keys = Object.keys(localStorage);
    for (const k of keys) { const v = localStorage.getItem(k) || ''; if (/^[[{]/.test(v)) localStorage.setItem(k, v.slice(0, Math.max(1, Math.floor(v.length / 2)))); }
    return keys.length;
  });
}

const VIEWPORTS = [
  { name: 'スマホ小（320）', use: { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, mobile: true },
  { name: 'スマホ（390）', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }, mobile: true },
  { name: 'スマホ横（844）', use: { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }, mobile: true },
  { name: 'タブレット（768）', use: { viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, mobile: true },
  { name: 'PC（1280）', use: { viewport: { width: 1280, height: 800 } }, mobile: false },
  { name: 'PC・ダーク（1280）', use: { viewport: { width: 1280, height: 800 }, colorScheme: 'dark' }, mobile: false },
];

module.exports = { test, expect, explore, expectNotStuck, settleServiceWorker, closeDialogs, mark, freshGoto, safeEval, note, badText, checkLayout, shot, tryInputs, corruptStorage, VIEWPORTS, TRICKY };

// 公開ページが読み込むスクリプト・CSSが、リポジトリの中身と同じ大きさで配られているか（空や途中で切れたファイルが配られていないか）
async function checkServedFiles(page, w, repoRoot) {
  const urls = await page.evaluate(() => [location.href.split('#')[0], ...document.querySelectorAll('script[src], link[rel=stylesheet][href]')].map(e => typeof e === 'string' ? e : (e.src || e.href))).catch(() => []);
  for (const u of urls) {
    if (originOf(u) !== w.origin) continue;
    let rel = decodeURIComponent(new URL(u).pathname).replace(/^\/[^/]+\//, '');   // /リポジトリ名/ を外す
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const local = path.join(repoRoot, rel);
    if (!fs.existsSync(local)) continue;
    const want = fs.statSync(local).size;
    const res = await page.request.get(u + (u.includes('?') ? '&' : '?') + 'e2e=' + Date.now()).catch(() => null);
    if (!res) continue;
    const got = (await res.body()).length;
    if (res.status() >= 400) w.add('公開ファイルの配信', `${rel} が ${res.status()} で取れません`);
    else if (got === 0 && want > 0) w.add('公開ファイルの配信', `${rel} が空のファイルとして配られています（リポジトリでは ${want} バイト）`);
    else if (Math.abs(got - want) > Math.max(64, want * 0.02)) note('bug', '公開ファイルの配信', `${rel} の大きさがリポジトリと違います（公開 ${got} バイト／リポジトリ ${want} バイト。公開の反映待ちか、古いものが残っている可能性）`, '公開ページ');
  }
}
module.exports.checkServedFiles = checkServedFiles;
