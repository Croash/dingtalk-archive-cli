/**
 * dws 返回 JSON 的消息提取与按天分组。
 * dws 的响应结构没有稳定文档,统一用深遍历 + 宽松字段匹配;
 * 首次真实运行后如果提取不全,只改这个文件再跑 parse.mjs,不用重拉。
 */
import { writeFileSync } from 'node:fs';

const ID_KEYS = ['openconversationid', 'conversationid', 'opencid', 'cid'];
const TITLE_KEYS = ['title', 'name', 'conversationtitle', 'groupname', 'chatname'];

function pick(obj, keys) {
  for (const key of Object.keys(obj)) {
    if (keys.includes(key.toLowerCase())) return obj[key];
  }
  return undefined;
}

/** 深遍历,把回调应用到每个对象 */
function walkObjects(node, fn) {
  if (Array.isArray(node)) {
    node.forEach((item) => walkObjects(item, fn));
    return;
  }
  if (node && typeof node === 'object') {
    fn(node);
    Object.values(node).forEach((value) => walkObjects(value, fn));
  }
}

function normalizeTs(raw) {
  let ts = Number(raw);
  if (!Number.isFinite(ts)) ts = new Date(raw).getTime();
  if (!Number.isFinite(ts)) return null;
  if (ts > 1e9 && ts < 1e12) ts *= 1000;
  return ts;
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

/** 提取消息 [{ts, sender, text}] */
export function extractMessages(payload) {
  const found = [];
  walkObjects(payload, (obj) => {
    const keys = Object.keys(obj);
    const tsKey = keys.find((k) => /^(createtime|sendtime|msgtime|timestamp)$/i.test(k));
    const contentKey = keys.find((k) => /^(content|message|text|msgcontent)$/i.test(k));
    if (!tsKey || !contentKey) return;
    const ts = normalizeTs(obj[tsKey]);
    const rawContent = obj[contentKey];
    let text = '';
    if (typeof rawContent === 'string') {
      // 部分消息 content 本身是 JSON 字符串,尝试解出纯文本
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
    if (!ts || !String(text).trim()) return;
    const senderKey = keys.find((k) => /^sender$|^(senderstaffname|sendername|nickname|nick)$|sender.*(?:name|nick)/i.test(k));
    const sender = String(obj[senderKey ?? ''] ?? '') || '未知';
    found.push({ ts, sender, text: String(text).trim() });
  });

  const seen = new Set();
  return found
    .sort((a, b) => a.ts - b.ts)
    .filter((msg) => {
      const id = `${msg.ts}|${msg.sender}|${msg.text.slice(0, 64)}`;
      if (seen.has(id)) return false;
      seen.add(id);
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

/** 写每天一个 markdown */
export function writeDayMarkdown(days, outDir) {
  for (const [day, msgs] of days) {
    const lines = [`# ${day}`, ''];
    for (const msg of msgs) {
      const time = new Date(msg.ts).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      lines.push(`- ${time} **${msg.sender}**: ${msg.text.replace(/\s+/g, ' ').trim()}`);
    }
    writeFileSync(`${outDir}/${day}.md`, `${lines.join('\n')}\n`, 'utf8');
  }
}
