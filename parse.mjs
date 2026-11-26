/**
 * 从 raw/ 的原始 JSON 重新提取,不重拉消息。
 * 用法: node parse.mjs raw/latest.json [--days N] [--out dir]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractMessages, groupByDay, linkImages, writeDayMarkdown } from './extract.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

const file = argv[0];
if (!file || !fs.existsSync(path.resolve(file))) {
  console.error('用法: node parse.mjs raw/latest.json [--days N] [--out dir]');
  process.exit(1);
}

let days = 7;
let out = path.join(ROOT, 'archive');
for (let i = 1; i < argv.length; i += 1) {
  if (argv[i] === '--days') days = Number(argv[i + 1] ?? 7);
  if (argv[i] === '--out') out = path.resolve(argv[i + 1] ?? out);
}
fs.mkdirSync(out, { recursive: true });

const payload = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
const messages = linkImages(extractMessages(payload), path.join(out, 'media'), 'media/');
console.log(`提取出 ${messages.length} 条消息。`);

const cutoff = Date.now() - days * 86_400_000;
const byDay = groupByDay(messages.filter((msg) => msg.ts >= cutoff));
writeDayMarkdown(byDay, out);
console.log(`✅ 已写出 ${byDay.size} 天的记录到 ${out}/`);
