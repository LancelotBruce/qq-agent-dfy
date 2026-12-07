// 插件工作进度：宿主唯一的写入口，面板唯一的读入口。
//
// 文件约定：<dataDir>/plugin-progress/<pluginId>.json
//   v2 = { v:2, id, name, updatedAt, running:[task], history:[record] }
//   task   = { key, chatKey, title, startedAt, stage, steps:[step], unit?, etaMs? }
//   step   = { label, state:'pending'|'running'|'done'|'fail'|'skip', ms?, note?, children? }
//   record = { chatKey, startedAt, elapsedMs, outcome, ok, steps:[step] }
//   v1 = 旧插件自写（只有 stage/engines/outcome）：读侧归一化，插件不再写。
//
// 设计要点：插件只报「走到哪一步」，不报百分比。谁在跑、跑到第几步、卡在哪个引擎，
// 全由面板按 steps 自己算，所以新增插件不需要改面板，也不需要为每个插件写一套 UI。

import fs from 'node:fs';
import path from 'node:path';

const STEP_MAX = 12;        // 单任务阶段上限，超出只保留尾部（面板同样只画 8 个）
const LABEL_MAX = 24;
const HISTORY_MAX = 40;
const TASK_MAX = 32;
const WRITE_DELAY_MS = 120;
const STATES = new Set(['pending', 'running', 'done', 'fail', 'skip']);

const clampLabel = (value, fallback = '进行中') => {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, LABEL_MAX);
  return text || fallback;
};
const stateOf = (value) => (STATES.has(value) ? value : 'pending');
const numberOrNull = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null);

function makeStep(label, state = 'pending', extra = {}) {
  const step = { label: clampLabel(label), state: stateOf(state) };
  const ms = numberOrNull(extra.ms);
  if (ms !== null) step.ms = Math.round(ms);
  const note = String(extra.note ?? '').slice(0, 48);
  if (note) step.note = note;
  return step;
}

function cloneSteps(steps) {
  return (steps ?? []).map((step) => {
    const copy = makeStep(step.label, step.state, { ms: step.ms, note: step.note });
    if (Array.isArray(step.children) && step.children.length) copy.children = step.children.slice(0, 6).map((child) => makeStep(child.label, child.state, { ms: child.ms, note: child.note }));
    return copy;
  });
}

/** 每个插件一份状态；任务按 key 隔离，历史进环形数组。 */
export function createProgressStore({ dataDir, log = null, now = Date.now } = {}) {
  const dir = path.join(dataDir, 'plugin-progress');
  const plugins = new Map();

  function ensure(id, name) {
    let plugin = plugins.get(id);
    if (!plugin) {
      plugin = { id, name: name || id, tasks: new Map(), history: [], timer: null };
      plugins.set(id, plugin);
    }
    if (name && plugin.name !== name) plugin.name = name;
    return plugin;
  }

  function flush(plugin) {
    if (plugin.timer) { clearTimeout(plugin.timer); plugin.timer = null; }
    const running = [...plugin.tasks.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, TASK_MAX);
    const body = {
      v: 2,
      id: plugin.id,
      name: plugin.name,
      updatedAt: now(),
      running,
      history: plugin.history.slice(-HISTORY_MAX).reverse(),
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, `${plugin.id}.json`);
      const temp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(body), 'utf8');
      fs.renameSync(temp, target);
    } catch (error) {
      log?.warn?.(`[progress] 写入 ${plugin.id} 失败：${error?.message ?? error}`);
    }
  }

  function schedule(plugin) {
    if (plugin.timer) return;
    plugin.timer = setTimeout(() => {
      plugin.timer = null;
      flush(plugin);
    }, WRITE_DELAY_MS);
    plugin.timer.unref?.();
  }

  /** 一个任务的句柄：只报节点，不报百分比。 */
  function handleOf(plugin, task) {
    let closed = false;
    // 永远挂在「正在跑」的那一步上：note/child 不能因为数组末尾还有 pending 步就落到未来去。
    const anchor = () => task.steps.find((item) => item.state === 'running') ?? task.steps[task.steps.length - 1];
    const current = () => task.steps[Math.max(0, task.steps.length - 1)];
    return {
      get key() { return task.key; },
      step(label, extra = {}) {
        if (closed) return;
        const text = clampLabel(label);
        let index = task.steps.findIndex((item) => item.label === text);
        if (index < 0) {
          for (const item of task.steps) if (item.state === 'running') item.state = 'done';
          if (task.steps.length >= STEP_MAX) task.steps.shift();
          task.steps.push(makeStep(text, 'running', { note: extra.note }));
          index = task.steps.length - 1;
        } else {
          for (let i = 0; i < index; i += 1) if (task.steps[i].state !== 'done') task.steps[i].state = 'done';
          const target = task.steps[index];
          target.state = 'running';
          if (extra.note !== undefined) target.note = String(extra.note).slice(0, 48);
          if (extra.ms !== undefined) { const ms = numberOrNull(extra.ms); if (ms !== null) target.ms = Math.round(ms); }
        }
        task.stage = task.steps[index].label;
        task.updatedAt = now();
        schedule(plugin);
      },
      note(text) {
        if (closed) return;
        const host = anchor();
        if (host) host.note = String(text ?? '').slice(0, 48);
        schedule(plugin);
      },
      /** 并行分支（Lens / SauceNAO / TraceMoe 这种），挂在当前阶段下面。 */
      child(name, state = 'running', extra = {}) {
        if (closed || !task.steps.length) return;
        const host = anchor();
        const label = clampLabel(name, '分支');
        const list = host.children ?? (host.children = []);
        const found = list.find((item) => item.label === label);
        const next = makeStep(label, state, extra);
        if (found) Object.assign(found, next);
        else if (list.length < 6) list.push(next);
        schedule(plugin);
      },
      /** 有真实计数的插件（字节、条数）才给这一段；不写就是纯阶段推进。 */
      unit(value, max, extra = {}) {
        if (closed) return;
        const total = numberOrNull(max);
        const done = numberOrNull(value);
        if (done === null || total === null || total <= 0) return;
        task.unit = { label: String(extra.label ?? '').slice(0, 16), value: done, max: total, suffix: String(extra.suffix ?? '').slice(0, 8) };
        schedule(plugin);
      },
      end(outcome = '', { ok = true } = {}) {
        if (closed) return;
        closed = true;
        // 成功：没走到的步都算走过（插件常常不报最后一步）；
        // 失败：把「正在跑的那一步」判红，后面的步判跳过——面板上要能一眼看出死在哪。
        const mark = task.steps.findIndex((item) => item.state === 'running');
        const at = mark < 0 ? task.steps.length - 1 : mark;
        task.steps.forEach((item, index) => {
          if (ok) { if (item.state === 'pending' || item.state === 'running') item.state = 'done'; return; }
          if (index < at) { if (item.state !== 'done') item.state = 'done'; }
          else if (index === at) item.state = 'fail';
          else item.state = 'skip';
        });
        const finishedAt = now();
        const record = {
          chatKey: task.chatKey,
          startedAt: task.startedAt,
          elapsedMs: Math.max(0, finishedAt - task.startedAt),
          outcome: String(outcome ?? '').slice(0, 160),
          ok: ok !== false,
          steps: cloneSteps(task.steps),
        };
        if (task.title) record.title = task.title;
        plugin.tasks.delete(task.key);
        plugin.history.push(record);
        if (plugin.history.length > HISTORY_MAX) plugin.history.splice(0, plugin.history.length - HISTORY_MAX);
        schedule(plugin);
      },
      fail(outcome = '') { this.end(outcome, { ok: false }); },
      get closed() { return closed; },
    };
  }

  function start(plugin, init = {}) {
    const key = String(init.key ?? init.chatKey ?? `t-${now()}`).slice(0, 64);
    const declared = Array.isArray(init.steps) ? init.steps.slice(0, STEP_MAX) : [];
    const task = {
      key,
      chatKey: String(init.chatKey ?? ''),
      title: String(init.title ?? '').slice(0, 64),
      startedAt: now(),
      stage: '',
      steps: declared.map((item, index) => makeStep(typeof item === 'string' ? item : item?.label, index === 0 ? 'running' : 'pending')),
    };
    if (!task.steps.length) task.steps.push(makeStep(init.stage ?? '进行中', 'running'));
    task.stage = task.steps[0].label;
    const eta = numberOrNull(init.etaMs);
    if (eta) task.etaMs = Math.round(eta);
    plugin.tasks.set(key, task);
    if (plugin.tasks.size > TASK_MAX) {
      const stale = [...plugin.tasks.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
      if (stale) plugin.tasks.delete(stale.key);
    }
    schedule(plugin);
    return handleOf(plugin, task);
  }

  return {
    /** 插件拿到的入口：ctx.progress.start({...}) */
    for(id, { name } = {}) {
      const pluginId = String(id ?? '').slice(0, 64) || 'unknown';
      return {
        start: (init) => start(ensure(pluginId, name), init),
        forget(key) {
          const plugin = ensure(pluginId, name);
          if (plugin.tasks.delete(String(key))) schedule(plugin);
        },
      };
    },
    flushAll() { for (const plugin of plugins.values()) flush(plugin); },
    dispose() { for (const plugin of plugins.values()) { if (plugin.timer) clearTimeout(plugin.timer); plugin.timer = null; } },
  };
}

/** v1 的 stage/engines 折成一条 steps，面板只认 steps，不认版本。 */
function normalizeLegacyTask(item, pluginName) {
  const stage = clampLabel(item?.stage ?? '进行中');
  const children = Object.entries(item?.engines ?? {}).slice(0, 6).map(([label, info]) => makeStep(label, info?.state === 'fail' ? 'fail' : 'done', { ms: info?.ms, note: info?.count ? `${info.count} 条` : '' }));
  const step = makeStep(stage, 'running');
  if (children.length) step.children = children;
  return step;
}

function normalizeTask(raw, { plugin, pluginName, now: at }) {
  const startedAt = Number(raw?.startedAt) || at;
  const steps = Array.isArray(raw?.steps) && raw.steps.length
    ? cloneSteps(raw.steps)
    : [normalizeLegacyTask(raw, pluginName)];
  if (steps.length && !steps.some((item) => item.state === 'running')) {
    const last = steps[steps.length - 1];
    if (last.state === 'pending') last.state = 'running';
  }
  const task = {
    plugin,
    pluginName,
    key: String(raw?.key ?? ''),
    chatKey: String(raw?.chatKey ?? ''),
    title: String(raw?.title ?? ''),
    startedAt,
    elapsedMs: Math.max(0, at - startedAt),
    stage: String(raw?.stage ?? steps[steps.length - 1]?.label ?? '进行中'),
    steps,
  };
  const unit = raw?.unit;
  if (unit && numberOrNull(unit.max)) task.unit = { label: String(unit.label ?? ''), value: numberOrNull(unit.value) ?? 0, max: Number(unit.max), suffix: String(unit.suffix ?? '') };
  const eta = numberOrNull(raw?.etaMs);
  if (eta) task.etaMs = Math.round(eta);
  return task;
}

function normalizeRecord(raw) {
  const startedAt = Number(raw?.startedAt) || 0;
  const record = {
    chatKey: String(raw?.chatKey ?? ''),
    startedAt,
    elapsedMs: Math.max(0, Number(raw?.elapsedMs) || 0),
    outcome: String(raw?.outcome ?? '').slice(0, 200),
    ok: raw?.ok !== false,
    steps: Array.isArray(raw?.steps) ? cloneSteps(raw.steps) : [],
  };
  if (raw?.title) record.title = String(raw.title).slice(0, 64);
  return record;
}

/** 读侧：所有插件合成一个视图。读不到/写坏了都只跳过，不让面板整体失败。 */
export function readProgressSnapshot(dataDir, { now: at = Date.now(), limit = 24 } = {}) {
  const dir = path.join(dataDir, 'plugin-progress');
  const running = [];
  const history = [];
  const sources = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return { now: at, running, history, sources }; }
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    let body;
    try { body = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!body || typeof body !== 'object' || !body.id) continue;
    const plugin = String(body.id);
    const pluginName = String(body.name || plugin);
    const list = Array.isArray(body.running) ? body.running : [];
    for (const item of list) running.push(normalizeTask(item, { plugin, pluginName, now: at }));
    for (const item of Array.isArray(body.history) ? body.history : []) {
      history.push({ plugin, pluginName, ...normalizeRecord(item) });
    }
    // state 是「没有任务、只有一个持续状态」的插件用的（例如某机器人状态灯），面板原样展示。
    sources.push({ id: plugin, name: pluginName, last: Number(body.updatedAt) || 0, busy: list.length, count: Array.isArray(body.history) ? body.history.length : 0, state: body.state ?? null });
  }
  running.sort((a, b) => b.startedAt - a.startedAt);
  history.sort((a, b) => b.startedAt - a.startedAt);
  return { now: at, running, history: history.slice(0, limit), sources };
}
