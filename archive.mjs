/**
 * 按天归档钉钉群聊消息(dws 方案,无 Playwright)。
 *
 * 前置:npm install && npm run login(首次浏览器扫码,登录态在 ~/.dws 全局保存)
 *
 * 用法:
 *   npm run archive -- --group "需求讨论群" --days 7
 *   npm run archive -- --cid <openConversationId> --days 30
 *
 * 产物:
 *   raw/latest.json          dws 原始返回(可反复重解析)
 *   archive/YYYY-MM-DD.md    每天一个聊天记录
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractMessages, findConversations, groupByDay, writeDayMarkdown } from './extract.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DWS = path.join(ROOT, 'node_modules', '.bin', 'dws');

function parseArgs(argv) {
  const args = { group: '', cid: '', days: 7, day: '', download: false, out: path.join(ROOT, 'archive') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--group') args.group = argv[i + 1] ?? '';
    if (argv[i] === '--cid') args.cid = argv[i + 1] ?? '';
    if (argv[i] === '--days') args.days = Number(argv[i + 1] ?? 7);
    if (argv[i] === '--day') args.day = String(argv[i + 1] ?? '');
    if (argv[i] === '--download' || argv[i] === '--download-resources') args.download = true;
    if (argv[i] === '--out') args.out = path.resolve(argv[i + 1] ?? args.out);
  }
  return args;
}

function dws(parts) {
  const out = execFileSync(DWS, [...parts, '--format', 'json'], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    cwd: ROOT,
  });
  return JSON.parse(out);
}

function dayString(date) {
  return date.toLocaleDateString('sv-SE');
}

const args = parseArgs(process.argv.slice(2));
if (!args.group && !args.cid) {
  console.error('用法: npm run archive -- --group "群名" [--days 7 | --day 2026-11-23] [--download] 或 --cid <openConversationId>');
  process.exit(1);
}
if (args.day && !/^\d{4}-\d{2}-\d{2}$/.test(args.day)) {
  console.error('⚠️ --day 格式应为 YYYY-MM-DD,例如 --day 2026-11-23');
  process.exit(1);
}

// 1) 定位会话
let cid = args.cid;
if (!cid) {
  console.log(`按群名搜索: ${args.group}`);
  const search = dws(['chat', 'search', '--query', args.group]);
  const candidates = findConversations(search);
  const exact = candidates.filter((c) => c.title === args.group);
  const matched = exact.length ? exact : candidates;
  if (matched.length === 1) {
    cid = matched[0].id;
    console.log(`✅ 匹配群: ${matched[0].title} (${cid})`);
  } else if (matched.length === 0) {
    console.error('❌ 没找到该群。确认群名,或用 npm run whoami 检查登录态。');
    process.exit(1);
  } else {
    console.error(`⚠️ 找到 ${matched.length} 个候选,请选定后用 --cid 指定:`);
    matched.forEach((c) => console.error(`  ${c.id}  ${c.title}`));
    process.exit(1);
  }
}

// 2) 拉取消息;--day 用范围模式精确框住单天 [00:00, 次日00:00),否则按天数窗口
let downloadFlags = [];
if (args.download) {
  const mediaDir = path.join(args.out, 'media');
  const rel = path.relative(ROOT, mediaDir);
  if (rel.startsWith('..')) {
    console.warn('⚠️ --download 需要输出目录在项目内,跳过资源下载。');
  } else {
    fs.mkdirSync(mediaDir, { recursive: true });
    downloadFlags = ['--download-resources', '--output-dir', rel];
  }
}

let list;
let rawName = 'latest.json';
if (args.day) {
  const [y, m, dd] = args.day.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, dd + 1));
  const nextDay = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
  console.log(`拉取 ${cid} 在 ${args.day} 当天的消息...`);
  list = dws([
    'chat', '+chat-messages', '--group', cid,
    '--start', `${args.day}T00:00:00+08:00`,
    '--end', `${nextDay}T00:00:00+08:00`,
    '--order', 'asc', '--page-all',
    ...downloadFlags,
  ]);
  rawName = `day-${args.day}.json`;
} else {
  const start = new Date(Date.now() - (args.days - 1) * 86_400_000);
  const startTime = `${dayString(start)} 00:00:00`;
  console.log(`拉取 ${cid} 自 ${startTime} 起的全部消息...`);
  list = args.download && downloadFlags.length
    ? dws(['chat', '+chat-messages', '--group', cid, '--time', startTime, '--direction', 'newer', '--page-all', ...downloadFlags])
    : dws(['chat', 'message', 'list', '--group', cid, '--time', startTime, '--direction', 'newer', '--page-all']);
}

// 3) 存原始返回,便于重解析
fs.mkdirSync(path.join(ROOT, 'raw'), { recursive: true });
fs.mkdirSync(args.out, { recursive: true });
fs.writeFileSync(path.join(ROOT, 'raw', rawName), JSON.stringify(list, null, 2), 'utf8');

// 4) 提取并按天写出
const messages = extractMessages(list);
console.log(`提取出 ${messages.length} 条消息。`);
if (!messages.length) {
  console.error('⚠️ 提取为 0 条。原始返回已存 raw/latest.json,发给我看下真实结构,我调整 extract.mjs 后跑 npm run reparse 即可。');
  process.exit(2);
}
const days = groupByDay(messages);
writeDayMarkdown(days, args.out);
console.log(`✅ 已写出 ${days.size} 天的记录到 ${args.out}/`);
