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
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMasker, dayMarkdownLines, extractMessages, findConversations, groupByDay, linkImages } from './extract.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DWS = path.join(ROOT, 'node_modules', '.bin', 'dws');
const STAGING_DIR = path.join(ROOT, 'raw', 'media-staging');

function sanitizeName(name) {
  return String(name).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || '未命名';
}

function parseArgs(argv) {
  const args = { group: '', cid: '', days: 7, day: '', download: true, mask: false, out: path.join(ROOT, 'archive') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--group') args.group = argv[i + 1] ?? '';
    if (argv[i] === '--cid') args.cid = argv[i + 1] ?? '';
    if (argv[i] === '--days') args.days = Number(argv[i + 1] ?? 7);
    if (argv[i] === '--day') args.day = String(argv[i + 1] ?? '');
    if (argv[i] === '--no-download') args.download = false;
    if (argv[i] === '--mask') args.mask = true;
    if (argv[i] === '--out') args.out = path.resolve(argv[i + 1] ?? args.out);
  }
  return args;
}

function parseDwsOutput(text) {
  try {
    return JSON.parse(text);
  } catch {
    // 下载台账等输出可能混入 stdout,取首尾大括号之间的主体再解析
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(text.slice(start, end + 1));
    }
    return null;
  }
}

/**
 * 执行 dws。tolerant 模式下,资源下载的"目标文件已存在"视为已下载成功,
 * 消息取 stderr 错误信封里的 partialResult(dws 的官方约定是保留这部分)。
 */
function dws(parts, { tolerant = false } = {}) {
  const res = spawnSync(DWS, [...parts, '--format', 'json'], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    cwd: ROOT,
  });
  if (res.status === 0) {
    const parsed = parseDwsOutput(res.stdout);
    if (parsed) return parsed;
    throw new Error(`dws 输出无法解析为 JSON(前 200 字符): ${(res.stdout || '').slice(0, 200)}`);
  }
  if (tolerant) {
    const envelope = parseDwsOutput(res.stderr || '') ?? parseDwsOutput(res.stdout || '');
    const partial = envelope?.error?.details?.partialResult;
    if (partial) {
      const failures = partial.resourceDownloads?.failures ?? partial.failures ?? [];
      const skipped = failures.filter((f) => String(f.error).includes('已存在')).length;
      if (skipped) console.log(`ℹ️ ${skipped} 个资源文件已存在,跳过重复下载。`);
      if (failures.length > skipped) {
        console.warn(`⚠️ ${failures.length - skipped} 个资源下载失败,md 中将保留占位。`);
      }
      return partial;
    }
  }
  throw new Error((res.stderr || res.stdout || `dws 退出码 ${res.status}`).slice(0, 500));
}

function dayString(date) {
  return date.toLocaleDateString('sv-SE');
}

const args = parseArgs(process.argv.slice(2));
if (!args.group && !args.cid && !fs.existsSync(path.join(ROOT, 'raw', 'last-group.json'))) {
  console.error('用法: npm run archive -- [--group "群名" | --cid <openConversationId>] [--day 2026-12-04 | --days N] [--no-download]');
  console.error('首次需指定群名;之后省略时自动复用上次归档的群。');
  process.exit(1);
}
if (args.day && !/^\d{4}-\d{2}-\d{2}$/.test(args.day)) {
  console.error('⚠️ --day 格式应为 YYYY-MM-DD,例如 --day 2026-11-23');
  process.exit(1);
}

// 1) 定位会话:--cid > --group(搜到后记住)> 上次使用的群
const lastGroupFile = path.join(ROOT, 'raw', 'last-group.json');
let cid = args.cid;
let groupTitle = '';
if (!cid && args.group) {
  console.log(`按群名搜索: ${args.group}`);
  const search = dws(['chat', 'search', '--query', args.group]);
  const candidates = findConversations(search);
  const exact = candidates.filter((c) => c.title === args.group);
  const matched = exact.length ? exact : candidates;
  if (matched.length === 1) {
    cid = matched[0].id;
    groupTitle = matched[0].title;
    console.log(`✅ 匹配群: ${groupTitle} (${cid})`);
    fs.mkdirSync(path.join(ROOT, 'raw'), { recursive: true });
    fs.writeFileSync(lastGroupFile, JSON.stringify({ id: cid, title: groupTitle }, null, 2), 'utf8');
  } else if (matched.length === 0) {
    console.error('❌ 没找到该群。确认群名,或用 npm run whoami 检查登录态。');
    process.exit(1);
  } else {
    console.error(`⚠️ 找到 ${matched.length} 个候选,请选定后用 --cid 指定:`);
    matched.forEach((c) => console.error(`  ${c.id}  ${c.title}`));
    process.exit(1);
  }
}
if (!cid && fs.existsSync(lastGroupFile)) {
  const saved = JSON.parse(fs.readFileSync(lastGroupFile, 'utf8'));
  if (saved?.id) {
    cid = saved.id;
    groupTitle = String(saved.title ?? cid);
    console.log(`♻️ 复用上次群: ${groupTitle} (${cid})`);
  }
}
if (!cid) {
  console.error('❌ 无可用的群。先跑一次 --group "群名" 指定目标。');
  process.exit(1);
}
if (!groupTitle) groupTitle = cid;

// 1.5) 登录人(目录第一层)
const profiles = dws(['profile', 'list']);
const currentProfile = (profiles?.profiles ?? []).find((p) => p.isCurrent) ?? profiles?.profiles?.[0];
const userName = sanitizeName(currentProfile?.userName ?? '当前用户');
console.log(`登录人: ${userName}`);

// 2) 拉取消息;--day 用范围模式精确框住单天 [00:00, 次日00:00),否则按天数窗口
// 资源先下载到 staging,再按消息归属的日期移入对应日期文件夹
let downloadFlags = [];
if (args.download) {
  const rel = path.relative(ROOT, STAGING_DIR);
  if (rel.startsWith('..')) {
    console.warn('⚠️ --download 需要 --out 在项目内,跳过资源下载。');
  } else {
    fs.mkdirSync(STAGING_DIR, { recursive: true });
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
  ], { tolerant: args.download });
  rawName = `day-${args.day}.json`;
} else {
  const start = new Date(Date.now() - (args.days - 1) * 86_400_000);
  const startTime = `${dayString(start)} 00:00:00`;
  console.log(`拉取 ${cid} 自 ${startTime} 起的全部消息...`);
  list = args.download && downloadFlags.length
    ? dws(['chat', '+chat-messages', '--group', cid, '--time', startTime, '--direction', 'newer', '--page-all', ...downloadFlags], { tolerant: true })
    : dws(['chat', 'message', 'list', '--group', cid, '--time', startTime, '--direction', 'newer', '--page-all']);
}

// 3) 存原始返回,便于重解析
fs.mkdirSync(path.join(ROOT, 'raw'), { recursive: true });
fs.mkdirSync(args.out, { recursive: true });
fs.writeFileSync(path.join(ROOT, 'raw', rawName), JSON.stringify(list, null, 2), 'utf8');

// 4) 提取并按「登录人/群名/日期」写出;图片从 staging 移入对应日期文件夹
const messages = extractMessages(list);
console.log(`提取出 ${messages.length} 条消息。`);
if (!messages.length) {
  console.error('⚠️ 提取为 0 条。原始返回已存 raw/latest.json,发给我看下真实结构,我调整 extract.mjs 后跑 npm run reparse 即可。');
  process.exit(2);
}

const days = groupByDay(messages);
const baseDir = path.join(args.out, userName, sanitizeName(groupTitle));
const stagingFiles = fs.existsSync(STAGING_DIR)
  ? fs.readdirSync(STAGING_DIR).filter((file) => !file.startsWith('.'))
  : [];

for (const [day, msgs] of days) {
  const dayDir = path.join(baseDir, day);
  const mediaDir = path.join(dayDir, 'media');
  fs.mkdirSync(dayDir, { recursive: true });

  // 把该天消息引用的资源从 staging 移入日期 media 目录
  for (const msg of msgs) {
    for (const match of msg.text.matchAll(/\[图片消息\]\(mediaId=([$@]?[^)]+)\)/g)) {
      const prefix = String(match[1]).replace(/^[$@]/, '');
      const file = stagingFiles.find((name) => name.startsWith(prefix));
      if (file) {
        fs.mkdirSync(mediaDir, { recursive: true });
        fs.renameSync(path.join(STAGING_DIR, file), path.join(mediaDir, file));
      }
    }
  }

  linkImages(msgs, mediaDir, 'media/');
  fs.writeFileSync(path.join(dayDir, 'chat.md'), `${dayMarkdownLines(day, msgs).join('\n')}\n`, 'utf8');
}
console.log(`✅ 已写出 ${days.size} 天到 ${baseDir}/<日期>/chat.md`);

// 兜底:文本无占位但 resourceRefs 里引用的资源(如表情的图片版),按引用它的消息日期归位
(function placeByResourceRefs() {
  if (!fs.existsSync(STAGING_DIR)) return;
  const staging = fs.readdirSync(STAGING_DIR).filter((file) => !file.startsWith('.'));
  if (!staging.length) return;
  const refDays = [];
  (function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      if (Array.isArray(node.resourceRefs)) {
        for (const ref of node.resourceRefs) {
          const id = String(ref?.resourceId ?? '').replace(/^[$@]/, '');
          const ts = new Date(node.createTime ?? node.sendTime ?? Date.now()).getTime();
          if (id && Number.isFinite(ts)) refDays.push({ id, ts });
        }
      }
      Object.values(node).forEach(walk);
    }
  })(list);
  for (const file of staging) {
    const ref = refDays.find((entry) => file.startsWith(entry.id));
    if (!ref) continue;
    const day = new Date(ref.ts).toLocaleDateString('sv-SE');
    const targetDir = path.join(baseDir, day, 'media');
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, file);
    if (!fs.existsSync(target)) fs.renameSync(path.join(STAGING_DIR, file), target);
  }
})();

// staging 剩余里凡是已归位到某天 media 的同名重复文件,清理掉(同 mediaId 生成同名文件,内容必然一致)
(function cleanDuplicatedStaging() {
  if (!fs.existsSync(STAGING_DIR)) return;
  const left = fs.readdirSync(STAGING_DIR).filter((file) => !file.startsWith('.'));
  for (const file of left) {
    for (const day of days.keys()) {
      if (fs.existsSync(path.join(baseDir, day, 'media', file))) {
        fs.rmSync(path.join(STAGING_DIR, file));
        break;
      }
    }
  }
})();

const stagingLeft = fs.existsSync(STAGING_DIR)
  ? fs.readdirSync(STAGING_DIR).filter((file) => !file.startsWith('.')).length
  : 0;
if (stagingLeft) {
  console.log(`ℹ️ staging 剩余 ${stagingLeft} 个未匹配文件,保留在 raw/media-staging/。`);
}

// 5) --mask:输出脱敏副本到 archive-masked/,目录与正文都不含真实群名/姓名/PII,不含图片
if (args.mask) {
  const maskedRoot = path.join(ROOT, 'archive-masked');
  const maskGroupsFile = path.join(ROOT, 'raw', 'mask-groups.json');
  let registry = {};
  try {
    registry = JSON.parse(fs.readFileSync(maskGroupsFile, 'utf8'));
  } catch {
    /* 首次使用 */
  }
  if (!registry[cid]) registry[cid] = `群${Object.keys(registry).length + 1}`;
  fs.writeFileSync(maskGroupsFile, JSON.stringify(registry, null, 2), 'utf8');
  const groupCode = registry[cid];

  const known = [userName];
  for (const msgs of days.values()) {
    for (const msg of msgs) {
      known.push(msg.sender, msg.quote?.sender);
    }
  }
  const masker = createMasker(known);
  for (const [day, msgs] of days) {
    const maskedDir = path.join(maskedRoot, groupCode, day);
    fs.mkdirSync(maskedDir, { recursive: true });
    const maskedMsgs = msgs.map((msg) => ({
      ...msg,
      sender: masker.name(msg.sender),
      text: masker.maskText(msg.text),
      ...(msg.quote
        ? { quote: { sender: masker.name(msg.quote.sender), text: masker.maskText(msg.quote.text) } }
        : {}),
    }));
    fs.writeFileSync(path.join(maskedDir, 'chat.md'), `${dayMarkdownLines(day, maskedMsgs).join('\n')}\n`, 'utf8');
  }
  console.log(`🎭 脱敏副本已写出 ${days.size} 天到 ${maskedRoot}/${groupCode}/<日期>/chat.md(不含图片)`);
}
