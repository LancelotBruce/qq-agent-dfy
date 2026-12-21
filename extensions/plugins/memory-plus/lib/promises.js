// O10 第二步 · self-promise（机器人自己的承诺账本）零 token 规则层
//
// 和 cat-memory-v20 的 Promise Ledger 同一思路：
//   · 只从机器人**真正发出去**的文字里抽「我答应你 / 明早叫你 / 回头帮你查」这类承诺；
//   · 带中文相对时间（明早八点 / 半小时后 / 今晚十点）就解析出到期时刻 dueAt（毫秒），没提时间记 0；
//   · 0 次模型调用，纯规则；宁少勿错（拿不准、反问、别人的话、说过的事一律不抽）。
//
// ⚠️ 本文件刻意不 import 其它 lib 模块：index.js 用带 ?t= 的动态 import 加载 lib/*，
//    没有静态子模块缓存问题，改了代码热重载立刻生效。

const CN_NUM_MAP = Object.freeze({
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5,
});

function parseSmallCnNumber(str = '') {
  const s = String(str || '').trim();
  if (!s) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.startsWith('十') && s.length === 2 && CN_NUM_MAP[s[1]] !== undefined) return 10 + CN_NUM_MAP[s[1]];
  if (s.endsWith('十') && s.length === 2 && CN_NUM_MAP[s[0]] !== undefined) return CN_NUM_MAP[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && CN_NUM_MAP[s[0]] !== undefined && CN_NUM_MAP[s[2]] !== undefined) {
    return CN_NUM_MAP[s[0]] * 10 + CN_NUM_MAP[s[2]];
  }
  if (CN_NUM_MAP[s] !== undefined) return CN_NUM_MAP[s];
  return NaN;
}

/**
 * 解析中文口语里的相对/绝对时间（按北京时间 UTC+8 算自然日与钟点）。
 * 没有明确日期或钟点 → 0；「等会/待会」→ now+30 分钟；「回头/晚点/稍后」→ now+2 小时。
 */
export function parsePromiseDueAt(text = '', now = Date.now()) {
  const s = String(text ?? '').trim();
  if (!s) return 0;

  const minMatch = /(\d+|[一二两三四五六七八九十半]+)\s*分钟(?:后|之后|以后)/.exec(s);
  if (minMatch) {
    const n = parseSmallCnNumber(minMatch[1]);
    if (Number.isFinite(n) && n > 0) return Math.round(now + n * 60000);
  }
  const hourMatch = /(\d+|[一二两三四五六七八九十半]+)\s*(?:个)?小时(?:后|之后|以后)/.exec(s);
  if (hourMatch) {
    const n = parseSmallCnNumber(hourMatch[1]);
    if (Number.isFinite(n) && n > 0) return Math.round(now + n * 3600000);
  }
  if (/半(?:个)?小时(?:后|之后|以后)/.test(s)) return Math.round(now + 30 * 60000);

  const bj = new Date(now + 8 * 3600000); // 用 UTC 字段读北京时间
  let dayOffset = 0;
  let hasDayCue = false;
  if (/大后天/.test(s)) { dayOffset = 3; hasDayCue = true; }
  else if (/后天/.test(s)) { dayOffset = 2; hasDayCue = true; }
  else if (/明天|明早|明晚|明日/.test(s)) { dayOffset = 1; hasDayCue = true; }
  else if (/今晚|今天晚上|今夜|今天|今早/.test(s)) { dayOffset = 0; hasDayCue = true; }
  else if (/这周末|本周末|周末/.test(s)) {
    const dow = bj.getUTCDay(); // 0=Sun..6=Sat
    dayOffset = dow === 6 ? 0 : (dow === 0 ? 6 : (6 - dow));
    hasDayCue = true;
  } else if (/下周([一二三四五六日天])?/.test(s)) {
    const m = /下周([一二三四五六日天])?/.exec(s);
    const dow = bj.getUTCDay() || 7;
    const targetMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
    const targetDow = m && m[1] ? (targetMap[m[1]] || 1) : 1;
    dayOffset = (7 - dow) + targetDow;
    hasDayCue = true;
  } else {
    const dayN = /(\d+|[一二两三四五六七八九十]+)\s*天(?:后|之后|以后)/.exec(s);
    if (dayN) {
      const n = parseSmallCnNumber(dayN[1]);
      if (Number.isFinite(n) && n > 0) { dayOffset = n; hasDayCue = true; }
    }
  }

  // 只有模糊时间、没有日期：给一个保守的到期点
  if (!hasDayCue) {
    if (/(?:等会儿?|待会儿?|一会儿?|马上)/.test(s)) return Math.round(now + 30 * 60000);
    if (/(?:回头|晚点|稍后)/.test(s)) return Math.round(now + 2 * 3600000);
  }

  // 绝对日期：「12月25号 / 12月25日」
  let absMonth = 0; let absDay = 0;
  if (!hasDayCue) {
    const md = /(\d{1,2})月(\d{1,2})[日号]/.exec(s);
    if (md) { absMonth = Number(md[1]); absDay = Number(md[2]); }
  }
  if (!hasDayCue && !absMonth) return 0;

  // 具体几点（支持阿拉伯/中文数字 + 早上/下午/晚上 + 半/分）
  let hour = -1;
  let minute = 0;
  const clockMatch = /(今早|明早|今晚|明晚|早上|上午|中午|下午|傍晚|晚上|夜里|凌晨)?\s*(\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:点|:|：)\s*(半|\d{1,2})?/.exec(s);
  if (clockMatch) {
    const period = clockMatch[1] || '';
    let h = parseSmallCnNumber(clockMatch[2]);
    if (Number.isFinite(h) && h >= 0 && h <= 24) {
      if ((period === '下午' || period === '傍晚' || period === '晚上' || period === '今晚' || period === '明晚') && h < 12) h += 12;
      if (period === '中午' && h < 11) h += 12;
      hour = h % 24;
      if (clockMatch[3] === '半') minute = 30;
      else if (clockMatch[3]) minute = Math.min(59, Math.max(0, Number(clockMatch[3]) || 0));
    }
  }
  if (hour < 0) {
    if (/明早|今早|早上|上午/.test(s)) { hour = 8; minute = 30; }
    else if (/今晚|明晚|晚上|夜里/.test(s)) { hour = 20; minute = 30; }
    else if (/中午/.test(s)) { hour = 12; minute = 0; }
    else { hour = 10; minute = 0; }
  }

  let target;
  if (absMonth) {
    target = Date.UTC(bj.getUTCFullYear(), absMonth - 1, absDay, hour, minute, 0) - 8 * 3600000;
    if (target <= now + 60000) target = Date.UTC(bj.getUTCFullYear() + 1, absMonth - 1, absDay, hour, minute, 0) - 8 * 3600000;
  } else {
    target = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate() + dayOffset, hour, minute, 0) - 8 * 3600000;
    if (!hasDayCue && target <= now + 60000) target += 24 * 3600000;
  }
  return Math.round(target);
}

// 机器人自己的承诺句式（保守：必须有"我答应/承诺动作"或"时间 + 兑现动作"）
const SELF_PROMISE_RES = [
  /我(?:答应你|答应|保证|说定了?|说好了|记下了|记着呢|帮你记着|到时候提醒你|准时叫你|叫你起床)[，,\s]*[^。！？!?~～\n]{2,40}/,
  /(?:今晚|今早|今天|明天|明早|明晚|后天|大后天|这周末|本周末|周末|下周[一二三四五六日天]?|\d{1,2}月\d{1,2}[日号])[^。！？!?~～\n]{0,16}(?:叫你|喊你|提醒你|告诉你|发给你|给你发|给你看|帮你查|帮你问|帮你看|帮你找|带给你)[^。！？!?~～\n]{0,20}/,
  /(?:回头|等会儿?|待会儿?|晚点|稍后)[，,\s]*(?:我)?(?:帮你|给你|找你|提醒你|告诉你|发你|发给你)[^。！？!?~～\n]{1,28}/,
];

// 反问、假设、过去式、转述别人的话 —— 一律不记
const PROMISE_SKIP_RE = /[?？]|(?:吗|呢|么)\s*$|如果|要是|假如|万一|上次|之前|昨天|前天|别人|他说|她说|他们说|听说/;

/**
 * 从机器人**已发出**的一条文字里抽自己的承诺。宁少勿错：一条最多两条。
 * @returns {Array<{content:string, quote:string, dueAt:number}>}
 */
export function extractSelfPromises(text = '', { now = Date.now() } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length < 4 || raw.length > 300) return [];
  const out = [];
  for (const seg of raw.split(/[。！？!?~～；;\n]+/)) {
    const s = seg.trim();
    if (!s || s.length < 4 || PROMISE_SKIP_RE.test(s)) continue;
    let matched = '';
    for (const re of SELF_PROMISE_RES) {
      const m = re.exec(s);
      if (m) { matched = m[0]; break; }
    }
    if (!matched) continue;
    const content = matched.replace(/^[，,：:\s]+|[啦呀呢哦嘛~～，,。.!！\s]+$/g, '').trim().slice(0, 60);
    if (content.length < 3) continue;
    if (out.some((x) => x.content === content)) continue;
    out.push({ content, quote: s.slice(0, 100), dueAt: parsePromiseDueAt(s, now) });
    if (out.length >= 2) break;
  }
  return out;
}

/** dueAt → 「12-22 08:30」；给面板/日志用（profile.js 里渲染时用本地时区另算）。 */
export function formatPromiseDue(dueAt) {
  const t = Number(dueAt) || 0;
  if (!t) return '';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}