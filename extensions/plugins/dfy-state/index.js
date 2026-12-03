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
import { apply, sanitize, tick, values, labels, sentence, promptLine, isDefaultish, cloneDefaults } from './lib/state.js';

const BUILD_TAG = 'v0.1.0';
// 跨插件进度约定：每个插件写 data-v05/plugin-progress/<插件id>.json，「插件工作进度」面板扫这个目录聚合。
// 这个插件原本刻意不碰外部文件（状态走 api.storage），这里只为让面板看得见，写失败不影响主体。
const PROGRESS_DIR = path.join(DATA_DIR, 'plugin-progress');
const PROGRESS_FILE = path.join(PROGRESS_DIR, 'dfy-state.json');
const PROGRESS_NAME = '某机器人状态灯';
const PROGRESS_GAP_MS = 60 * 1000; // 一分钟最多刷一次，别把面板目录写成热点
let progressAt = 0;
let api = null;
let state = cloneDefaults();
const injectedMessages = new WeakSet();
const MARK = '（状态：';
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
        discomfort: v.discomfort,
        sleepy: v.sleepy,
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

function settings() {
  let raw = {};
  try {
    if (typeof api?.config === 'function') raw = api.config() || {};
    else if (api?.config?.all) raw = api.config.all() || {};
    else raw = {};
  } catch { raw = {}; }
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
    injectMaxChars: Number(raw.injectMaxChars ?? 40)
  };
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
  const v = values(ensureTick(), Date.now(), settings());
  return `精力 ${v.energy}/100｜心情 ${v.mood > 0 ? '+' : ''}${v.mood}｜不适 ${v.discomfort}/2｜困意 ${v.sleepy}/100\n${sentence(v)}`;
}

function appendToLastUser(messages, text) {
  if (!Array.isArray(messages) || !text) return;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (injectedMessages.has(m)) return;
    if (typeof m.content === 'string') {
      if (m.content.includes(MARK)) return;
      m.content += `\n\n${text}`;
      injectedMessages.add(m);
      return;
    }
    if (Array.isArray(m.content)) {
      if (m.content.some((part) => part?.type === 'text' && String(part.text || '').includes(MARK))) return;
      m.content.push({ type: 'text', text });
      injectedMessages.add(m);
      return;
    }
    m.content = text;
    injectedMessages.add(m);
    return;
  }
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
    description: '读取某机器人当前四项状态：精力、心情、不适、困意。只返回她自己的行为刻度，不含用户隐私，也不代表医学指标。',
    category: 'persona',
    icon: '🪫',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(a1, a2) {
      const { ctx } = splitArgs(a1, a2);
      try {
        if (!settings().enabled) return { content: '状态灯已关闭。' };
        return { content: textOf() };
      } catch (error) {
        return { content: `读状态失败：${error?.message ?? error}`, isError: true };
      }
    }
  });

  a.registerTool({
    id: 'state_set',
    name: '调某机器人状态',
    description: '主人专用，只在主人私聊里可用。设置某机器人的精力/心情/不适，或 reset=true 复位；单次调整有上限，不会影响权限和安全。',
    category: 'persona',
    icon: '🎛️',
    parameters: {
      type: 'object',
      properties: {
        energy: { type: 'number', description: '精力绝对值 0–100' },
        mood: { type: 'number', description: '心情绝对值 -3–3' },
        discomfort: { type: 'number', description: '不适 0–2' },
        reset: { type: 'boolean', description: 'true 时复位到精力 70、心情 0、不适 0' },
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
        if (!args || (!args.reset && args.energy === undefined && args.mood === undefined && args.discomfort === undefined)) {
          return { content: '没给要改的值。可用 energy / mood / discomfort / reset。', isError: true };
        }
        apply(state, Date.now(), {
          energy: args.energy,
          mood: args.mood,
          discomfort: args.discomfort,
          reset: args.reset === true,
          note: args.note
        }, s);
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
    a.registerCommand('/状态', async ({ args, senderId } = {}) => {
      const s = settings();
      if (!s.enabled) return '状态灯已关闭。';
      if (!isOwner(senderId)) return '状态灯只给主人看。';
      ensureTick();
      const v = values(state, Date.now(), s);
      const cmd = String(args || '').trim();
      if (!cmd) return textOf();
      if (cmd === '累') {
        apply(state, Date.now(), { energyDelta: -Math.min(10, s.maxAdjust), note: '/状态 累' }, s);
        save();
        writeProgress(true);
        return textOf();
      }
      if (cmd === '困') {
        apply(state, Date.now(), { sleepyBoostDelta: 20, note: '/状态 困' }, s);
        save();
        writeProgress(true);
        return textOf();
      }
      if (cmd === '难受') {
        apply(state, Date.now(), { discomfortDelta: 1, note: '/状态 难受' }, s);
        save();
        writeProgress(true);
        return textOf();
      }
      if (cmd === '好了') {
        apply(state, Date.now(), { reset: true, note: '/状态 好了' }, s);
        save();
        writeProgress(true);
        return textOf();
      }
      return '用法：/状态、/状态 累、/状态 困、/状态 难受、/状态 好了';
    });
  } catch (error) {
    warn(`注册 /状态 指令失败：${error?.message ?? error}`);
  }
}

export const hooks = {
  'before-llm-messages'(ctx = {}) {
    try {
      const s = settings();
      if (!s.enabled || !s.inject) return;
      if (!Array.isArray(ctx.messages)) return;
      ensureTick();
      const now = Date.now();
      const v = values(state, now, s);
      if (isDefaultish(state, v)) return;
      const line = promptLine(v, s.injectMaxChars);
      if (!line) return;
      appendToLastUser(ctx.messages, line);
      // 注入不落盘，只留一行日志，方便回头确认到底注没注、注了什么
      log(`[注入] ${line}`);
    } catch (error) {
      warn(`注入状态失败（不影响本轮）：${error?.message ?? error}`);
    }
  }
};

export function setup(a) {
  api = a;
  load();
  try { registerTools(a); } catch (error) { warn(`注册状态工具失败：${error?.message ?? error}`); throw error; }
  registerCommand(a);
  log(`已加载（${BUILD_TAG}）：${settings().inject ? '注入开' : '注入关'}，主人 ${owners().join(',') || '未设'}`);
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
  state: () => state
};
