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
  return clamp(base + lowEnergy * 0.35 + Number(state.sleepyBoost || 0), 0, 100);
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
    state.energy = clamp(Number(state.energy || 0) + (sleep ? s.sleepRecoverPerHour : -s.energyDecayPerHour) * (dt / 3600000), 0, 100);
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
  state.lastTickAt = now;
  state.updatedAt = now;
  return state;
}

export function values(state, now, settings = {}) {
  return {
    energy: Math.round(clamp(state.energy, 0, 100)),
    mood: round1(clamp(state.mood, -3, 3)),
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

/** 默认状态附近不注入，省 token。困意阈值与 labels 的 40 对齐：一「有点困」就提示。 */
export function isDefaultish(state, v) {
  return v.energy >= 60
    && Math.abs(v.mood) < 0.5
    && v.discomfort === 0
    && v.sleepy < 40;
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
  } else {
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
    history: Array.isArray(raw.history) ? raw.history.slice(-30) : []
  };
  state.energy = round1(state.energy);
  state.mood = round1(state.mood);
  return state;
}

export const internals = { clamp, round1, roundInt, inSleepWindow };
