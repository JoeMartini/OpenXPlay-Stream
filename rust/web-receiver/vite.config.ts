// SPDX-FileCopyrightText: 2026 OpenXPlay.org
// SPDX-License-Identifier: AGPL-3.0-only
// Created by riko chen on 2026-10-14

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { defineConfig } from 'vitest/config';
// A relay release sets OXP_APP_VERSION so the page shows the version of the release it ships in.
const version = process.env.OXP_APP_VERSION
  || JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const build = randomUUID();
const commit = process.env.OXP_WEB_COMMIT || (() => {
  try { return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: new URL('.', import.meta.url), encoding: 'utf8' }).trim(); } catch { return ''; }
})();
export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version), __APP_COMMIT__: JSON.stringify(commit), __APP_BUILD__: JSON.stringify(build) },
  base: '/',
  plugins: [{ name: 'receiver-build', generateBundle() { this.emitFile({ type: 'asset', fileName: 'receiver-build.txt', source: build + '\n' }); } }, {
    name: 'receiver-bundle-budget',
    generateBundle: { order: 'post', handler(_options, bundle) {
      // Count the page, shared code and media worker; exclude probe and audio worklet.
      const bytes = Object.entries(bundle).reduce((sum, [name, file]) => {
        if (name.includes('probe') || name.includes('audio-worklet')) return sum;
        return sum + gzipSync(file.type === 'chunk' ? file.code : file.source).byteLength;
      }, 0);
      if (bytes > 120 * 1024) this.error(`Receiver gzip budget exceeded: ${bytes} bytes`);
      this.info(`Receiver gzip: ${bytes} / ${120 * 1024} bytes (worklet excluded)`);
    } },
  }],
  worker: { format: 'es' },
  // [local PoC patch — not upstream] emptyOutDir: false —— 别在每次构建时清空 dist。
  // 默认会清空，于是**上一次构建的 worker/主 bundle 立刻消失**；此时任何还在跑旧主 bundle 的页面
  // （车机浏览器缓存了带 hash 的旧文件）就取不到自己的 worker chunk ⇒ 一直停在"请开启中继设备"面板
  // 并反复重连（日志里 1006/1001 交替）。保留旧产物后，旧页面能继续启动，再靠版本自愈平滑换新。
  build: { outDir: 'dist', emptyOutDir: false, rollupOptions: { input: { receiver: 'receiver/index.html', probe: 'probe/index.html' } } },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
});
