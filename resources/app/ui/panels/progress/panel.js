/* 进度条 · 宿主面板
 *
 * 数据只有一处来源：GET /api/progress（kernel/progress.js 归一化 plugin-progress/*.json）。
 * 插件只报「走到哪一步」，这里只做三件事：
 *   1. 左栏列出每个在报进度的插件此刻在第几步；
 *   2. 右栏把每个在跑的任务画成一条阶段轨，卡住的阶段一眼可见；
 *   3. 最近任务可展开成同一条轨，失败停在哪一步直接看到。
 * 百分比一律由 已完成阶段 / 总阶段 算出来，不拿预估时长猜。
 */
import { request, onShellEvent, onLeave, contentReady } from '/panels/panel-client.js';
import { $ } from '../ui.js';

const meta = $('#meta'), badge = $('#badge'), reload = $('#reload');
const sourcesEl = $('#sources'), runningEl = $('#running'), historyEl = $('#history');
const srcCount = $('#src-count'), histCount = $('#hist-count');

const st = { snap: null, timer: null, disposed: false, busy: false, open: null, expand: false };
const THUMB = 8; // 历史默认只露 8 条，剩下的点「展开全部」再看：空闲时不该被一张长表占满屏

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (v) => String(v).padStart(2, '0');
const clock = (ms) => { const d = new Date(Number(ms) || 0); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const clockSec = (ms) => { const d = new Date(Number(ms) || 0); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
// 跨天的记录只给时分秒会看串行，非今天补一个 MM-DD。
const stamp = (ms) => {
  const d = new Date(Number(ms) || 0), now = new Date();
  const day = d.toDateString() === now.toDateString() ? '' : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} `;
  return day + clockSec(ms);
};

function dur(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${value}ms`;
  if (value < 60000) return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)}s`;
  const m = Math.floor(value / 60000), s = Math.round((value % 60000) / 1000);
  return `${m}m${pad(s)}s`;
}
const stepMs = (ms) => (Number.isFinite(Number(ms)) && Number(ms) >= 0 ? dur(Number(ms)) : '');

function chatLabel(key) {
  const m = /^(group|private):(\d+)$/.exec(String(key || ''));
  if (!m) return key ? String(key) : '—';
  return (m[1] === 'group' ? '群 ' : '私聊 ') + m[2];
}

const doneCount = (steps) => (steps || []).filter((s) => s.state === 'done').length;
const activeStep = (steps) => {
  const list = steps || [];
  return list.find((s) => s.state === 'running') || list[list.length - 1] || null;
};
// 「第几步」按当前阶段的位置算，不按已完成数算：中途失败时已完成数会骗人。
const stepPosition = (steps) => {
  const list = steps || [];
  if (!list.length) return 0;
  const index = list.findIndex((s) => s.state === 'running');
  return (index < 0 ? list.length - 1 : index) + 1;
};

function bar(steps, { tone = '' } = {}) {
  const total = (steps || []).length;
  const pct = total ? Math.round((doneCount(steps) / total) * 100) : 0;
  return `<span class="mini"><i class="${tone}" style="width:${pct}%"></i></span>`;
}

/* ── 左栏 ── */
function renderSources(snap) {
  const list = [...(snap.sources || [])];
  const lastBy = new Map();
  for (const record of snap.history || []) if (!lastBy.has(record.plugin)) lastBy.set(record.plugin, record);
  const busyBy = new Map();
  for (const task of snap.running || []) {
    const found = busyBy.get(task.plugin);
    if (!found || task.startedAt < found.startedAt) busyBy.set(task.plugin, task);
  }
  list.sort((a, b) => (busyBy.has(b.id) ? 1 : 0) - (busyBy.has(a.id) ? 1 : 0)
    || ((lastBy.get(b.id) ? 1 : 0) - (lastBy.get(a.id) ? 1 : 0))
    || (b.last - a.last));
  srcCount.textContent = list.length ? `· ${list.length}` : '';
  if (!list.length) {
    sourcesEl.innerHTML = '<div class="empty">还没有插件上报进度。插件调用 ctx.progress.start() 后会自动出现在这里。</div>';
    return;
  }
  sourcesEl.innerHTML = list.map((source) => {
    const task = busyBy.get(source.id);
    const last = lastBy.get(source.id);
    if (task) {
      const current = activeStep(task.steps);
      const total = (task.steps || []).length;
      const line = `${esc(current?.label || task.stage || '进行中')}${current?.note ? ` · <b>${esc(current.note)}</b>` : ''}`;
      return `<div class="src busy">
        <div class="src-top"><span class="dot on"></span><span class="src-name">${esc(source.name)}</span><span class="src-state">${dur(task.elapsedMs)}</span></div>
        <div class="src-line">${line}</div>
        <div class="src-foot">${bar(task.steps)}<span class="src-steps">${doneCount(task.steps)} / ${total} 步</span></div>
      </div>`;
    }
    const bad = last && last.ok === false;
    const light = source.state?.stage;
    if (light) {
      // 只有「持续状态」没有任务的插件（状态灯类）：一行说明 + 更新时间，不假装它有步骤。
      return `<div class="src">
        <div class="src-top"><span class="dot on"></span><span class="src-name">${esc(source.name)}</span><span class="src-state">${clock(source.state.at || source.last)}</span></div>
        <div class="src-line">${esc(light)}${source.state.inject === false ? ' · 注入关' : source.state.inject ? ' · 注入开' : ''}</div>
      </div>`;
    }
    return `<div class="src ${bad ? 'fail' : ''}">
      <div class="src-top"><span class="dot ${bad ? 'err' : ''}"></span><span class="src-name">${esc(source.name)}</span><span class="src-state">${source.last ? clock(source.last) : '—'}</span></div>
      <div class="src-line">${last ? `上次 · <b${bad ? ' class="bad"' : ''}>${esc(last.outcome || '完成')}</b> · ${dur(last.elapsedMs)}` : '还没有记录'}</div>
    </div>`;
  }).join('');
}

/* ── 阶段轨 ── */
function visibleSteps(steps) {
  const list = steps || [];
  if (list.length <= 8) return list;
  return [{ label: '…', state: 'gap' }, ...list.slice(-7)];
}

function trackHtml(steps) {
  const list = visibleSteps(steps);
  return `<ol class="track">${list.map((step) => {
    // 数据里叫 running，样式里叫 active：这一层映射别省，两边命名各自清晰。
    const state = step.state === 'running' ? 'active' : step.state === 'gap' ? 'gap' : step.state;
    const note = step.note || stepMs(step.ms) || '—';
    return `<li class="step ${esc(state)}">
      <div class="node"><span class="line"></span><span class="ring"></span></div>
      <div class="lbl">${esc(step.label)}</div>
      <div class="meta">${esc(note)}</div>
    </li>`;
  }).join('')}</ol>`;
}

function detailHtml(task) {
  const current = activeStep(task.steps);
  const kids = (current?.children || []).map((child) => {
    const cls = child.state === 'fail' ? 'fail' : child.state === 'done' ? 'done' : child.state === 'running' ? 'run' : 'wait';
    const text = `${child.label}${child.note ? ` ${child.note}` : child.state === 'done' && child.ms ? ` ${stepMs(child.ms)}` : child.state === 'running' ? ' …' : ''}`;
    return `<span class="eng ${cls}">${esc(text)}</span>`;
  }).join('');
  const unit = task.unit
    ? `<span class="k">${esc(task.unit.label || '进度')}</span>
       <span class="bytes"><i style="width:${Math.min(100, Math.round((task.unit.value / task.unit.max) * 100))}%"></i></span>
       <span class="bytes-txt">${task.unit.value} / ${task.unit.max} ${esc(task.unit.suffix || '')}</span>`
    : '';
  const over = task.etaMs && task.elapsedMs > task.etaMs
    ? `<span class="over">超出预估 ${dur(task.elapsedMs - task.etaMs)}</span>` : '';
  if (!kids && !unit && !over) return '';
  return `<div class="detail">${kids ? `<span class="k">并行</span>${kids}` : ''}${unit}${over}</div>`;
}

function renderRunning(snap) {
  const list = snap.running || [];
  badge.textContent = list.length ? `${list.length} 个任务在跑` : '全部空闲';
  badge.className = `badge${list.length ? ' hot' : ''}`;
  if (!list.length) {
    // 空闲时不要留一大块空白：压成一条横线，把话说清楚（上一次干了什么、用了多久）。
    const last = (snap.history || [])[0];
    const tail = last ? ` · 最近一次 ${esc(last.pluginName)} ${dur(last.elapsedMs)} · ${esc(String(last.outcome || '完成').slice(0, 36))}` : '';
    runningEl.innerHTML = `<div class="rest">当前没有任务在跑${tail}</div>`;
    return;
  }
  runningEl.innerHTML = list.map((task) => {
    const total = (task.steps || []).length;
    const current = activeStep(task.steps);
    const where = [chatLabel(task.chatKey), task.title].filter(Boolean).join(' · ');
    return `<section class="task run">
      <div class="task-top">
        <span class="task-title">${esc(task.pluginName)}</span>
        <span class="task-where">${esc(where)}</span>
        <span class="task-clock">${dur(task.elapsedMs)}</span>
      </div>
      <div class="task-note">第 ${stepPosition(task.steps)} / ${total} 步 · 当前 ${esc(current?.label || task.stage || '进行中')}</div>
      ${trackHtml(task.steps)}
      ${detailHtml(task)}
    </section>`;
  }).join('');
}

/* ── 最近任务 ── */
const outcomeClass = (record) => {
  if (record.ok === false) return 'bad';
  const text = String(record.outcome || '');
  if (/降到|降级/.test(text)) return 'warn';
  if (!text) return 'miss';
  if (/没|失败|无|未处理|跳过|忽略/.test(text)) return 'miss';
  return 'ok';
};

function renderHistory(snap) {
  const all = snap.history || [];
  const list = st.expand ? all : all.slice(0, THUMB);
  histCount.textContent = all.length ? `· 最近 ${all.length}` : '';
  if (!all.length) { historyEl.innerHTML = '<div class="empty">还没有任务记录。</div>'; return; }
  const head = `<div class="row head"><span></span><span>时间</span><span>插件</span><span>会话</span><span class="dur">耗时</span><span>结果</span></div>`;
  const rows = list.map((record, index) => {
    const selected = st.open === index;
    const line = `<div class="row item${selected ? ' sel' : ''}" data-index="${index}" role="button" tabindex="0">
      <span class="dot ${record.ok === false ? 'err' : 'on'}"></span>
      <span class="t">${stamp(record.startedAt)}</span>
      <span class="who"><b>${esc(record.pluginName)}</b>${record.title ? ` · ${esc(record.title)}` : ''}</span>
      <span class="where">${esc(chatLabel(record.chatKey))}</span>
      <span class="dur">${dur(record.elapsedMs)}</span>
      <span class="out ${outcomeClass(record)}">${esc(record.outcome || '—')}</span>
    </div>`;
    if (!selected || !(record.steps || []).length) return line;
    return `${line}<div class="peek">${trackHtml(record.steps)}</div>`;
  }).join('');
  const more = all.length > THUMB
    ? `<button type="button" class="more" data-more="1">${st.expand ? '收起到 8 条' : `展开全部 ${all.length} 条`}</button>`
    : '';
  historyEl.innerHTML = head + rows + more;
}

function render(snap) {
  st.snap = snap;
  renderSources(snap);
  renderRunning(snap);
  renderHistory(snap);
  const running = (snap.running || []).length;
  meta.textContent = running
    ? `${running} 个任务在跑 · 共 ${(snap.sources || []).length} 个插件上报`
    : `全部空闲 · ${(snap.sources || []).length} 个插件在报进度`;
}

async function tick() {
  if (st.disposed || st.busy) return;
  st.busy = true;
  reload.setAttribute('aria-busy', 'true');
  try {
    const snapshot = await request('GET', '/api/progress');
    if (!st.disposed && snapshot && typeof snapshot === 'object') {
      render(snapshot);
      void contentReady();
    }
  } catch (error) {
    if (!st.disposed) meta.textContent = `读取进度失败：${error?.message || '未知错误'}`;
  } finally {
    st.busy = false;
    reload.removeAttribute('aria-busy');
    schedule();
  }
}

function schedule() {
  if (st.timer) clearTimeout(st.timer);
  if (st.disposed) return;
  const running = (st.snap?.running || []).length;
  st.timer = setTimeout(tick, running ? 1200 : 5000);
}

historyEl.addEventListener('click', (event) => {
  if (event.target.closest('[data-more]')) {
    st.expand = !st.expand;
    st.open = null;
    if (st.snap) renderHistory(st.snap);
    return;
  }
  const row = event.target.closest('.row.item');
  if (!row) return;
  const index = Number(row.dataset.index);
  st.open = st.open === index ? null : index;
  if (st.snap) renderHistory(st.snap);
});

historyEl.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('.row.item');
  if (!row) return;
  event.preventDefault();
  row.click();
});

reload.addEventListener('click', () => { if (!st.busy) void tick(); });

const offEvents = onShellEvent((name) => { if (name === 'hello' || name === 'resync') void tick(); });

function dispose() {
  if (st.disposed) return;
  st.disposed = true;
  if (st.timer) clearTimeout(st.timer);
  offEvents();
}

onLeave(dispose);
window.addEventListener('pagehide', dispose);
void tick();
