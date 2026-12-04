/**
 * dws 返回 JSON 的消息提取与按天分组。
 * dws 的响应结构没有稳定文档,统一用深遍历 + 宽松字段匹配;
 * 首次真实运行后如果提取不全,只改这个文件再跑 parse.mjs,不用重拉。
 *
 * 已验证的真实消息结构(chat message list):
 * { content, createTime, sender, openMessageId, quotedMessage?, ... }
 * - 引用回复: quotedMessage 内嵌原文/原作者/原时间
 * - 图片/文件: 无 content 但带 mediaId/fileId/downloadCode
 */
import { existsSync, readdirSync, writeFileSync } from 'node:fs';

const ID_KEYS = ['openconversationid', 'conversationid', 'opencid', 'cid'];
const TITLE_KEYS = ['title', 'name', 'conversationtitle', 'groupname', 'chatname'];
const SKIP_KEYS = ['quotedMessage']; // 引用原文不作为独立消息遍历,挂在父消息上

function pick(obj, keys) {
  for (const key of Object.keys(obj)) {
    if (keys.includes(key.toLowerCase())) return obj[key];
  }
  return undefined;
}

/** 深遍历,把回调应用到每个对象;skipKeys 下的子树不再递归 */
function walkObjects(node, fn, skipKeys = SKIP_KEYS) {
  if (Array.isArray(node)) {
    node.forEach((item) => walkObjects(item, fn, skipKeys));
    return;
  }
  if (node && typeof node === 'object') {
    fn(node);
    for (const [key, value] of Object.entries(node)) {
      if (skipKeys.includes(key)) continue;
      walkObjects(value, fn, skipKeys);
    }
  }
}

function normalizeTs(raw) {
  let ts = Number(raw);
  if (!Number.isFinite(ts)) ts = new Date(raw).getTime();
  if (!Number.isFinite(ts)) return null;
  if (ts > 1e9 && ts < 1e12) ts *= 1000;
  return ts;
}

function senderOf(obj, keys) {
  const senderKey = keys.find((k) => /^sender$|^(senderstaffname|sendername|nickname|nick)$|sender.*(?:name|nick)/i.test(k));
  return String(obj[senderKey ?? ''] ?? '') || '未知';
}

/** 从 chat search 的返回里找群候选 [{id, title}] */
export function findConversations(payload) {
  const found = [];
  walkObjects(payload, (obj) => {
    const id = pick(obj, ID_KEYS);
    if (typeof id !== 'string' || !id) return;
    const title = pick(obj, TITLE_KEYS);
    if (typeof title === 'string' && title && !found.some((c) => c.id === id)) {
      found.push({ id, title });
    }
  });
  return found;
}

/** 提取消息 [{ts, sender, text, quote?}] */
export function extractMessages(payload) {
  const found = [];
  walkObjects(payload, (obj) => {
    const keys = Object.keys(obj);
    const tsKey = keys.find((k) => /^(createtime|sendtime|msgtime|timestamp)$/i.test(k));
    if (!tsKey) return;
    const ts = normalizeTs(obj[tsKey]);
    if (!ts) return;
    const sender = senderOf(obj, keys);

    // 图片/文件消息:无正文但有资源 ID
    const contentKey = keys.find((k) => /^(content|message|text|msgcontent)$/i.test(k));
    if (!contentKey) {
      const resourceId = obj.mediaId ?? obj.fileId ?? obj.downloadCode;
      if (resourceId) {
        found.push({ ts, sender, text: `[图片/文件] ${resourceId}`, resource: String(resourceId) });
      }
      return;
    }

    const rawContent = obj[contentKey];
    let text = '';
    if (typeof rawContent === 'string') {
      try {
        const parsed = JSON.parse(rawContent);
        text = typeof parsed === 'string' ? parsed : (parsed?.content ?? parsed?.text ?? rawContent);
      } catch {
        text = rawContent;
      }
    } else if (rawContent != null) {
      text = typeof rawContent === 'object'
        ? (rawContent.content ?? rawContent.text ?? JSON.stringify(rawContent))
        : String(rawContent);
    }
    if (!String(text).trim()) return;

    // 引用回复:quotedMessage 挂到本消息
    const quoted = obj.quotedMessage;
    const quote = (quoted && typeof quoted === 'object' && String(quoted.content ?? '').trim())
      ? { sender: senderOf(quoted, Object.keys(quoted)) || '未知', text: String(quoted.content).trim() }
      : null;

    found.push({
      ts,
      sender,
      text: String(text).trim(),
      ...(obj.messageId || obj.openMessageId ? { id: String(obj.messageId ?? obj.openMessageId) } : {}),
      ...(quote ? { quote } : {}),
    });
  });

  const seen = new Set();
  return found
    .sort((a, b) => a.ts - b.ts)
    .filter((msg) => {
      // 优先用 messageId 去重;无 id 时退回 时间+人+文本前缀
      const key = msg.id ?? `${msg.ts}|${msg.sender}|${msg.text.slice(0, 64)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** 按本地日期分桶 Map<'YYYY-MM-DD', messages[]> */
export function groupByDay(messages) {
  const days = new Map();
  for (const msg of messages) {
    const day = new Date(msg.ts).toLocaleDateString('sv-SE');
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(msg);
  }
  return days;
}

/** 把文本里的 [图片消息](mediaId=@xx) 替换为已下载本地文件的 markdown 引用 */
export function linkImages(messages, mediaDir, relPrefix = 'media/') {
  if (!existsSync(mediaDir)) return messages;
  const files = readdirSync(mediaDir).filter((file) => !file.startsWith('.'));
  for (const msg of messages) {
    msg.text = msg.text.replace(/\[图片消息\]\(mediaId=([$@]?[^)]+)\)/g, (full, id) => {
      const prefix = String(id).replace(/^[$@]/, '');
      // 下载文件名 = mediaId 去掉 @/$ 前缀 + 尺寸 + 扩展名,按前缀匹配
      const file = files.find((name) => name.startsWith(prefix));
      return file ? `![图片](${relPrefix}${file})` : full;
    });
  }
  return messages;
}

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

/** 创建脱敏器:姓名→成员A/B/C 代号(按首次出现顺序),正文脱敏手机号/身份证/邮箱/@人名 */
export function createMasker(knownNames = []) {
  const map = new Map();
  const code = (name) => {
    if (!map.has(name)) {
      const size = map.size;
      const codename = `成员${String.fromCharCode(65 + (size % 26))}${size >= 26 ? Math.floor(size / 26) + 1 : ''}`;
      map.set(name, codename);
      // 3 字及以上姓名,「名」(去姓)也映射到同一代号,覆盖聊天里不带姓直呼其名的场景
      if (name.length >= 3 && !map.has(name.slice(1))) {
        map.set(name.slice(1), codename);
      }
    }
    return map.get(name);
  };
  knownNames.filter(Boolean).forEach(code);

  const maskText = (text) => {
    let out = String(text);
    // 手机号:保留前3后4
    out = out.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, (m) => `${m.slice(0, 3)}****${m.slice(7)}`);
    // 身份证 18/15 位
    out = out.replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[身份证已脱敏]');
    out = out.replace(/(?<!\d)\d{15}(?!\d)/g, '[身份证已脱敏]');
    // 邮箱:保留域名,本地部分打码
    out = out.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (m) => `***${m.slice(m.indexOf('@'))}`);
    // @提及的中文姓名统一走代号(未知的自动分配新代号)
    out = out.replace(/@([\u4e00-\u9fa5]{2,6})/g, (_, name) => `@${code(name)}`);
    // 已知姓名整体替换(长的优先,避免子串误伤)
    for (const name of [...map.keys()].sort((a, b) => b.length - a.length)) {
      out = out.split(name).join(map.get(name));
    }
    // 脱敏副本不携带图片文件
    out = out.replace(/!\[图片\]\([^)]*\)/g, '[图片]');
    return out;
  };

  return { name: code, maskText };
}

/** 生成一天的 markdown 行;每条以 HTML 注释携带 messageId(渲染不显示),末尾留 last-message-id 书签 */
export function dayMarkdownLines(day, msgs) {
  const lines = [`# ${day}`, ''];
  for (const msg of msgs) {
    const time = new Date(msg.ts).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const idComment = msg.id ? ` <!-- ${msg.id} -->` : '';
    if (msg.quote) {
      lines.push(`- ${time} **${msg.sender}** ↩ **${msg.quote.sender}**: ${oneLine(msg.text)}${idComment}`);
      lines.push(`  > 引用: ${oneLine(msg.quote.text)}`);
    } else {
      lines.push(`- ${time} **${msg.sender}**: ${oneLine(msg.text)}${idComment}`);
    }
  }
  const lastWithId = [...msgs].reverse().find((msg) => msg.id);
  if (lastWithId) {
    lines.push('', `<!-- last-message-id: ${lastWithId.id} -->`);
  }
  return lines;
}

/** 写每天一个 markdown(平铺布局,供 reparse 用) */
export function writeDayMarkdown(days, outDir) {
  for (const [day, msgs] of days) {
    writeFileSync(`${outDir}/${day}.md`, `${dayMarkdownLines(day, msgs).join('\n')}\n`, 'utf8');
  }
}
