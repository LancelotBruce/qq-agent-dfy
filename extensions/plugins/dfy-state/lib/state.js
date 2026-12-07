/**
 * dfy-state 的状态模型：只做行为刻度，不做生理/医学模拟。
 * 所有时间按宿主本地时区计算；结算惰性触发，不常驻 timer。
 */

export const DEFAULTS = Object.freeze({
  version: 1,
  updatedAt: 0,
  energy: 70,
  mood: 0,
  discomfort: 0,
  sleepyBoost: 0,
  lastTickAt: 0,
  // 当天的日历覆盖（只在当天有效）：{ date: 'YYYY-MM-DD', kind: 'holiday' | 'workday' }
  moodDayOverride: null,
  history: []
});

const clamp = (v, min, max) => Math.min(max, Math.max(min, Number(v) || 0));
const round1 = (v) => Math.round(Number(v) * 10) / 10;
const roundInt = (v) => Math.round(Number(v) || 0);

export function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULTS));
}

export function parseClock(text, fallback) {
  const m = String(text || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Number(m[1]), min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  return h + min / 60;
}

function inSleepWindow(hour, startHour, endHour) {
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

/** 本地时间 + 精力推导困意；不单独落盘。 */
export function deriveSleepy(state, now, settings = {}) {
  const d = new Date(now);
  const hour = d.getHours() + d.getMinutes() / 60;
  const s = {
    sleepStart: parseClock(settings.sleepStart, 0.5),
    sleepEnd: parseClock(settings.sleepEnd, 7.5)
  };
  let base = 15;
  if (inSleepWindow(hour, s.sleepStart, s.sleepEnd)) base = 78;
  else if (hour >= 23 || hour < 0.5) base = 46;
  else if (hour >= 21.5) base = 34;
  else if (hour >= 13 && hour < 14.5) base = 34;
  else if (hour >= 7.5 && hour < 9) base = 30;
  const lowEnergy = Math.max(0, 70 - Number(state.energy || 0));
  // 当天的随机困意偏移：有人今天就是睡不醒，有人今天精神。同一天内恒定。
  const bias = dailySeed(dayKey(now), settings).sleepyBias;
  return clamp(base + lowEnergy * 0.35 + Number(state.sleepyBoost || 0) + bias, 0, 100);
}

/* ---------------- 日历：工作日 / 周末 / 节假日 / 补班 ---------------- */

const DAY_MS = 86400000;

/** 本地日期键 YYYY-MM-DD。 */
export function dayKey(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dateOf(key) {
  return Date.parse(`${key}T00:00:00`);
}

/**
 * 判断某天是什么日子。
 * 优先级：当天手动覆盖 > 补班表 > 节假日表 > 星期。
 * holidays: [{ name, from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }]
 * makeupWorkdays: ['YYYY-MM-DD', ...]
 * override: { date: 'YYYY-MM-DD', kind: 'holiday' | 'workday' }（只在 date 当天有效）
 */
export function classifyDay(now, settings = {}) {
  const key = dayKey(now);
  const wd = new Date(now).getDay();
  const override = settings.override;
  if (override && override.date === key && (override.kind === 'holiday' || override.kind === 'workday')) {
    return { key, kind: override.kind, isOff: override.kind === 'holiday', label: override.kind === 'holiday' ? '假日（手动）' : '上班（手动）', manual: true };
  }
  const makeup = Array.isArray(settings.makeupWorkdays) ? settings.makeupWorkdays : [];
  if (makeup.includes(key)) return { key, kind: 'makeup', isOff: false, label: '补班', manual: false };
  const hit = holidayRange(key, settings);
  if (hit) return { key, kind: 'holiday', isOff: true, label: hit.name, manual: false };
  if (wd === 0 || wd === 6) return { key, kind: 'weekend', isOff: true, label: '周末', manual: false };
  return { key, kind: 'workday', isOff: false, label: '工作日', manual: false };
}

/** 这一天落在哪个假期区间里，返回 { name, index, total }；不在假期里返回 null。 */
export function holidayRange(key, settings = {}) {
  const holidays = Array.isArray(settings.holidays) ? settings.holidays : [];
  for (const h of holidays) {
    if (!h || !h.from || !h.to) continue;
    if (key < h.from || key > h.to) continue;
    const total = Math.round((dateOf(h.to) - dateOf(h.from)) / DAY_MS) + 1;
    const index = Math.round((dateOf(key) - dateOf(h.from)) / DAY_MS);
    return { name: String(h.name || '假期'), index, total };
  }
  return null;
}

/**
 * 把「当天手动覆盖」从 state 带进 settings 再判定。
 * 手动覆盖存在 state 上（跟着 kv 走、过零点自清），而判定函数只认 settings.override，
 * 所有需要「今天到底是什么日子」的调用方都必须走这里，别各自拼一遍。
 */
export function dayOf(now, state, settings = {}) {
  return classifyDay(now, { ...settings, override: state?.moodDayOverride ?? null });
}

function num(settings, name, fallback) {
  const v = Number(settings?.[name]);
  return Number.isFinite(v) ? v : fallback;
}

/**
 * 日历带来的心情基线。与 deriveSleepy 同构：不落盘，按本地时间实时推导，
 * 只在有限的几个时刻跳变（周五 18:00、零点、假期首/末日 18:00 等），
 * 保证档位不变时注入文本完全一致，不破坏提示词缓存。
 * 只返回基线，手动残差仍存在 state.mood 里、照旧向 0 回中。
 */
export function deriveMoodBase(state, now, settings = {}) {
  const d = new Date(now);
  const hour = d.getHours() + d.getMinutes() / 60;
  const wd = d.getDay();
  const c = dayOf(now, state, settings);

  if (c.manual) return c.kind === 'holiday' ? num(settings, 'moodHolidayMiddle', 1) : num(settings, 'moodMakeupDay', -0.5);

  if (c.kind === 'makeup') return num(settings, 'moodMakeupDay', -0.5);

  if (c.kind === 'holiday') {
    const pos = holidayRange(c.key, settings) || { name: c.label, index: 0, total: 1 };
    const first = num(settings, 'moodHolidayFirst', 1.5);
    const middle = num(settings, 'moodHolidayMiddle', 1);
    const lastEve = num(settings, 'moodHolidayLastEvening', -1);
    if (pos.total <= 1) return hour >= 18 ? middle * 0.6 : middle;
    if (pos.index === 0) return hour >= 18 ? middle : first;
    if (pos.index === pos.total - 1) return hour >= 18 ? lastEve : middle * 0.6;
    return middle;
  }

  if (c.kind === 'weekend') {
    if (wd === 6) return hour >= 18 ? num(settings, 'moodSaturdayEvening', 0.9) : num(settings, 'moodSaturday', 1.2);
    return hour >= 20 ? num(settings, 'moodSundayEvening', -0.5) : num(settings, 'moodSunday', 0.7);
  }

  // 工作日：本周五 18:00 后算进周末心情；长假后的第一个工作日略沉。
  // 只认「昨天真的是假期」——普通周末之后的周一不额外扣分，
  // 否则每周一都掉到「有点闷」，等于给日历塞了条周期性噪音。
  if (wd === 5 && hour >= 18) return num(settings, 'moodFridayEvening', 0.8);
  const yesterday = dayOf(now - DAY_MS, state, settings);
  const wasLongBreak = yesterday.kind === 'holiday' || (yesterday.manual && yesterday.kind === 'holiday');
  if (wasLongBreak) return num(settings, 'moodPostHoliday', -0.8);
  return num(settings, 'moodWorkday', 0);
}

/**
 * 注入用的那一行「今天是什么日子」。只写事实，不写「所以你现在应该怎样」——
 * 后者与上面心情档位的指令重复，且把因果讲给模型听容易被复述出去。
 * 普通工作日返回空串：每周五分之四都是工作日，写进去只会变成每轮噪音。
 */
export function calendarNote(now, settings = {}, state = null) {
  const c = dayOf(now, state, settings);
  if (c.kind === 'workday' && !c.manual) return '';
  if (c.kind === 'makeup') return '（今天是补班的工作日。）';
  if (c.manual) return c.kind === 'holiday' ? '（今天手动标成休息日。）' : '（今天手动标成上班日。）';
  if (c.kind === 'weekend') return '（今天是周末。）';
  const r = holidayRange(c.key, settings);
  if (!r) return '';
  return r.total > 1 ? `（今天是${r.name}假期第 ${r.index + 1} 天，共 ${r.total} 天。）` : `（今天是${r.name}。）`;
}

/* ---------------- 每日随机：同一天内恒定，只在零点换一套 ---------------- */

/** FNV-1a：把日期串压成 32 位种子。不用 Math.random，因为它每次进程都不同。 */
function hashSeed(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32：小、快、分布好的确定性伪随机。同种子必得同序列。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 某一天的随机量。同一个日期永远得到同一组值：重启、热重载、换进程都不变，
 * 只有跨零点才换一套 —— 这是它能和提示词缓存共存的前提。
 *
 * 分布用三个均匀数的均值（Irwin–Hall）近似正态：天天走极端会显得假，
 * 大多数人多数日子都在中间，偶尔才有特别好或特别糟的一天。
 *
 * energyPeak 是这一天的精力上限（46–100）；moodBias、sleepyBias 在日历基线上再叠一点。
 */
export function dailySeed(key, settings = {}) {
  if (settings.dailyRandom === false) return { key, energyPeak: 100, moodBias: 0, sleepyBias: 0 };
  // 换 dailyRandomSeed 就换一整套序列，等于重新洗牌，不必等跨年。
  const rand = mulberry32(hashSeed(`${key}|${settings.dailyRandomSeed || ''}`));
  const bell = () => (rand() + rand() + rand()) / 3;
  return {
    key,
    // 当天精力能回到的上限。46–100，均值约 73：多数日子正常，偶尔精神特别好或特别差。
    energyPeak: Math.round(46 + bell() * 54),
    // 心情偏移 ±1.5（多数日子在 ±0.5 内）。日历基线管"今天是什么日子"，这项管"今天心情本来怎么样"。
    moodBias: round1((bell() - 0.5) * 3),
    // 困意偏移约 −22~+27，中位 +2（略偏困，因为「今天没睡好」比「今天神清气爽」更常见）。
    // 白天基数只有 15，多数日子加了也不到"有点困"；只有精力上限也偏低的那几天才会白天发困。
    sleepyBias: Math.round((bell() - 0.45) * 50)
  };
}

/** 这一天的精力上限。dailyRandom 关掉时就是满格 100，行为退回 0.3.0。 */
function peakOf(now, settings) {
  return dailySeed(dayKey(now), settings).energyPeak;
}

/** 惰性结算：把上次结算到现在的精力、心情、不适补齐。 */
export function tick(state, now, settings = {}) {
  const last = Number(state.lastTickAt || 0);
  if (!last || now <= last) {
    state.lastTickAt = now;
    state.updatedAt = now;
    return state;
  }
  const s = {
    energyDecayPerHour: clamp(settings.energyDecayPerHour ?? 1, 0, 20),
    sleepStart: parseClock(settings.sleepStart, 0.5),
    sleepEnd: parseClock(settings.sleepEnd, 7.5),
    sleepRecoverPerHour: clamp(settings.sleepRecoverPerHour ?? 6, 0, 30),
    moodReturnPerHour: clamp(settings.moodReturnPerHour ?? 0.2, 0, 3),
    discomfortDecayHours: clamp(settings.discomfortDecayHours ?? 6, 0, 48),
    maxAdjust: clamp(settings.maxAdjust ?? 10, 1, 50)
  };

  let elapsed = 0;
  let cursor = last;
  // 15 分钟一步，最多补 72 小时，避免旧文件放几个月后一次算爆。
  const maxElapsed = 72 * 3600 * 1000;
  const end = Math.min(now, last + maxElapsed);
  const stepMs = 15 * 60 * 1000;
  while (cursor < end) {
    const dt = Math.min(stepMs, end - cursor);
    const h = new Date(cursor).getHours() + new Date(cursor).getMinutes() / 60;
    const sleep = inSleepWindow(h, s.sleepStart, s.sleepEnd);
    // 当天有精力上限：回血不越过它。这样「今天精神不好」是一整天的，
    // 而不是睡一觉就抹平——否则随机只在凌晨有意义。
    // 上限比存量低时不硬砍，按每步最多 2 点往下顺：跨零点从 95 直接掉到 55
    // 一眼就假，慢慢滑下去才像「今天确实提不起劲」。
    const peak = peakOf(cursor, settings);
    const prev = Number(state.energy || 0);
    const delta = (sleep ? s.sleepRecoverPerHour : -s.energyDecayPerHour) * (dt / 3600000);
    let next = prev + delta;
    if (next > peak) next = Math.max(peak, prev - 2);
    state.energy = clamp(next, 0, 100);
    if (Number(state.mood || 0) > 0) state.mood = Math.max(0, Number(state.mood) - s.moodReturnPerHour * (dt / 3600000));
    else if (Number(state.mood || 0) < 0) state.mood = Math.min(0, Number(state.mood) + s.moodReturnPerHour * (dt / 3600000));
    if (Number(state.sleepyBoost || 0) > 0) state.sleepyBoost = Math.max(0, Number(state.sleepyBoost) - 8 * (dt / 3600000));
    elapsed += dt;
    cursor += dt;
  }

  if (s.discomfortDecayHours > 0 && elapsed > 0) {
    state.discomfort = clamp(Number(state.discomfort || 0) - Math.floor(elapsed / (s.discomfortDecayHours * 3600000)), 0, 2);
  }

  state.energy = round1(clamp(state.energy, 0, 100));
  state.mood = round1(clamp(state.mood, -3, 3));
  state.discomfort = clamp(Math.round(state.discomfort), 0, 2);
  state.sleepyBoost = round1(clamp(state.sleepyBoost, 0, 60));
  // 手动导过的日历标记只认当天：过了零点就作废，不用等下一次 apply。
  state.moodDayOverride = sanitizeOverride(state.moodDayOverride, now);
  state.lastTickAt = now;
  state.updatedAt = now;
  return state;
}

export function values(state, now, settings = {}) {
  // 心情 = 手动残差（落盘、向 0 回中）+ 日历基线 + 当天随机偏移 + 本轮对面的人带来的偏移，
  // 前两项实时推导不落盘，最后一项由宿主侧按本轮说话的人算好传进来（settings.peopleBias）。
  const base = deriveMoodBase(state, now, settings);
  const day = dailySeed(dayKey(now), settings);
  const people = round1(clamp(Number(settings.peopleBias) || 0, -1.5, 1.5));
  return {
    energy: Math.round(clamp(state.energy, 0, 100)),
    mood: round1(clamp(Number(state.mood || 0) + base + day.moodBias + people, -3, 3)),
    moodBase: round1(base),
    moodDayBias: day.moodBias,
    moodPeopleBias: people,
    discomfort: clamp(Math.round(state.discomfort), 0, 2),
    sleepy: Math.round(deriveSleepy(state, now, settings))
  };
}

export function labels(v) {
  const energy = v.energy >= 80 ? '精神足' : v.energy >= 60 ? '正常' : v.energy >= 40 ? '精力偏低' : '精力很低';
  const mood = v.mood >= 2 ? '心情好' : v.mood >= 0.5 ? '心情不错' : v.mood > -0.5 ? '平稳' : v.mood > -2 ? '有点闷' : '低落';
  const discomfort = v.discomfort >= 2 ? '很难受' : v.discomfort === 1 ? '有点不舒服' : '没有不适';
  const sleepy = v.sleepy >= 70 ? '很困' : v.sleepy >= 40 ? '有点困' : '不困';
  return { energy, mood, discomfort, sleepy };
}

export function sentence(v) {
  const l = labels(v);
  const parts = [];
  if (l.energy !== '正常') parts.push(l.energy);
  if (l.sleepy !== '不困') parts.push(l.sleepy);
  if (v.mood <= -1) parts.push(l.mood);
  if (v.discomfort > 0) parts.push(l.discomfort);
  return parts.length ? `现在${parts.join('、')}。` : '现在状态平稳。';
}

/** 每轮注入用的短句，最多 40 字。 */
export function promptLine(v, maxChars = 40) {
  const l = labels(v);
  const bits = [];
  // 只有精力不足才提示；「精神足」是睡醒后的常态，写进提示词会变成每轮噪音，
  // 还会和后面「别硬撑」自相矛盾。
  if (v.energy < 60) bits.push(l.energy);
  if (l.sleepy !== '不困') bits.push(l.sleepy);
  if (v.mood <= -1) bits.push(l.mood);
  if (v.discomfort > 0) bits.push(l.discomfort);
  if (!bits.length) return '';
  const text = `（状态：${bits.join('、')}。话短一点，别硬撑；不要解释这条状态。）`;
  return text.slice(0, Math.max(20, maxChars));
}

/**
 * 系统提示词里的状态段。与 promptLine 的区别：这里给的是「行为指令」，不是标签罗列。
 * 只写档位标签，不写数值：精力每小时 -1、困意随时段动，数字写进去这段就几乎每小时
 * 变一次，提示词前缀缓存全打空（实测一天变 16 次，只写档位降到 2 次）。
 * 档位不变文本完全一致。只改语气、句长、主动性；事实判断、权限、工具选择一律不动。
 */
export function stateSection(v, opts = {}) {
  const l = labels(v);
  const lines = ['【我此刻的状态（自己知道就行，别向群友报数值，也别说"根据我的状态"）】'];
  lines.push(`精力：${l.energy}｜心情：${l.mood}｜困意：${l.sleepy}｜不适：${l.discomfort === '没有不适' ? '无' : l.discomfort}`);
  const dayLine = String(opts.dayLine || '').trim();
  if (dayLine) lines.push(dayLine);
  // 这轮说话的人跟自己熟不熟：由宿主侧按需算好传进来，lib 不碰任何外部数据。
  const peopleLine = String(opts.peopleLine || '').trim();
  if (peopleLine) lines.push(peopleLine);
  const tips = [];
  if (v.energy < 40) tips.push('精力很低：句子尽量短，能不说就不说，不主动挑话题，别硬撑也别解释。');
  else if (v.energy < 60) tips.push('精力偏低：说话收着点，一次一两句，不主动开新话题。');
  else if (v.energy >= 85 && v.sleepy < 70) tips.push('精力足：可以活泼一点，愿意接梗，也敢主动搭一句。');
  if (v.mood >= 1.5) tips.push('心情好：语气轻快，可以带点笑，别端着。');
  else if (v.mood >= 0.5) tips.push('心情不错：语气放松，比平时软一点。');
  else if (v.mood <= -1.5) tips.push('情绪低：话少、语气淡，别装开心，也别解释为什么。');
  else if (v.mood <= -0.5) tips.push('有点闷：不主动起哄，别人搭话就简短回应。');
  if (v.sleepy >= 70) tips.push('很困：反应慢半拍，短句，少解释；被问怎么没精神就说困。');
  else if (v.sleepy >= 40) tips.push('有点困：别写长段落，收着说。');
  if (v.discomfort >= 2) tips.push('身体很难受：能少说就少说，不主动接话。');
  else if (v.discomfort === 1) tips.push('有点不舒服：语气软一点，少说两句。');
  // 精力数值高但困意也高（比如凌晨刚补过觉）：不解释这个矛盾，直接按困的状态说，别嘴硬。
  if (v.sleepy >= 70 && v.energy >= 80) tips.push('精力数值高但困意也高：别嘴硬说自己不困，按困的状态说话。');
  if (!tips.length) tips.push('状态平稳：不用刻意演情绪，正常说话就行。');
  lines.push(...tips.map((t) => `- ${t}`));
  lines.push('- 这些只改语气、句长和主动性；事实、判断、权限、工具选择一律不变。');
  return lines.join('\n');
}

/** 默认状态附近不注入，省 token。困意阈值与 labels 的 40 对齐：一「有点困」就提示。 */
export function isDefaultish(state, v) {
  return v.energy >= 60
    && Math.abs(v.mood) < 0.5
    && v.discomfort === 0
    && v.sleepy < 40;
}

/** 校验手动日历覆盖：只接受当天、只接受 holiday/workday 两种。 */
function sanitizeOverride(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind === 'holiday' ? 'holiday' : raw.kind === 'workday' ? 'workday' : null;
  if (!kind) return null;
  const date = String(raw.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  // 2026-99-99 这种能过正则但解析不出时间，Date.parse 给 NaN，一并挡掉。
  if (!Number.isFinite(Date.parse(`${date}T00:00:00`))) return null;
  // 跨天自动失效：昨天的覆盖不许再影响今天。
  if (now !== undefined && date !== dayKey(now)) return null;
  return { date, kind };
}

export function apply(state, now, patch = {}, settings = {}) {
  tick(state, now, settings);
  const maxAdjust = clamp(settings.maxAdjust ?? 10, 1, 50);
  const note = String(patch.note || '').slice(0, 60);
  if (patch.reset) {
    state.energy = 70;
    state.mood = 0;
    state.discomfort = 0;
    state.sleepyBoost = 0;
    state.moodDayOverride = null;
  } else {
    if (patch.moodDayOverride !== undefined) state.moodDayOverride = sanitizeOverride(patch.moodDayOverride, now);
    if (patch.energyDelta !== undefined) {
      state.energy = clamp(Number(state.energy) + clamp(patch.energyDelta, -maxAdjust, maxAdjust), 0, 100);
    }
    if (patch.energy !== undefined) state.energy = clamp(patch.energy, 0, 100);
    if (patch.moodDelta !== undefined) state.mood = clamp(Number(state.mood) + clamp(patch.moodDelta, -1, 1), -3, 3);
    if (patch.mood !== undefined) state.mood = clamp(patch.mood, -3, 3);
    if (patch.discomfortDelta !== undefined) state.discomfort = clamp(Math.round(Number(state.discomfort) + clamp(patch.discomfortDelta, -1, 1)), 0, 2);
    if (patch.discomfort !== undefined) state.discomfort = clamp(Math.round(patch.discomfort), 0, 2);
    if (patch.sleepyBoostDelta !== undefined) state.sleepyBoost = clamp(Number(state.sleepyBoost) + clamp(patch.sleepyBoostDelta, 0, 20), 0, 60);
  }
  state.energy = round1(clamp(state.energy, 0, 100));
  state.mood = round1(clamp(state.mood, -3, 3));
  state.discomfort = clamp(Math.round(state.discomfort), 0, 2);
  state.sleepyBoost = round1(clamp(state.sleepyBoost, 0, 60));
  state.moodDayOverride = sanitizeOverride(state.moodDayOverride, now);
  state.updatedAt = now;
  const v = values(state, now, settings);
  state.history = Array.isArray(state.history) ? state.history : [];
  state.history.push({
    at: now,
    energy: v.energy,
    mood: v.mood,
    discomfort: v.discomfort,
    sleepy: v.sleepy,
    note
  });
  if (state.history.length > 30) state.history = state.history.slice(-30);
  return state;
}

export function sanitize(raw) {
  const base = cloneDefaults();
  if (!raw || typeof raw !== 'object') return base;
  const state = {
    ...base,
    version: 1,
    updatedAt: Number(raw.updatedAt) || 0,
    energy: clamp(raw.energy ?? base.energy, 0, 100),
    mood: clamp(raw.mood ?? base.mood, -3, 3),
    discomfort: clamp(Math.round(raw.discomfort ?? base.discomfort), 0, 2),
    sleepyBoost: clamp(raw.sleepyBoost ?? 0, 0, 60),
    lastTickAt: Number(raw.lastTickAt) || 0,
    moodDayOverride: null,
    history: Array.isArray(raw.history) ? raw.history.slice(-30) : []
  };
  // 加载时不带 now：过期覆盖留给下一次 apply/tick 时按当天清掉，
  // 这里只管格式合法，避免 kv.json 里一条脏数据长期留在内存里被反复读取。
  state.moodDayOverride = sanitizeOverride(raw.moodDayOverride);
  state.energy = round1(state.energy);
  state.mood = round1(state.mood);
  return state;
}

export const internals = { clamp, round1, roundInt, inSleepWindow, dayKey, classifyDay, holidayRange, deriveMoodBase, dayOf, calendarNote, dailySeed };
