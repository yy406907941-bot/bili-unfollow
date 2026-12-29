#!/usr/bin/env node
/**
 * 构建压缩版控制台脚本与书签脚本（bookmarklet）。
 * 源文件 bili-unfollow.js 保持可读、可直接粘贴；本脚本只生成派生文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const sourcePath = path.join(ROOT, 'bili-unfollow.js');
const source = fs.readFileSync(sourcePath, 'utf8');

if (!source.includes(`const VERSION = '${pkg.version}';`)) {
  console.error('版本不一致：bili-unfollow.js 与 package.json 的 version 不同。');
  process.exit(1);
}
if (!source.includes('const TOOL_NAME =')) {
  console.error('bili-unfollow.js 结构异常：缺少 TOOL_NAME。');
  process.exit(1);
}

const result = await transform(source, {
  minify: true,
  legalComments: 'none',
  target: ['es2019'],
  charset: 'utf8',
});

const banner = `/*! bili-unfollow v${pkg.version} | MIT | 本地运行的 B 站关注清理工具：备份、确认、限速、风控硬停、断点续跑。*/\n`;
const minified = banner + result.code + '\n';
fs.writeFileSync(path.join(ROOT, 'bili-unfollow.min.js'), minified, 'utf8');

// javascript: URL 中的代码必须整体编码；保留可读的 bili-unfollow.min.js 供审计。
const bookmarklet = 'javascript:' + encodeURIComponent(result.code);
fs.writeFileSync(path.join(ROOT, 'bookmarklet.txt'), bookmarklet + '\n', 'utf8');

const bytes = (n) => (n / 1024).toFixed(1) + ' KB';
console.log(`bili-unfollow.js      ${bytes(Buffer.byteLength(source))}（可读源文件，控制台粘贴用）`);
console.log(`bili-unfollow.min.js  ${bytes(Buffer.byteLength(minified))}（压缩版）`);
console.log(`bookmarklet.txt       ${bytes(Buffer.byteLength(bookmarklet))}（书签 URL）`);
