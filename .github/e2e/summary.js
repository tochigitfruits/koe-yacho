// テスト結果（results.json）から、Actions の「Summary」に出す日本語のまとめを作る。
// 失敗したテストは ::error 行も出す（標準出力）（gh api の check-runs/{job_id}/annotations で読める）。
const fs = require('fs');
const path = require('path');
const out = [];
function emit(text) { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n'); else console.log(text); }
// 毎日のチェック（GitHub API が使えない環境）が git だけで読めるように、結果を status.json に書く
function writeStatus(conclusion, rows, note, findings) {
  findings = findings || [];
  const st = {
    conclusion, note: note || '',
    repo: process.env.GITHUB_REPOSITORY || '', sha: process.env.GITHUB_SHA || '', event: process.env.GITHUB_EVENT_NAME || '',
    run_id: process.env.GITHUB_RUN_ID || '', run_url: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '',
    finished_at: new Date().toISOString(),
    findings_bug: findings.filter(f => f.cat === 'bug').length,
    findings_ux: findings.filter(f => f.cat === 'ux').length,
    // 見つかった点（テストの失敗にはしていない）。cat: bug＝表示崩れ・不具合の疑い、ux＝使いやすさの手がかり
    findings: findings.map(f => ({ cat: f.cat, kind: f.kind, msg: f.msg, where: f.where.slice(0, 12), count: f.where.length })),
    tests: (rows || []).map(r => ({ title: r.title, status: r.status, error: r.err ? r.err.split('\n').slice(0, 6).join(' / ').slice(0, 600) : '' })),
  };
  fs.writeFileSync(path.join(__dirname, 'status.json'), JSON.stringify(st, null, 1));
}
let data;
try { data = JSON.parse(fs.readFileSync(path.join(__dirname, 'results.json'), 'utf8')); }
catch (e) { emit('## 動作テスト\n\nテスト結果のファイルがありません（テストが始まる前に止まりました）。ログを確かめてください。'); console.log('::error title=動作テスト::テスト結果のファイルがありません（テストが始まる前に止まりました）'); writeStatus('error', [], 'テスト結果のファイルがありません（テストが始まる前に止まりました）'); process.exit(0); }
const rows = [];
const found = [];
const walk = (suite, prefix) => {
  for (const s of suite.suites || []) walk(s, prefix);
  for (const sp of suite.specs || []) for (const t of sp.tests || []) {
    const r = (t.results || [])[t.results.length - 1] || {};
    const status = r.status || t.status || 'unknown';
    const err = (r.errors || []).map(e => e.message || '').join('\n') || (r.error && r.error.message) || '';
    const all = (r.annotations && r.annotations.length) ? r.annotations : (t.annotations || []);
    const ann = all.filter(a => a.type === '押した数');
    const nf = all.filter(a => a.type === '押せなかった数');
    const fails = nf.reduce((n, a) => n + (+(String(a.description).split('：')[1]) || 0), 0);
    const clicks = ann.reduce((n, a) => n + (+(String(a.description).split('：').pop()) || 0), 0);
    for (const a of all.filter(a => a.type === '見つかった点')) { try { found.push(JSON.parse(a.description)); } catch (e) { /* 壊れた記録は無視 */ } }
    rows.push({ file: sp.file, title: sp.title, status, err: err.replace(/\u001b\[[0-9;]*m/g, ''), ms: r.duration || 0, clicks: ann.length ? clicks : null, fails, failNotes: nf.map(a => String(a.description)) });
  }
};
for (const s of data.suites || []) walk(s, '');
const bad = rows.filter(r => !['passed', 'skipped'].includes(r.status));
const mark = s => (s === 'passed' ? '✅ 成功' : s === 'skipped' ? '⏭️ 省略' : '❌ 失敗');
out.push(`## 動作テスト：${bad.length ? `❌ ${bad.length} 件の失敗` : '✅ すべて成功'}（${rows.length} 件）`);
out.push('');
out.push('| テスト | 結果 | 押した部品 | 押せなかった部品 | 時間 |');
out.push('|---|---|---|---|---|');
for (const r of rows) out.push(`| ${r.title.replace(/\|/g, '/')} | ${mark(r.status)} | ${r.clicks == null ? '－' : r.clicks + ' 回'} | ${r.fails ? r.fails + ' 個' : '－'} | ${(r.ms / 1000).toFixed(1)} 秒 |`);
const noted = rows.filter(r => r.failNotes.length);
if (noted.length) {
  out.push('');
  out.push('<details><summary>押せなかった部品（隠れている・他の部品に重なっているなど。不具合とは限りません）</summary>');
  out.push('');
  for (const r of noted) for (const f of r.failNotes) out.push(`- ${r.title}：${f.replace(/[<>|]/g, ' ')}`);
  out.push('');
  out.push('</details>');
}
// 見つかった点を、種類と中身が同じものでまとめる（どの画面・幅で出たかを並べる）
const fmap = new Map();
for (const f of found) {
  const key = `${f.cat}|${f.kind}|${String(f.msg).replace(/\d+(\.\d+)?/g, '#')}`;
  if (!fmap.has(key)) fmap.set(key, { cat: f.cat, kind: f.kind, msg: f.msg, where: [] });
  const e = fmap.get(key); if (f.where && !e.where.includes(f.where)) e.where.push(f.where);
}
const findings = [...fmap.values()].sort((a, b) => (a.cat === b.cat ? b.where.length - a.where.length : a.cat === 'bug' ? -1 : 1));
if (findings.length) {
  const nb = findings.filter(f => f.cat === 'bug').length, nu = findings.length - nb;
  out.push('');
  out.push(`### 見つかった点（テストの失敗にはしていません）：表示崩れ・不具合の疑い ${nb} 件、使いやすさの手がかり ${nu} 件`);
  out.push('');
  for (const f of findings) out.push(`- ${f.cat === 'bug' ? '⚠️' : '💡'} **${f.kind}**：${String(f.msg).replace(/[<>|]/g, ' ')}（${f.where.slice(0, 4).join('／')}${f.where.length > 4 ? ` ほか ${f.where.length - 4}` : ''}）`);
}
for (const r of bad) {
  out.push('');
  out.push(`### ❌ ${r.title}`);
  out.push('```');
  out.push(r.err.split('\n').slice(0, 40).join('\n'));
  out.push('```');
  const one = r.err.split('\n').slice(0, 12).join(' / ').replace(/[\r\n%]/g, ' ').slice(0, 900);
  console.log(`::error title=${r.title.replace(/[,:\r\n]/g, ' ')}::${one}`);
}
emit(out.join('\n'));
writeStatus(bad.length ? 'failure' : 'success', rows, '', findings);
fs.writeFileSync(path.join(__dirname, 'summary.md'), out.join('\n') + '\n');
// ログにも同じまとめを出す（成果物を開かなくても gh api のログで読めるように）
if (process.env.GITHUB_STEP_SUMMARY) console.log(out.join('\n'));
console.log(`::notice title=動作テスト::${bad.length ? `${bad.length} 件の失敗` : 'すべて成功'}（${rows.length} 件）`);
