/**
 * dfy-state —— 某机器人的轻状态灯
 *
 * 只记录精力、心情、不适、困意，影响语气/句长/主动性；
 * 不影响判断、权限、拒绝、安全与工具选择；不做医学模拟。
 */

import fs from 'node:fs';
import path from 'node:path';
// 数据根必须走宿主垫片：0.4 兼容模式会把插件解包到 data-v05/extension-cache 再加载，
// 用 import.meta.url 往上数目录会落进缓存目录，写出来的文件面板根本读不到。
import { DATA_DIR } from '../../src/config.js';
import { apply, sanitize, tick, values, labels, sentence, stateSection, cloneDefaults, dayOf, calendarNote, dayKey, dailySeed } from './lib/state.js';

const BUILD_TAG = 'v0.5.0';
// 跨插件进度约定：每个插件写 data-v05/plugin-progress/<插件id>.json，「插件工作进度」面板扫这个目录聚合。
// 这个插件原本刻意不碰外部文件（状态走 api.storage），这里只为让面板看得见，写失败不影响主体。
const PROGRESS_DIR = path.join(DATA_DIR, 'plugin-progress');
const PROGRESS_FILE = path.join(PROGRESS_DIR, 'dfy-state.json');
const PROGRESS_NAME = '某机器人状态灯';
const PROGRESS_GAP_MS = 60 * 1000; // 一分钟最多刷一次，别把面板目录写成热点
let progressAt = 0;
let api = null;
let state = cloneDefaults();
// 上一次注入到系统提示词的状态签名：档位不变就不重复写日志，避免每轮刷屏。
let lastSectionSig = '';
// 上一轮算出来的「对面的人带来的心情偏移」：只给 /状态 和面板展示用，
// 不落盘。promptSections 是异步的，算完放这儿，同步的 textOf 才拿得到。
let lastPeople = { bias: 0, line: '', top: null, count: 0 };
const log = (...args) => {
  try {
    if (typeof api?.log === 'function') api.log(...args);
    else api?.log?.info?.(...args);
  } catch { /* ignore */ }
};
const warn = (...args) => {
  try {
    if (typeof api?.log?.warn === 'function') api.log.warn(...args);
    else log(...args);
  } catch { /* ignore */ }
};

/**
 * 把当前四项状态同步到「插件工作进度」面板的数据文件。
 * 状态不是任务队列，所以 running / history 都留空，另给一块 state 快照，
 * 面板按 id 特判渲染；写失败只影响面板显示，不影响状态灯本身。
 */
function writeProgress(force = false) {
  const now = Date.now();
  if (!force && now - progressAt < PROGRESS_GAP_MS) return;
  try {
    const s = settings();
    if (!s.enabled) return;
    const v = values(state, now, s);
    const l = labels(v);
    const c = dayOf(now, state, s);
    const stage = `${l.energy}·${l.mood}·${l.discomfort}·${l.sleepy}`;
    fs.mkdirSync(PROGRESS_DIR, { recursive: true });
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify({
      id: 'dfy-state',
      name: PROGRESS_NAME,
      updatedAt: now,
      running: [],
      history: [],
      state: {
        energy: v.energy,
        mood: v.mood,
        moodBase: v.moodBase,
        moodDayBias: v.moodDayBias,
        // 人这一股只在 promptSections 里算好（异步），面板和 /状态 复用同一个缓存值，
        // 保证「面板上看到的」和「提示词里真正注入的」是同一个数。
        moodPeopleBias: lastPeople.bias,
        people: lastPeople.top && Number(lastPeople.top.level) > 0
          ? { userId: String(lastPeople.top.userId || ''), name: String(lastPeople.top.name || ''), level: Number(lastPeople.top.level) || 0, title: String(lastPeople.top.title || '') }
          : null,
        peopleCount: lastPeople.count,
        energyPeak: s.dailyRandom === false ? 100 : dailySeed(dayKey(now), s).energyPeak,
        discomfort: v.discomfort,
        sleepy: v.sleepy,
        day: c.label,
        dayKind: c.kind,
        stage,
        inject: s.inject === true,
        at: now
      }
    }), 'utf8');
    progressAt = now;
  } catch (error) {
    // 写失败只影响面板显示，但要留一行，否则「面板上没这行」无从排查
    warn(`写进度失败：${error?.message ?? error}`);
  }
}

/** 内置节假日表（国务院办公厅通知），settings.holidays 非空时以配置为准。 */
const BUILTIN_HOLIDAYS = [
  { name: '元旦', from: '2027-01-01', to: '2027-01-03' },
  { name: '春节', from: '2027-02-05', to: '2027-02-13' },
  { name: '清明', from: '2027-04-03', to: '2027-04-05' },
  { name: '劳动节', from: '2027-05-01', to: '2027-05-05' },
  { name: '端午', from: '2027-06-09', to: '2027-06-09' },
  { name: '中秋', from: '2027-09-15', to: '2027-09-15' },
  { name: '国庆', from: '2027-10-01', to: '2027-10-07' }
];
const BUILTIN_MAKEUP = ['2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09'];

function settings() {
  let raw = {};
  try {
    if (typeof api?.config === 'function') raw = api.config() || {};
    else if (api?.config?.all) raw = api.config.all() || {};
    else raw = {};
  } catch { raw = {}; }
  const holidays = Array.isArray(raw.holidays) && raw.holidays.length ? raw.holidays : BUILTIN_HOLIDAYS;
  const makeupWorkdays = Array.isArray(raw.makeupWorkdays) && raw.makeupWorkdays.length ? raw.makeupWorkdays : BUILTIN_MAKEUP;
  return {
    enabled: raw.enabled !== false,
    inject: raw.inject === true,
    ownerQq: String(raw.ownerQq ?? '1000000000'),
    energyDecayPerHour: Number(raw.energyDecayPerHour ?? 1),
    sleepStart: String(raw.sleepStart ?? '00:30'),
    sleepEnd: String(raw.sleepEnd ?? '07:30'),
    sleepRecoverPerHour: Number(raw.sleepRecoverPerHour ?? 6),
    moodReturnPerHour: Number(raw.moodReturnPerHour ?? 0.2),
    discomfortDecayHours: Number(raw.discomfortDecayHours ?? 6),
    maxAdjust: Number(raw.maxAdjust ?? 10),
    holidays,
    makeupWorkdays,
    // 假期日线注入：默认开。关掉只影响提示词里那一行，基线照算。
    calendarLine: raw.calendarLine !== false,
    moodWorkday: Number(raw.moodWorkday ?? 0),
    moodFridayEvening: Number(raw.moodFridayEvening ?? 0.8),
    moodSaturday: Number(raw.moodSaturday ?? 1.2),
    moodSaturdayEvening: Number(raw.moodSaturdayEvening ?? 0.9),
    moodSunday: Number(raw.moodSunday ?? 0.7),
    moodSundayEvening: Number(raw.moodSundayEvening ?? -0.5),
    moodHolidayFirst: Number(raw.moodHolidayFirst ?? 1.5),
    moodHolidayMiddle: Number(raw.moodHolidayMiddle ?? 1),
    moodHolidayLastEvening: Number(raw.moodHolidayLastEvening ?? -1),
    moodMakeupDay: Number(raw.moodMakeupDay ?? -0.5),
    moodPostHoliday: Number(raw.moodPostHoliday ?? -0.8),
    // 每日随机：默认开。按日期做种子，同一天恒定，只有跨零点才换一套。
    dailyRandom: raw.dailyRandom !== false,
    dailyRandomSeed: String(raw.dailyRandomSeed ?? ''),
    // 按人取用：本轮开口的人里最熟的那个，能轻微带动心情（默认 ±0.6 封顶）。
    // 依赖 affinity 暴露的只读能力 affinity.read；对方没装/没激活就当没影响。
    peopleMood: raw.peopleMood !== false,
    peopleMoodMax: Number(raw.peopleMoodMax ?? 0.6),
    peopleLine: raw.peopleLine !== false
  };
}

/**
 * 注入用的日历那一行：直接交给 lib 的 calendarNote，
 * 覆盖与假期判定都只在那里做一次，避免两份逻辑漂移。
 */
function dayLine(now, s) {
  return calendarNote(now, s, state);
}

function owners() {
  return settings().ownerQq.split(/[,，\s]+/).map((x) => x.replace(/[^0-9]/g, '')).filter(Boolean);
}

function isOwner(senderId) {
  const id = String(senderId ?? '').replace(/[^0-9]/g, '');
  return Boolean(id) && owners().includes(id);
}

function isOwnerPrivateChat(chatKey) {
  const key = String(chatKey || '');
  if (!key.startsWith('private:')) return false;
  return owners().includes(key.slice('private:'.length));
}

function load() {
  try {
    let raw = api.storage.get('state');
    if (typeof raw === 'string') raw = JSON.parse(raw);
    state = sanitize(raw);
  } catch (error) {
    warn(`读取状态失败，回默认值：${error?.message ?? error}`);
    state = cloneDefaults();
  }
  return state;
}

/** 热重载 / 停用 / 卸载时内核会让插件实例失效，此时任何存储写入都注定失败，
 *  状态也随实例一起作废——不该当成故障刷 warn。 */
function staleInstance(error) {
  return /插件实例已失效|插件实例已停止|插件回调已失效/.test(String(error?.message ?? error ?? ''));
}

function save() {
  try {
    state.updatedAt = Date.now();
    api.storage.set('state', state);
  } catch (error) {
    if (staleInstance(error)) return;
    warn(`保存状态失败：${error?.message ?? error}`);
  }
}

function ensureTick() {
  const s = settings();
  if (!s.enabled) return state;
  try { tick(state, Date.now(), s); save(); } catch (error) { warn(`结算失败：${error?.message ?? error}`); }
  writeProgress();
  return state;
}

function textOf() {
  const now = Date.now();
  const s = settings();
  // /状态 是同步查看：带上上一轮真正注入时算出的「人」那一股，保证屏幕上和提示词里一致。
  const v = values(ensureTick(), now, { ...s, peopleBias: lastPeople.bias });
  const c = dayOf(now, state, s);
  // 心情的来路分三股，全摊开：残差看不见、日历和当天随机要能对上账，
  // 否则「今天怎么突然闷」无从判断是日历还是掷出来的。
  const extra = [];
  if (v.moodBase) extra.push(`日历${v.moodBase > 0 ? '+' : ''}${v.moodBase}`);
  if (v.moodDayBias) extra.push(`当天${v.moodDayBias > 0 ? '+' : ''}${v.moodDayBias}`);
  if (v.moodPeopleBias) extra.push(`人${v.moodPeopleBias > 0 ? '+' : ''}${v.moodPeopleBias}`);
  const tail = extra.length ? `（${extra.join('，')}）` : '';
  // 上限是「今天回血到这儿为止」，不是「当前值封顶」：升级瞬间的旧精力可能还在上限之上，
  // 会按每步 2 点往下顺。所以文案写「回血到 X 为止」，不写「上限 X」——后者看着像自相矛盾。
  const peak = s.dailyRandom === false ? '' : `（今天回血到 ${dailySeed(dayKey(now), s).energyPeak} 为止）`;
  const who = lastPeople.top && Number(lastPeople.top.level) > 0 ? `，本轮最熟 ${String(lastPeople.top.name || '').trim() || '某位'}（Lv.${Number(lastPeople.top.level)}）` : '';
  return `精力 ${v.energy}/100${peak}｜心情 ${v.mood > 0 ? '+' : ''}${v.mood}${tail}｜不适 ${v.discomfort}/2｜困意 ${v.sleepy}/100\n${sentence(v)}\n今天：${c.label}${who}`;
}

/**
 * 档位版：只写标签、不写数值，也不带熟人等级。给「模型看得到的地方」用。
 *
 * 2026-12-21 O3 审计后发现的自相矛盾：stateSection 的段首明写「别向群友报数值」，
 * 但 state_get 工具和群聊 /状态 返回的 textOf() 把精力 78/100、回血上限、
 * 心情三项拆解、熟人 Lv. 全喂进上下文——提示词在防、工具在漏。
 * 这份只输出 labels() 的档位词 + sentence() 的一句话，日期照留（是事实不是刻度）。
 * 数值版 textOf() 不动，继续给私聊 /状态 和控制台面板对账用。
 */
function textOfShort() {
  const now = Date.now();
  const s = settings();
  const v = values(ensureTick(), now, { ...s, peopleBias: lastPeople.bias });
  const c = dayOf(now, state, s);
  const l = labels(v);
  return `精力：${l.energy}｜心情：${l.mood}｜不适：${l.discomfort === '没有不适' ? '无' : l.discomfort}｜困意：${l.sleepy}\n${sentence(v)}\n今天：${c.label}`;
}

/** 心情等级 → 偏移量：只认对面那个人跟机器人的熟络档位，不认具体分数。
 *  Lv.0 是"没记录"（新面孔），当作没影响；Lv.1 陌生略微收着，往上依次放松。 */
const PEOPLE_MOOD_BY_LEVEL = [0, -0.1, 0.05, 0.2, 0.4, 0.6];
const clampN = (v, min, max) => Math.min(max, Math.max(min, Number(v) || 0));
const round1n = (v) => Math.round(Number(v) * 10) / 10;

/** 从本轮触发批里取说话的人（跳过机器人自己）。契约里的 senderId 是字符串。 */
function speakersOf(context) {
  const out = [];
  const seen = new Set();
  for (const e of Array.isArray(context?.triggerEntries) ? context.triggerEntries : []) {
    const uid = String(e?.senderId ?? '').trim();
    if (!uid || uid === 'self' || e?.self === true) continue;
    if (seen.has(uid)) continue;
    seen.add(uid);
    out.push(uid);
  }
  return out;
}

/**
 * 问 affinity 要这几个人的好感度档位。
 * 走只读能力而不是直读人家的私有文件：写不进去、也不受别的插件落盘格式改动影响。
 * 能力没就绪（affinity 没装/没激活）返回 null，本轮当作没影响，不报错。
 */
async function readPeople(chatKey, uids) {
  if (!chatKey || !uids.length) return null;
  try {
    if (typeof api?.capability !== 'function') return null;
    const got = await api.capability('affinity.read', chatKey, uids);
    if (!got || !Array.isArray(got.users)) return null;
    return got.users;
  } catch (error) {
    warn(`读好感度失败（本轮按无影响处理）：${error?.message ?? error}`);
    return null;
  }
}

/** 本轮开口的人 ↔ 自己的熟络度，折算成心情偏移；同时给一行可注入的说明。 */
function peopleMoodOf(users, s) {
  if (!Array.isArray(users) || !users.length) return { bias: 0, line: '', top: null };
  let top = null;
  for (const u of users) {
    if (!u) continue;
    if (!top || (Number(u.level) || 0) > (Number(top.level) || 0)) top = u;
  }
  const lv = clampN(Math.round(Number(top?.level) || 0), 0, 5);
  const cap = Math.abs(Number(s.peopleMoodMax ?? 0.6)) || 0.6;
  // 按配置上限等比缩放：默认表里 Lv.5 = 0.6，正好等于上限。
  const bias = round1n(clampN((PEOPLE_MOOD_BY_LEVEL[lv] ?? 0) * (cap / 0.6), -1.5, 1.5));
  const bits = users
    .filter((u) => u && Number(u.level) > 0)
    .sort((a, b) => (Number(b.level) || 0) - (Number(a.level) || 0))
    .slice(0, 3)
    .map((u) => `${String(u.name || '').trim() || '某位群友'}（${String(u.title || '').trim() || '眼熟'}）`);
  const line = bits.length ? `- 这轮开口的人里，跟你最熟的是 ${bits.join('、')}。` : '';
  return { bias, line, top };
}

function splitArgs(a, b) {
  // 兼容 0.4 (ctx, args) 与 0.5 native (args, execution)
  if (b && typeof b === 'object' && (b.chatKey || b.session)) return { args: a || {}, ctx: b };
  return { args: b || {}, ctx: a || {} };
}

function registerTools(a) {
  a.registerTool({
    id: 'state_get',
    name: '某机器人状态',
    description: '查看她当下的状态档位（精神足 / 精力偏低 / 有点困 / 心情不错 这类词），用来调整说话语气和句长。只给行为刻度，不给数值，也不代表医学指标。',
    category: 'persona',
    icon: '🪫',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(a1, a2) {
      const { ctx } = splitArgs(a1, a2);
      try {
        if (!settings().enabled) return { content: '状态灯已关闭。' };
        return { content: textOfShort() };
      } catch (error) {
        return { content: `读状态失败：${error?.message ?? error}`, isError: true };
      }
    }
  });

  a.registerTool({
    id: 'state_set',
    name: '调某机器人状态',
    description: '主人专用，只在主人私聊里可用。设置某机器人的精力/心情/不适，day 可把今天标成休息日/上班日（只对今天有效），或 reset=true 复位；单次调整有上限，不会影响权限和安全。',
    category: 'persona',
    icon: '🎛️',
    parameters: {
      type: 'object',
      properties: {
        energy: { type: 'number', description: '精力绝对值 0–100' },
        mood: { type: 'number', description: '心情绝对值 -3–3（手动残差，日历基线另算）' },
        discomfort: { type: 'number', description: '不适 0–2' },
        reset: { type: 'boolean', description: 'true 时复位到精力 70、心情 0、不适 0' },
        day: { type: 'string', enum: ['holiday', 'workday', 'clear'], description: '把今天标成休息日/上班日，或清除当天标记（只对今天有效）' },
        note: { type: 'string', description: '可选备注，写进最近 30 条历史' }
      },
      required: []
    },
    async execute(a1, a2) {
      const { args, ctx } = splitArgs(a1, a2);
      try {
        const s = settings();
        if (!s.enabled) return { content: '状态灯已关闭。', isError: true };
        if (!isOwnerPrivateChat(ctx?.chatKey)) {
          return { content: '只有主人在私聊里能调状态；群里可以用 /状态 累/困/难受/好了。', isError: true };
        }
        if (!args || (!args.reset && args.energy === undefined && args.mood === undefined && args.discomfort === undefined && args.day === undefined)) {
          return { content: '没给要改的值。可用 energy / mood / discomfort / day / reset。', isError: true };
        }
        const patch = {
          energy: args.energy,
          mood: args.mood,
          discomfort: args.discomfort,
          reset: args.reset === true,
          note: args.note
        };
        if (args.day === 'clear') patch.moodDayOverride = null;
        else if (args.day === 'holiday' || args.day === 'workday') {
          patch.moodDayOverride = { date: dayKey(Date.now()), kind: args.day };
        }
        apply(state, Date.now(), patch, s);
        save();
        writeProgress(true);
        return { content: textOf() };
      } catch (error) {
        return { content: `调状态失败：${error?.message ?? error}`, isError: true };
      }
    }
  });
}

function registerCommand(a) {
  try {
    a.registerCommand('/状态', async ({ args, senderId, chatKey } = {}) => {
      const s = settings();
      if (!s.enabled) return '状态灯已关闭。';
      if (!isOwner(senderId)) return '状态灯只给主人看。';
      ensureTick();
      const v = values(state, Date.now(), s);
      const cmd = String(args || '').trim();
      // 群里只给档位（O3 审计 2026-12-21）：数值版回复会留在群聊历史里，
      // 下一轮作为上下文再喂回模型，等于自己把「别报数值」的约束拆了。
      // 私聊/控制台仍给完整数值，对账能力一点不丢。
      const inGroup = String(chatKey || '').startsWith('group:');
      const show = () => (inGroup ? textOfShort() : textOf());
      if (!cmd) return show();
      if (cmd === '累') {
        apply(state, Date.now(), { energyDelta: -Math.min(10, s.maxAdjust), note: '/状态 累' }, s);
        save();
        writeProgress(true);
        return show();
      }
      if (cmd === '困') {
        apply(state, Date.now(), { sleepyBoostDelta: 20, note: '/状态 困' }, s);
        save();
        writeProgress(true);
        return show();
      }
      if (cmd === '难受') {
        apply(state, Date.now(), { discomfortDelta: 1, note: '/状态 难受' }, s);
        save();
        writeProgress(true);
        return show();
      }
      if (cmd === '好了') {
        apply(state, Date.now(), { reset: true, note: '/状态 好了' }, s);
        save();
        writeProgress(true);
        return `${show()}\n（手动残差已清零；今天若是周末/假期，日历基线还在，所以心情不会回到 0。）`;
      }
      if (cmd === '假') {
        apply(state, Date.now(), { moodDayOverride: { date: dayKey(Date.now()), kind: 'holiday' }, note: '/状态 假' }, s);
        save();
        writeProgress(true);
        return `${show()}\n（今天按休息日算，只在今天有效，明天自动恢复。）`;
      }
      if (cmd === '班') {
        apply(state, Date.now(), { moodDayOverride: { date: dayKey(Date.now()), kind: 'workday' }, note: '/状态 班' }, s);
        save();
        writeProgress(true);
        return `${show()}\n（今天按上班日算，只在今天有效，明天自动恢复。）`;
      }
      if (cmd === '假期表') {
        const rows = s.holidays.map((h) => `${h.name} ${h.from}~${h.to}`).join('\n');
        const mk = s.makeupWorkdays.join('、') || '无';
        return `内置假期：\n${rows}\n补班：${mk}\n今天：${dayOf(Date.now(), state, s).label}`;
      }
      return '用法：/状态、/状态 累、/状态 困、/状态 难受、/状态 好了、/状态 假、/状态 班、/状态 假期表';
    });
  } catch (error) {
    warn(`注册 /状态 指令失败：${error?.message ?? error}`);
  }
}

/**
 * 每轮组装 system prompt 时由宿主调用（plugin-loader.js 的 promptSections）。
 * 状态作为系统提示词的一段，而不是塞进最后一条 user 消息——后者会被模型当成"对方说的话"。
 * 文本只写档位标签：档位不变时内容完全一致，不破坏提示词缓存。
 *
 * 按人取用（效仿记忆那块的做法）：只有本轮真正开口的人才会进「跟你最熟的是谁」这一行，
 * 其它人的好感度不进提示词。熟人是谁只影响心情偏移的档位，不影响任何事实判断。
 */
export async function promptSections(context) {
  try {
    const s = settings();
    if (!s.enabled || !s.inject) return [];
    ensureTick();
    const now = Date.now();
    // 圈人：只取本轮触发批里的发送者。窗口里插话、但没触发这轮的人不算——
    // 那正是「无关的人不进提示词」的边界，和记忆块的口径一致。
    const speakers = speakersOf(context);
    let people = null;
    if (s.peopleMood !== false && speakers.length) {
      people = await readPeople(String(context?.chatKey || ''), speakers);
    }
    const pm = peopleMoodOf(people, s);
    // 存下来给同步的 /状态、state_get 和面板用：那几处没法再等一次异步能力调用，
    // 复用上一轮真正注入时的结果，屏幕上和提示词里才不会对不上。
    lastPeople = { bias: pm.bias, line: pm.line, top: pm.top, count: speakers.length };
    const v = values(state, now, { ...s, peopleBias: pm.bias });
    const content = stateSection(v, {
      dayLine: s.calendarLine ? dayLine(now, s) : '',
      peopleLine: s.peopleLine === false ? '' : pm.line
    });
    if (!content) return [];
    // 签名直接用注入正文本身：只有模型真看到的文本变了才重写日志，
    // 免得数值轻微抖动时刷出一堆「其实提示词没变」的记录。
    if (content !== lastSectionSig) {
      lastSectionSig = content;
      const c = dayOf(now, state, s);
      log(`[注入] 精力${v.energy}(回血上限${dailySeed(dayKey(now), s).energyPeak}) 心情${v.mood}(日历${v.moodBase}+当天${v.moodDayBias}+人${v.moodPeopleBias}) 困意${v.sleepy} 不适${v.discomfort} 今天${c.label} 本轮${speakers.length}人${pm.top && Number(pm.top.level) > 0 ? `·最熟Lv.${Number(pm.top.level)}` : ''}`);
    }
    return [{ id: 'dfy-state', title: '身体状态', priority: 60, content }];
  } catch (error) {
    warn(`注入状态失败（不影响本轮）：${error?.message ?? error}`);
    return [];
  }
}

// 0.2.0 起不再用 before-llm-messages 往 user 消息里追加；
// 保留空对象，避免清单或旧宿主找不到 hooks 时报错。
export const hooks = {};

export function setup(a) {
  api = a;
  load();
  try { registerTools(a); } catch (error) { warn(`注册状态工具失败：${error?.message ?? error}`); throw error; }
  registerCommand(a);
  log(`已加载（${BUILD_TAG}）：${settings().inject ? '注入开（系统提示词）' : '注入关'}，主人 ${owners().join(',') || '未设'}`);
  // 一加载就把进度文件建出来，面板上「某机器人状态灯」这一行才不会显示未接入
  writeProgress(true);
}

export function activate() {
  ensureTick();
}

export function available() {
  return settings().enabled !== false;
}

export function deactivate() {
  try { save(); } catch { /* ignore */ }
}

export function dispose() {
  try { save(); } catch { /* ignore */ }
}

export const internals = {
  BUILD_TAG,
  settings,
  owners,
  isOwner,
  isOwnerPrivateChat,
  load,
  save,
  ensureTick,
  textOf,
  promptSections,
  stateSection,
  dayLine,
  speakersOf,
  readPeople,
  peopleMoodOf,
  PEOPLE_MOOD_BY_LEVEL,
  lastPeople: () => lastPeople,
  BUILTIN_HOLIDAYS,
  BUILTIN_MAKEUP,
  state: () => state
};
