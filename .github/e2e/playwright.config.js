// ブラウザでの動作テストの設定。リポジトリの中身をその場で配信して開く（公開URLのテストは public.spec.js）
const { defineConfig } = require('@playwright/test');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 4173;
module.exports = defineConfig({
  testDir: __dirname,
  testMatch: /.*\.spec\.js/,
  timeout: 240000,
  retries: 0,
  workers: 2,
  reporter: [['list'], ['json', { outputFile: 'results.json' }], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1280, height: 900 },
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    acceptDownloads: true,
  },
  webServer: {
    command: `python3 -m http.server ${PORT} --bind 127.0.0.1 --directory "${ROOT}"`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 30000,
    stdout: 'ignore',
    stderr: 'ignore',   // 配信のアクセス記録はログに出さない
  },
});
