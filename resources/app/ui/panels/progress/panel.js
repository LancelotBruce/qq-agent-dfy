/* 进度条 · 宿主面板
 *
 * 数据来源两处，互不影响：
 *   GET /api/progress —— kernel/progress.js 归一化 plugin-progress/*.json，只看进度。
 *   GET /api/viper/state + POST /api/viper/control —— 毒蛇模式的开关，走插件自己注册的 console 工具。
 * 插件只在第一个里报「走到哪一步」；第二个是操作区，不参与进度计算。
 *
 * 这里只做四件事：
 *   1. 左栏列出每个在报进度的插件此刻在第几步；
 *   2. 右栏把每个在跑的任务画成一条阶段轨，卡住的阶段一眼可见；
 *   3. 最近任务可展开成同一条轨，失败停在哪一步直接看到；
 *   4. 毒蛇模式的状态与开关、插件的装上/移出，就地操作，不跳页。
 * 百分比一律由 已完成阶段 / 总阶段 算出来，不拿预估时长猜。
 */
import { request, onShellEvent, onLeave, contentReady } from '/panels/panel-client.js';
import { $ } from '../ui.js';

const meta = $('#meta'), badge = $('#badge'), reload = $('#reload');
const sourcesEl = $('#sources'), runningEl = $('#running'), historyEl = $('#history');
const srcCount = $('#src-count'), histCount = $('#hist-count');
const viperEl = $('#viper'), viperNote = $('#viper-note');
const viperGroup = $('#viper-group'), viperMin = $('#viper-min'), viperOpen = $('#viper-open');
const plugList = $('#plug-list'), plugMsg = $('#plug-msg'), plugPath = $('#plug-path'), plugBtn = $('#plug-install'), plugCount = $('#plug-count');

const st = {
  snap: null, timer: null, disposed: false, busy: false, open: null, expand: false,
  viper: null, viperErr: '', plugs: null, plugsErr: '', arm: null, armTimer: null, plugBusy: false,
  // 调试注入词：文本只在首次拿到 / 手动重抽 / 换会话时更新，面板轮询不覆盖，不然读一半自己变。
  prev: null, prevKind: 'open', prevWant: false,
};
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
// 剩余时长只到分钟级：面板每几秒刷新一次，秒数抖起来反而像坏表。
const left = (ms) => {
  const value = Math.max(0, Number(ms) || 0), m = Math.ceil(value / 60000);
  if (m >= 60) return `${Math.floor(m / 60)}h${pad(m % 60)}m`;
  return `${m}m`;
};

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

/* ── 毒蛇模式 ── */
/* ── 毒蛇模式 · 调试注入词 ── */
// 四条词都来自插件 viper_status 工具的 preview 字段（buildPreview，抽一次样不落盘）。
const PREV_KINDS = [
  ['open', '常规注入'],
  ['calm', '收火降级'],
  ['deny', '非主人拒绝'],
  ['close', '关闭确认'],
];

function previewHtml() {
  const p = st.prev;
  if (!p) return '<div class="prev"><div class="prev-empty">还没拿到注入词：插件没运行，或状态工具没注册。</div></div>';
  const kind = PREV_KINDS.some(([k]) => k === st.prevKind) ? st.prevKind : 'open';
  const text = String(p[kind] ?? '');
  const tabs = PREV_KINDS.map(([k, label]) => `<button type="button" class="prev-tab${k === kind ? ' on' : ''}" data-prev-kind="${k}" role="tab" aria-selected="${k === kind}">${label}</button>`).join('');
  const facts = [
    `会话 ${p.live ? chatLabel(p.chatKey) : '无（占位）'}`,
    `档位 ${p.sharpness}`,
    `抽 ${p.samples} 句`,
    p.mutedCount ? `已收火 ${p.mutedCount} 人` : '',
    p.spareOwners ? '对主人不开火' : '',
  ].filter(Boolean).join(' · ');
  return `<div class="prev">
    <div class="prev-head">
      <span class="prev-title">调试注入词</span>
      <div class="prev-tabs">${tabs}</div>
      <button type="button" class="ghost sm" data-prev-refresh="1" title="重新抽一次句式">重抽</button>
      <button type="button" class="ghost sm" data-prev-copy="1">复制</button>
    </div>
    <div class="prev-facts">${esc(facts)} · ${text.length} 字</div>
    <pre class="prev-text" tabindex="0">${esc(text)}</pre>
    <div class="prev-note">只做抽样预览：不写 recent、不影响真实去重。实际注入挂在本轮最后一条 user 消息末尾。</div>
  </div>`;
}

async function copyPreview() {
  const p = st.prev;
  if (!p) return;
  const text = String(p[st.prevKind] ?? '');
  try {
    await navigator.clipboard.writeText(text);
    viperNote.textContent = '· 注入词已复制';
  } catch {
    viperNote.textContent = '· 复制失败，手动选一下';
  }
}

function renderViper(viper) {
  st.viper = viper;
  if (!viper) {
    viperNote.textContent = '· 没在运行';
    viperEl.innerHTML = `<div class="rest">毒蛇模式插件没在运行（插件页启用后，这里就有开关）。</div>`;
    return;
  }
  // 只在需要时吸收新文本：手动重抽、首次、或换了一场会话；否则轮询不动这段，读到一半不会自己变。
  const fresh = viper.preview && typeof viper.preview === 'object' ? viper.preview : null;
  if (fresh && (st.prevWant || !st.prev || st.prev.chatKey !== fresh.chatKey)) {
    st.prev = fresh;
    st.prevWant = false;
  }
  const chats = Array.isArray(viper.chats) ? viper.chats : [];
  const on = chats.length > 0;
  const today = viper.today || {};
  viperNote.textContent = on ? `· ${chats.length} 场开着` : '· 没开';
  const facts = [
    `档位 ${viper.sharpness}`,
    viper.guard ? '红线开' : '红线关',
    viper.ownerOnly ? '仅主人能开' : '谁都能开',
    `今日注入 ${Number(today.inject) || 0} 次`,
    `拦下 ${Number(today.blocked) || 0} 次`,
  ].join(' · ');
  const chips = chats.map((item) => {
    const key = String(item.chatKey || '');
    const soon = item.leftMs && item.leftMs < 5 * 60000;
    return `<span class="chip${soon ? ' soon' : ''}">
      <b>${esc(chatLabel(key))}</b>
      <i>${item.leftMs ? `剩 ${left(item.leftMs)}` : '不自动关'}</i>
      <button type="button" class="chip-x" data-viper-close="${esc(key)}" title="关掉这一场" aria-label="${esc(chatLabel(key))} 关闭毒蛇模式">×</button>
    </span>`;
  }).join('');
  viperEl.innerHTML = `
    <div class="viper-top">
      <span class="led${on ? ' on' : ''}"></span>
      <b>${on ? `开着 ${chats.length} 场` : '当前没开'}</b>
      <span class="viper-facts">${esc(facts)}</span>
      ${on ? '<button type="button" class="ghost sm" data-viper-all="1">全部关闭</button>' : ''}
    </div>
    ${on
      ? `<div class="chips">${chips}</div>`
      : '<div class="viper-hint">群里 @它 说「开启毒蛇模式」也能开；这里只能关，或按上面的群号手动开一场。</div>'}
    ${previewHtml()}`;
}

async function loadViper() {
  if (st.disposed) return;
  try {
    const viper = await request('GET', '/api/viper/state');
    st.viperErr = '';
    if (!st.disposed && viper && typeof viper === 'object') renderViper(viper);
  } catch (error) {
    const message = String(error?.message || error || '');
    if (st.disposed) return;
    // 插件没启用时这条路由是 409：状态卡说清楚，别每 1 秒报一次错。
    if (st.viperErr !== message) { st.viperErr = message; renderViper(null); }
  }
}

async function viperControl(body) {
  try {
    const out = await request('POST', '/api/viper/control', body);
    if (out?.state && typeof out.state === 'object') renderViper(out.state);
    else await loadViper();
    // 工具跑成功了但业务没成（比如这一场已经到期）：状态照常刷新，话要说出来。
    if (out?.ok === false) viperNote.textContent = `· ${out.error || '没生效'}`;
    void contentReady();
  } catch (error) {
    viperNote.textContent = `· ${error?.message || '操作没生效'}`;
  }
}

viperEl.addEventListener('click', (event) => {
  const target = event.target.closest('[data-viper-close]');
  if (target) { void viperControl({ action: 'close', chatKey: target.dataset.viperClose }); return; }
  if (event.target.closest('[data-viper-all]')) { void viperControl({ action: 'closeAll' }); return; }
  const tab = event.target.closest('[data-prev-kind]');
  if (tab) {
    st.prevKind = String(tab.dataset.prevKind || 'open');
    if (st.viper) renderViper(st.viper);
    return;
  }
  if (event.target.closest('[data-prev-refresh]')) { st.prevWant = true; void loadViper(); return; }
  if (event.target.closest('[data-prev-copy]')) void copyPreview();
});

viperOpen.addEventListener('click', () => {
  const digits = String(viperGroup.value || '').replace(/\D/g, '');
  if (!/^[1-9]\d{4,14}$/.test(digits)) { viperNote.textContent = '· 群号填错了'; return; }
  const minutes = Number(viperMin.value) || 0;
  viperGroup.value = '';
  void viperControl({ action: 'open', chatKey: `group:${digits}`, minutes });
});

viperGroup.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); viperOpen.click(); }
});

/* ── 插件增减 ── */
const plugState = (item) => (item.active ? '运行中' : item.enabled ? '已装未运行' : '已停用');

function renderPlugs() {
  const list = st.plugs;
  if (!list) {
    plugList.innerHTML = `<div class="empty">${esc(st.plugsErr || '正在读取…')}</div>`;
    plugCount.textContent = '';
    return;
  }
  plugCount.textContent = list.length ? `· ${list.length}` : '';
  if (!list.length) {
    plugList.innerHTML = '<div class="empty">用户域里还没有插件，上面填个目录就能装。</div>';
    return;
  }
  plugList.innerHTML = list.map((item) => {
    const armed = st.arm === item.id;
    return `<div class="plug">
      <span class="dot ${item.active ? 'on' : ''}"></span>
      <span class="plug-name">${esc(item.name || item.id)}</span>
      <span class="plug-id">${esc(item.id)}${item.version ? ` · v${esc(item.version)}` : ''}</span>
      <span class="plug-state${item.active ? ' on' : ''}">${esc(plugState(item))}</span>
      <button type="button" class="${armed ? 'danger' : 'ghost'} sm" data-plug-remove="${esc(item.id)}">${armed ? '确认移出' : '移出'}</button>
    </div>`;
  }).join('');
}

async function loadPlugs() {
  try {
    const data = await request('GET', '/api/skills');
    if (st.disposed) return;
    st.plugsErr = '';
    // 只列用户域：bundled 是安装包自带的，升级会重铺，不给在这里动。
    st.plugs = (Array.isArray(data?.skills) ? data.skills : [])
      .filter((item) => item && ['plugins', 'skills'].includes(item.root))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  } catch (error) {
    if (st.disposed) return;
    st.plugsErr = `读不到插件列表：${error?.message || error}`;
    st.plugs = null;
  }
  renderPlugs();
}

function armRemove(id) {
  if (st.arm === id) {
    st.arm = null;
    if (st.armTimer) clearTimeout(st.armTimer);
    void removePlug(id);
    return;
  }
  st.arm = id;
  if (st.armTimer) clearTimeout(st.armTimer);
  renderPlugs();
  st.armTimer = setTimeout(() => { st.arm = null; if (!st.disposed) renderPlugs(); }, 5000);
}

/* 卸载只有一条路：先停用，再走宿主自己的 /delete（移进 trash，可恢复）。 */
async function removePlug(id) {
  if (st.plugBusy) return;
  st.plugBusy = true;
  plugMsg.textContent = `正在停用 ${id}…`;
  try {
    await request('POST', `/api/skills/${encodeURIComponent(id)}`, { enabled: false });
    await request('POST', `/api/skills/${encodeURIComponent(id)}/delete`);
    plugMsg.textContent = `${id} 已移出（代码在 trash 里，可恢复）。`;
    await loadPlugs();
  } catch (error) {
    plugMsg.textContent = `移出失败：${error?.message || error}`;
  } finally {
    st.plugBusy = false;
    renderPlugs();
  }
}

async function installPlug() {
  const source = String(plugPath.value || '').trim();
  if (!source) { plugMsg.textContent = '先填一个本机目录。'; return; }
  if (st.plugBusy) return;
  st.plugBusy = true;
  plugBtn.disabled = true;
  plugMsg.textContent = `正在装入 ${source}…`;
  try {
    const out = await request('POST', '/api/skills/install-dir', { path: source });
    const id = out?.installed;
    if (!id) { plugMsg.textContent = '装完了但没拿到 id，去插件页确认一下。'; return; }
    // 宿主按「先停用」的安全策略落盘；控制台里手动装的就是要用，直接启用。
    await request('POST', `/api/skills/${encodeURIComponent(id)}`, { enabled: true });
    plugMsg.textContent = `已装入并启用：${id}`;
    plugPath.value = '';
    await loadPlugs();
  } catch (error) {
    plugMsg.textContent = `装入失败：${error?.message || error}`;
  } finally {
    st.plugBusy = false;
    plugBtn.disabled = false;
  }
}

plugList.addEventListener('click', (event) => {
  const target = event.target.closest('[data-plug-remove]');
  if (target) armRemove(target.dataset.plugRemove);
});

plugBtn.addEventListener('click', () => { void installPlug(); });
plugPath.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); void installPlug(); }
});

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
    // 两路各管一摊：进度失败不影响毒蛇卡，反过来也一样。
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
    void loadViper();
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

reload.addEventListener('click', () => {
  if (!st.busy) void tick();
  void loadViper();
  void loadPlugs();
});

const offEvents = onShellEvent((name) => {
  if (name !== 'hello' && name !== 'resync') return;
  void tick();
  void loadViper();
  void loadPlugs();
});

function dispose() {
  if (st.disposed) return;
  st.disposed = true;
  if (st.timer) clearTimeout(st.timer);
  if (st.armTimer) clearTimeout(st.armTimer);
  offEvents();
}

onLeave(dispose);
window.addEventListener('pagehide', dispose);
void tick();
void loadViper();
void loadPlugs();
