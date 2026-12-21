/* 印象档案 · 0.5 控制台面板
 *
 * 数据通道（0.5 官方契约，用户面板 iframe 是 sandbox=allow-scripts，没有同源，
 * 所以不能直接 fetch，必须走宿主注入的 postMessage RPC）：
 *   宿主 → 面板：{ jsonrpc:'2.0', method:'panel.init', params:{ nonce, panel }, meta:{ nonce, panel } }
 *   面板 → 宿主：{ jsonrpc:'2.0', id, method:'ctx.call', params:{ tool, args }, meta:{ nonce, panel } }
 *   ctx.call 只会转发到本插件自己的工具，这里用的是 memory-plus__panel_api，
 *   它在插件内部原样调用 handleAction(action, body)，等于把 0.4 的控制台动作重新接上。
 */
const FALLBACK_TOOL = 'memory-plus__panel_api';

// 类型用中文显示：界面上写 "general" 看不出是什么，写成"一般观察"才一眼明白
const KIND_CN = { general: '一般观察', appointment: '约定·待办', preference: '偏好', fact: '事实', relation: '关系', correction: '纠正/雷区' };
function kindCn(kind) { return KIND_CN[kind] || String(kind || ''); }

const state = {
  nonce: '',
  panel: 'memory-plus',
  ready: false,
  seq: 0,
  pending: new Map(),
  snapshot: null,
  activeChat: '',
  activeProf: '',
  mode: 'person',
  initialized: false,
  people: [],
  showChats: false,
  longs: [],
  sort: 'count',
  diagText: '',
  busy: false
};

function el(id) { return document.getElementById(id); }

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function stamp(ms) {
  const n = Number(ms) || 0;
  if (!n) return '—';
  const d = new Date(n);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toast(text, bad = false) {
  const old = document.querySelector('.toast');
  if (old) old.remove();
  const node = document.createElement('div');
  node.className = `toast${bad ? ' bad' : ''}`;
  node.textContent = text;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), bad ? 6000 : 2800);
}

/** 向宿主发一条 RPC，等回复。timeoutMs 给长动作（提取要走模型）留更宽的窗口。 */
function rpc(method, params, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!state.nonce) { reject(new Error('面板还没和宿主握手（刷新控制台重试）')); return; }
    const id = `mp-${++state.seq}`;
    const wait = Math.max(5000, Number(timeoutMs) || 30000);
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error(`宿主没有响应（${Math.round(wait / 1000)} 秒超时）`));
    }, wait);
    state.pending.set(id, { resolve, reject, timer });
    window.parent.postMessage({
      jsonrpc: '2.0',
      id,
      method,
      params,
      meta: { nonce: state.nonce, panel: state.panel }
    }, '*');
  });
}

/** 面板专属动作通道：ctx.call → 插件 memory-plus__panel_api 工具。 */
async function act(action, body = {}, opts = {}) {
  const reply = await rpc('ctx.call', { tool: FALLBACK_TOOL, args: { action, body } }, opts.timeout);
  if (reply && reply.ok === false) throw new Error(reply.error || '动作失败');
  const payload = reply && Object.hasOwn(reply, 'result') ? reply.result : reply;
  const raw = payload && typeof payload === 'object' && 'content' in payload ? payload.content : payload;
  if (typeof raw !== 'string') return raw || {};
  try { return JSON.parse(raw); } catch { return { text: raw }; }
}

/** 回 panel.ready（握手）。头部同步脚本可能已经代发过，重复发宿主侧无害。 */
function replyReady(force = false) {
  const hs = window.__mpHandshake;
  if (hs && hs.sent && !force) return true;
  if (!state.nonce) return false;
  state.ready = true;
  window.parent.postMessage({
    jsonrpc: '2.0',
    method: 'panel.ready',
    meta: { nonce: state.nonce, panel: state.panel }
  }, '*');
  if (hs) hs.sent = true;
  return true;
}

/**
 * 接走头部脚本已经收到的握手。
 * 宿主只在 iframe load 时**单发一次** panel.init，模块脚本晚一步执行就永久丢掉它。
 * 头部同步脚本先接住 nonce，这里把它接管过来并开始读数据。
 */
function adoptHandshake() {
  const hs = window.__mpHandshake;
  if (!hs) return false;
  if (hs.nonce && !state.nonce) {
    state.nonce = String(hs.nonce);
    state.panel = String(hs.panel || state.panel);
  }
  if (state.nonce && !state.ready) {
    state.ready = true;
    replyReady(true);
    load().catch((error) => toast(`面板读取失败：${error?.message ?? error}`, true));
    return true;
  }
  return false;
}

window.addEventListener('message', (event) => {
  const message = event.data;
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.method === 'panel.init') {
    state.nonce = String(message.params?.nonce || '');
    state.panel = String(message.params?.panel || state.panel);
    if (!state.ready) { state.ready = true; load().catch((error) => toast(`面板读取失败：${error?.message ?? error}`, true)); }
    replyReady(true);
    return;
  }
  // 宿主切走面板时要求"保存并退出"。不回这条，宿主会等满 4 秒后判定失败，
  // 结果是侧栏高亮变了、右侧还停在旧面板，看起来像整个控制台卡死。
  if (message.method === 'panel.leave') {
    const params = message.params || {};
    const meta = message.meta || {};
    window.parent.postMessage({
      jsonrpc: '2.0',
      method: 'panel.flushed',
      params: { flushId: params.flushId, ok: true },
      meta: { nonce: state.nonce || String(meta.nonce || ''), panel: state.panel || String(meta.panel || 'memory-plus') }
    }, '*');
    return;
  }
  if (message.id && state.pending.has(message.id)) {
    const item = state.pending.get(message.id);
    state.pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error.message || '宿主拒绝'));
    else item.resolve(message.result);
  }
});

async function run(action, body = {}, okText = '完成') {
  if (state.busy) return;
  state.busy = true;
  el('note').textContent = '执行中…';
  try {
    const out = await act(action, body);
    if (out && out.ok === false) throw new Error(out.error || '动作没有成功');
    el('note').textContent = okText;
    toast(okText);
    return out;
  } catch (error) {
    el('note').textContent = '';
    toast(String(error?.message ?? error), true);
    throw error;
  } finally {
    state.busy = false;
  }
}

function renderStats() {
  const snap = state.snapshot || {};
  const stats = snap.stats || {};  const cards = [
    ['会话', Number(stats.chats) || (snap.chats || []).length],
    ['短期记忆', Number(stats.short) || 0],
    ['压缩标签', Number(stats.labels) || 0],
    ['记过的人', Number(stats.members) || 0],
    ['待裁决', Number(stats.pendingQuestions) || 0],
    ['已过期', Number(stats.expired) || 0],
    ['已晋升', Number(stats.promoted) || 0],
    ['已降级', Number(stats.demoted) || 0]
  ];
  const prev = state.statNums || {};
  const next = {};
  el('stats').innerHTML = cards.map(([k, v]) => {
    next[k] = v;
    // 数字变过的那张卡片闪一下：整理刚跑完时，一眼看出哪个指标动了
    const changed = Object.hasOwn(prev, k) && String(prev[k]) !== String(v);
    return `<div class="stat${changed ? ' flash' : ''}"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`;
  }).join('');
  state.statNums = next;
  el('meta').textContent = snap.readAt ? `读取于 ${stamp(snap.readAt)}` : '已连接';
}

/* ── 整理进度：五段进度条 / 当前人 / 实时产出 ─────────────────────────────
 * 后端 jobSnapshot() 把一次整理折成五段（清理→回看→逐人→交叉验证→收尾），
 * 每段有权重，合成一个 0-100 的 pct。这里只做三件事：画出来、跟着轮询更新、
 * 跑完自动把整页数据刷一遍——不用再靠 toast 猜"到底跑到哪了"。
 *
 * 轮询用自调度的 setTimeout 而不是 setInterval：上一次没回来就不发下一次，
 * 面板被切到后台时直接停，切回来再续，不会在别人的页面上空转。
 */
const JOB_STAGES_UI = [
  ['cleanup', '清理过期'],
  ['extract', '回看存档'],
  ['members', '逐人整理'],
  ['crosscheck', '交叉验证'],
  ['finalize', '收尾落库']
];
// 写在空闲条的右下角：一眼能确认现在跑的是哪一版面板，省得再猜"是不是没生效"
const PANEL_VERSION = '2.17.0';
const jobWatch = { timer: 0, hideTimer: 0, finishedId: '', dismissed: false, watching: false, running: false, runningPct: 0, manualHide: false, lastPollAt: 0 };

// 后端快照里任务结束的标志（2.16.3：done 字段以前后端压根没给，面板只能认成"还在跑"）
function jobIsDone(job) {
  if (!job) return true;
  if (job.done === true) return true;
  if (Number(job.finishedAt) > 0) return true;
  return Math.max(0, Math.min(100, Number(job.pct) || 0)) >= 100;
}

// "后台还有任务在跑"只认最近一次读取的结果；读不到的旧状态不能一直挂着
function isJobFresh() {
  return !!jobWatch.running && (Date.now() - Number(jobWatch.lastPollAt || 0) < 10000);
}

function durText(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const r = total % 60;
  return r ? `${m} 分 ${r} 秒` : `${m} 分`;
}

function jobStagesHtml(job) {
  const idx = Math.max(0, Number(job.stageIndex) || 1) - 1;
  const finished = !!job.done && job.ok !== false;
  return JOB_STAGES_UI.map(([, name], i) => {
    let cls = 'pstep';
    if (finished || i < idx) cls += ' done';
    else if (i === idx) cls += job.done ? (job.ok === false ? ' bad' : ' done') : ' now';
    return `<div class="${cls}"><i></i><span>${esc(name)}</span></div>`;
  }).join('');
}

function jobCountsHtml(job) {
  const c = job.counts || {};
  const pills = [
    ['新增短期', Number(c.extracted) || 0],
    ['晋升', Number(c.promoted) || 0],
    ['标签', Number(c.tags) || 0],
    ['疑点', Number(c.issues) || 0]
  ];
  return pills.map(([k, v]) => `<span class="pcnt"><b>${esc(v)}</b>${esc(k)}</span>`).join('');
}

function renderProgress() {
  const host = el('progress');
  if (!host) return;
  const job = state.job;
  if (!job || jobWatch.dismissed) {
    // 状态：任务在跑但被用户收起了 → 显示一条「后台进行中」，按钮继续禁用（2.16.2）
    const bgRunning = isJobFresh();
    const bgPct = Math.max(0, Math.min(100, Number(jobWatch.runningPct) || 0));
    if (bgRunning) {
      host.className = 'prog run';
      host.hidden = false;
      host.innerHTML = `
        <div class="pg-head">
          <span class="pg-t">整理在后台进行 ${bgPct}%</span>
          <span class="pg-sub">已收起 · 跑完会自动展开</span>
          <span class="pg-time">面板 v${PANEL_VERSION}</span>
          <button class="btn xs ghost" type="button" id="pg-show">展开</button>
        </div>
        <div class="pg-bar"><i style="width:${Math.max(4, bgPct)}%"></i></div>`;
      const show = el('pg-show');
      if (show) show.addEventListener('click', () => { jobWatch.dismissed = false; jobWatch.manualHide = false; renderProgress(); });
      syncBusyButtons(true, bgPct);
      return;
    }
    // 空闲时也留一条细的：不留的话这一页看不出"整理进度"这个功能存在
    const last = Number(state.status?.lastConsolidatedAt) || 0;
    host.className = 'prog idle';
    host.hidden = false;
    host.innerHTML = `
      <div class="pg-head">
        <span class="pg-t">整理空闲</span>
        <span class="pg-sub">${last ? `上次整理 ${stamp(last)}` : (state.status ? '还没整理过' : '读取中…')}　·　在左栏选一个人，点他页面右上角的「整理这个人」就能看到分阶段进度</span>
        <span class="pg-time">面板 v${PANEL_VERSION}</span>
      </div>
      <div class="pg-steps">${JOB_STAGES_UI.map(([, name]) => `<div class="pstep"><i></i><span>${esc(name)}</span></div>`).join('')}</div>`;
    syncBusyButtons(false);
    return;
  }
  const running = !jobIsDone(job);
  const failed = !!jobIsDone(job) && job.ok === false;
  const pct = Math.max(0, Math.min(100, Number(job.pct) || 0));
  // 统一成"带 done"的视图对象：后端旧快照没有 done 字段时也画得出结束态
  const view = { ...job, done: jobIsDone(job) };
  host.className = `prog${running ? ' run' : (failed ? ' bad' : ' ok')}`;
  host.hidden = false;
  const title = running ? `整理中 ${pct}%` : (failed ? '整理失败' : `整理完成 · ${durText((job.finishedAt || 0) - (job.startedAt || 0))}`);
  const sub = running
    ? `第 ${Number(job.stageIndex) || 1}/${Number(job.stageCount) || 5} 段 · ${esc(job.label || '准备中')}${job.who ? `　正在整理 <b>${esc(job.who)}</b>` : ''}`
    : (failed ? esc(job.error || '看下面的摘要') : '数据已刷新，进度条会自动收起');
  const time = running
    ? `已用 ${durText((Date.now() - (Number(job.startedAt) || Date.now())))}${Number(job.eta) > 0 ? ` · 预计还剩 ${durText(job.eta)}` : ''}`
    : '';
  host.innerHTML = `
    <div class="pg-head">
      <span class="pg-t">${title}</span>
      <span class="pg-sub">${sub}</span>
      <span class="pg-time">${time}</span>
      <button class="btn xs ghost" type="button" id="pg-hide" title="收起这块（任务还在后台跑，不影响它）">收起</button>
    </div>
    <div class="pg-bar"><i style="width:${view.done ? Math.max(4, pct) : 4}%"></i></div>
    <div class="pg-steps">${jobStagesHtml(view)}</div>
    <div class="pg-counts">${jobCountsHtml(view)}</div>
    ${(view.done && job.summary) ? `<div class="pg-sum">${esc(String(job.summary).split('\n').slice(0, 6).join('\n'))}</div>` : ''}
  `;
  const hide = el('pg-hide');
  if (hide) hide.addEventListener('click', () => {
    // 收起只是「不显示这张卡」，不能顺手把任务状态也当成结束（2.16.2）
    jobWatch.dismissed = true;
    jobWatch.manualHide = true;
    // 已经跑完的卡直接丢掉，别让它下次一刷新又冒出来（2.16.3）
    if (view.done) {
      state.job = null;
      jobWatch.running = false;
      jobWatch.manualHide = false;
    }
    renderProgress();
  });
  syncBusyButtons(running, pct);
}

/** 整理按钮跟着任务状态走：跑起来就禁用并显示百分比，避免连点（后端也有互斥闸，这里是第一层）。 */
function syncBusyButtons(running, pct) {
  const chatBtn = el('chat-consolidate');
  if (chatBtn) {
    chatBtn.disabled = !!running;
    chatBtn.textContent = running ? `整理中 ${Number(pct) || 0}%` : '整理这个会话';
  }
  for (const btn of document.querySelectorAll('[data-act="consolidate-one"]')) {
    btn.disabled = !!running;
  }
}

function scheduleJobPoll(ms) {
  if (jobWatch.timer) return;
  jobWatch.timer = setTimeout(() => {
    jobWatch.timer = 0;
    // 面板藏在别的页签后面时不能就此断链：放慢到 4 秒继续读，切回来立刻恢复正常节奏（2.16.3）
    if (document.hidden) { scheduleJobPoll(4000); return; }
    void pollJobOnce();
  }, Math.max(400, Number(ms) || 1000));
}

async function pollJobOnce() {
  let out = null;
  try {
    out = await act('status', { chatKey: state.activeChat || '' }, { timeout: 20000 });
  } catch {
    scheduleJobPoll(3000);           // 读失败不弹提示（整理还在后台跑），过一会儿再试
    return;
  }
  if (!out || typeof out !== 'object') { scheduleJobPoll(3000); return; }
  state.status = out;
  state.job = out.job || null;
  jobWatch.lastPollAt = Date.now();
  const running = !!out.running;
  jobWatch.running = running;
  jobWatch.runningPct = Number(out.job && out.job.pct) || 0;
  if (running) {
    jobWatch.watching = true;        // 从"看到一个正在跑的任务"起，才开始认它的结束事件
    // 用户手动收起过就别抢回去；换成新任务（id 变了）才自动弹开
    if (!jobWatch.manualHide) jobWatch.dismissed = false;
    renderProgress();
    scheduleJobPoll(1100);
    return;
  }
  jobWatch.manualHide = false;
  renderProgress();
  const job = out.job;
  if (job && job.id && jobWatch.watching && jobWatch.finishedId !== job.id) {
    jobWatch.watching = false;
    jobWatch.finishedId = job.id;
    const ok = job.ok !== false;
    toast(ok ? `整理完成（${durText((job.finishedAt || Date.now()) - (job.startedAt || 0))}）` : `整理失败：${job.error || '看进度卡'}`.slice(0, 120), !ok);
    // 跑完了：把整页数据刷一遍，顶部统计会闪一下变了的那几个数
    jobWatch.dismissed = false;
    await load().catch(() => {});
    renderProgress();
    jobWatch.hideTimer = setTimeout(() => { state.job = null; renderProgress(); }, 12000);
    return;
  }
  // 页面重开后才读到一张"早就跑完"的旧卡：同样收掉，别让它一直钉在顶上（2.16.3）
  if (job && job.id && jobIsDone(job) && !jobWatch.hideTimer) {
    jobWatch.hideTimer = setTimeout(() => { state.job = null; renderProgress(); }, 12000);
  }
}

function startJobWatch() {
  if (jobWatch.hideTimer) { clearTimeout(jobWatch.hideTimer); jobWatch.hideTimer = 0; }
  jobWatch.dismissed = false;
  jobWatch.manualHide = false;
  scheduleJobPoll(600);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleJobPoll(400);
});
// 面板 iframe 在控制台里被切走时不一定收到 visibilitychange，补一个焦点兜底（2.16.3）
window.addEventListener('focus', () => scheduleJobPoll(300));

/** 顶部一行提示：只留一句灰字，入口本来就在左栏，不用再放一个按钮抢位置。 */
function renderBanner() {
  const host = el('banner');
  if (!host) return;
  const n = Number((state.snapshot?.stats || {}).members) || 0;
  const pc = (state.people || []).length;
  host.innerHTML = `<div class="muted banner-line">左栏已改成按 QQ 号${pc ? `（${pc} 人）` : ''}：一个人一份档案，不管在哪个群都读同一套画像 / 长期 / 近期印象。</div>`;
}

/** 维护菜单：立刻提取 / 刷新群名片 / 自检。
 *  这些都是"一个月点一次"的动作，和日常的整理并排常驻只会让面板看着乱。
 *  清理过期短期 2.13.19 起移除：短期留存 60 天、到期自动过期，纯文本不值得手动去清。 */
function renderTools() {
  const host = el('tools');
  if (!host) return;
  const chatKey = String(state.activeChat || '');
  const isGroup = /^group:\d+$/.test(chatKey);
  host.innerHTML = `
    <button class="menu-item" type="button" data-tool="extract-now">
      <span class="mi-t">立刻提取</span>
      <span class="mi-d">不等定时器，马上跑一次自动提取（花 1 次模型调用）</span>
    </button>
    <button class="menu-item" type="button" data-tool="refresh-names"${isGroup ? '' : ' disabled'}>
      <span class="mi-t">刷新群名片</span>
      <span class="mi-d">${isGroup ? '拉一次群成员实时名单，把档案里的旧昵称对齐（只改称呼）' : '先在「按群查看」里选中一个群：只有群聊有群名片'}</span>
    </button>
    <div class="menu-sep"></div>
    <button class="menu-item" type="button" data-tool="diag">
      <span class="mi-t">自检</span>
      <span class="mi-d">零成本：长期 / 画像 / 候选 / 短期各几条、各会话上次提取时间，附当前任务状态</span>
    </button>
    <div class="menu-foot">当前整理对象：${esc(chatKey || '（在「按群查看」里选一个群）')}<br>短期留存 60 天，到期自动过期，不需要手动清理。</div>
    <div id="diag-out" class="muted"${state.diagText ? '' : ' hidden'}>${esc(state.diagText || '')}</div>`;
}

/** 左栏：默认按 QQ 号排人（一人一份、跨群合并）；群列表收在下面，按需展开。 */
function renderChats() {
  const chats = state.snapshot?.chats || [];
  const people = state.people || [];
  const personKey = (p) => String(p.userId || '');
  const personItem = (p) => {
    const active = (state.mode === 'person' && String(state.activeProf) === personKey(p)) ? ' active' : '';
    const scopes = Array.isArray(p.scopes) ? p.scopes.length : 0;
    return `<div class="chat-item${active}" data-prof-key="${esc(personKey(p))}">
      <div class="key">${esc(p.name || p.userId)}</div>
      <div class="sub">QQ ${esc(p.userId)}${scopes ? ` · ${scopes} 个会话` : ''} · 长期 ${esc(p.long || 0)} · 近期 ${esc(p.recent || 0)}</div>
    </div>`;
  };
  const peopleBlock = people.length
    ? people.map(personItem).join('')
    : '<div class="empty">还没有档案，整理一次会话就会按 QQ 号建</div>';
  const chatsBlock = state.showChats
    ? `<div class="chat-item" data-toggle-chats="1"><div class="key">▾ 按群查看（${chats.length}）</div><div class="sub">整理 / 提取 / 看某个群里的人</div></div>`
      + chats.map((chat) => {
        const pending = (chat.questions || []).length;
        const flags = [
          pending ? `<span class="badge hot">待裁决 ${pending}</span>` : '',
          chat.pendingConsolidateAt ? '<span class="badge">待整理</span>' : '',
          (Array.isArray(chat.pendingPrune) ? chat.pendingPrune.length : 0) ? '<span class="badge">待清理</span>' : ''
        ].join('');
        const active = (state.mode === 'chat' && chat.chatKey === state.activeChat) ? ' active' : '';
        return `<div class="chat-item${active}" data-key="${esc(chat.chatKey)}">
          <div class="key">${esc(chat.chatKey)}</div>
          <div class="sub">成员 ${(chat.members || []).length} · 整理 ${stamp(chat.lastConsolidatedAt)}${flags}</div>
        </div>`;
      }).join('')
    : `<div class="chat-item" data-toggle-chats="1"><div class="key">▸ 按群查看（${chats.length} 个会话）</div><div class="sub">整理 / 提取 / 查看群里的人</div></div>`;
  el('chats').innerHTML = `<div class="chat-item prof-entry${state.mode === 'person' ? ' active' : ''}" data-key="__people">
      <div class="key">按 QQ 号 · ${people.length} 人</div>
      <div class="sub">一人一份 · 不分群，点人看全套记忆</div>
    </div>`
    + peopleBlock
    + '<div class="menu-sep"></div>'
    + chatsBlock;
  bindChatClicks();
}
function bindChatClicks() {
  for (const node of el('chats').querySelectorAll('.chat-item')) {
    node.addEventListener('click', () => {
      if (node.dataset.toggleChats) {
        state.showChats = !state.showChats;
        renderChats();
        return;
      }
      if (node.dataset.profKey) {
        state.mode = 'person';
        state.activeProf = node.dataset.profKey;
        renderChats();
        renderTools();
        void renderPersonDetail(state.activeProf);
        return;
      }
      if (node.dataset.key === '__people') {
        state.mode = 'person';
        renderChats();
        renderTools();
        void renderPersonDetail(state.activeProf || state.people?.[0]?.userId);
        return;
      }
      state.mode = 'chat';
      state.activeChat = node.dataset.key;
      renderChats();
      renderTools();
      if (node.dataset.key === '__profiles') { renderProfiles(); return; }
      renderDetail();
      void fetchLong(node.dataset.key).then(() => renderDetail());
    });
  }
}

/** 按 QQ 号的统一档案（后台一人一份、跨会话合并）。 */
const PROF_HIDE = ['黄油', '黄游', '小黄游', '成人游戏', '隆胸', '黄图', '色情', '本子', '约炮', '裸聊'];
function profHide(text) { const s = String(text ?? ''); return PROF_HIDE.some((w) => s.includes(w)); }
/** 关键点的类别中文名（预筛时打的 aspect）。 */
const ASPECT_CN = { health: '身体', money: '钱', family: '家里', work: '工作', plan: '日程', confide: '私下说', other: '事实' };

/** 画像条目的调试编辑器：改文字 / 维度 / 置信度，或降到长期、删掉。 */
function traitEditorHtml(t, uid) {
  const id = t ? String(t.id || '') : '';
  const dims = ['人格', '说话', '关系', '情绪', '喜好', '其他'];
  return `<div class="trait-editor">
    <div class="field">内容（改这句话本身）</div>
    <textarea data-trait-text="${esc(id)}" rows="3">${esc(t ? t.text : '')}</textarea>
    <div class="field" style="margin-top:8px">维度 · 置信度</div>
    <div class="row-actions">
      <select data-trait-dim="${esc(id)}" class="sel">${dims.map((d) => `<option value="${d}"${t && t.dim === d ? ' selected' : ''}>${d}</option>`).join('')}</select>
      <input class="sel" style="width:78px" type="number" min="0" max="100" step="5" data-trait-conf="${esc(id)}" value="${esc(t ? (t.confidence ?? 70) : 70)}">
      <button class="btn xs primary" type="button" data-trait-save="${esc(id)}" data-uid="${esc(uid)}">保存</button>
      ${t ? `<button class="btn xs ghost" type="button" data-trait-demote="${esc(id)}" data-uid="${esc(uid)}">降到长期</button>
      <button class="btn xs ghost" type="button" data-trait-drop="${esc(id)}" data-uid="${esc(uid)}">删掉</button>` : ''}
      <button class="btn xs ghost" type="button" data-trait-cancel="${esc(id)}">收起</button>
    </div>
    <div class="meta-line">信 = 置信度（低于 55 基本不会被塞进提示词）。「降到长期」= 从画像拿下来、回到可读的长期层，还能再升回去；「删掉」只删这条。</div>
  </div>`;
}

/** 一个人的完整档案：人物画像（最高层）｜长期记忆（可读）｜短期原料（只计数、不展示原文）。 */
function profBodyHtml(p, ttl) {
  if (!p) return '<div class="muted">没有这个人的档案</div>';
  const uid = esc(p.userId);
  const traits = (p.persona && p.persona.traits) || [];
  const tags = (p.persona && p.persona.tags) || [];
  const lt = (p.longTerm || []).filter((x) => x.flag !== 'sensitive' && !profHide(x.text));
  const facts = lt.filter((x) => x.kind !== 'event' && !x.promoted);
  const upFacts = lt.filter((x) => x.kind !== 'event' && x.promoted);
  const events = lt.filter((x) => x.kind === 'event');
  // 长期时效：只把最近 N 天内出现/复核过的结论算「在用」，更早的标成过时效（仍存档）；N=0 不限
  const longDays = Number(ttl && ttl.long) || 0;
  const minHits = Math.max(2, Number(ttl && ttl.minHits) || 3);
  const shortDays = Math.max(1, Number(ttl && ttl.short) || 2);
  const stillFresh = (x) => {
    if (x.kind === 'appointment') return true;
    if (!longDays) return true;
    const ref = Math.max(Number(x.lastVerified) || 0, Number(x.createdAt) || 0);
    return !ref || ref >= Date.now() - longDays * 86400000;
  };
  const factsFresh = facts.filter(stillFresh);
  const factsStale = facts.filter((x) => !stillFresh(x));
  const cands = (p.candidates || []).filter((x) => !profHide(x.text));
  const obs = (p.observations || []).filter((x) => !profHide(x.text));
  const shorts = p.state || p.shortTerm || [];
  const expired = p.expired || [];
  const recent = shorts.reduce((m, x) => Math.max(m, Number(x.createdAt) || 0), 0);
  const maxHits = cands.reduce((m, x) => Math.max(m, Number(x.hits) || 0), 0);
  const line = (text, extra = '') => `<div class="short-line">${esc(text)}${extra}</div>`;
  const bar = (title, count, extra = '') => `<div class="bar"><span class="bar-title">${title}</span>${extra}<span class="bar-count">${count} 条</span></div>`;
  const traitLine = (t) => `<div class="short-line">${t.status === '废弃' ? '<span class="chip">已停用</span>' : ''}${esc(t.text)
    }<span class="chip" style="margin-left:6px">${esc(t.dim || '人格')} · 信 ${esc(t.confidence ?? 0)}</span>
    <button class="btn xs primary" type="button" data-trait-edit="${esc(t.id)}" data-uid="${uid}">调试</button><button class="btn xs ghost" type="button" data-trait-demote="${esc(t.id)}" data-uid="${uid}" title="从画像拿下来，回到长期层，还能再升回去">降到长期</button></div>
    <div data-trait-box="${esc(t.id)}"></div>`;
  const traitsHtml = `<div data-trait-box="new"></div>` + (traits.length
    ? traits.map(traitLine).join('')
    : '<div class="muted">还没有画像结论。整理沉淀出长期结论后，可以把其中稳定的那条「升到画像」，或者直接点「＋ 加一条」手写</div>');
  const addTraitBtn = `<button class="btn xs primary" type="button" data-trait-new="1" data-uid="${uid}">＋ 加一条</button>`;
  const tagsHtml = tags.length
    ? `<div class="chips">${tags.map((t) => `<span class="chip label">${esc(t.tag)}</span>`).join('')}</div>`
    : '<div class="muted">还没有标签</div>';
  const factLine = (x) => `<div class="short-line">${esc(x.text)
    }<button class="btn xs ghost" type="button" data-trait-add="${esc(x.id)}" data-uid="${uid}">升到画像</button>${x.kind === 'appointment'
      ? '<span class="chip appt">约定</span>'
      : `<span class="chip">${esc(ASPECT_CN[x.aspect] || '事实')}</span>`
    }${Number(x.hits) > 1 ? `<span class="badge">提及 ${esc(x.hits)}</span>` : ''}
    <button class="btn xs ghost" type="button" data-long-demote="${esc(x.id)}" data-uid="${uid}">降到候选</button></div>${x.evidence
      ? `<div class="meta-line" style="opacity:.7">原话：${esc(String(x.evidence).slice(0, 80))}</div>` : ''}`;
  const keyFacts = factsFresh.filter((x) => x.kind === 'fact' || x.kind === 'appointment');
  const memoFacts = factsFresh.filter((x) => !(x.kind === 'fact' || x.kind === 'appointment'));
  const keyHtml = keyFacts.length
    ? keyFacts.map(factLine).join('')
    : '<div class="muted">还没捞到关键点（身体、家里、工作钱、日程这类硬事实）</div>';
  const memoHtml = memoFacts.length
    ? memoFacts.map(factLine).join('')
    : '<div class="muted">还没有转过正的结论</div>';
  const staleHtml = factsStale.length
    ? `<details style="margin:4px 0"><summary class="muted" style="cursor:pointer">已过时效 ${factsStale.length} 条（只存档，不进提示词）</summary>${factsStale.map((x) => `<div class="meta-line" style="opacity:.6">${esc(x.text)}</div>`).join('')}</details>`
    : '';
  const upHtml = upFacts.length
    ? `<details style="margin:4px 0"><summary class="muted" style="cursor:pointer">已升入画像 ${upFacts.length} 条（长期段不再重复）</summary>${upFacts.map((x) => `<div class="meta-line" style="opacity:.7">${esc(x.text)}</div>`).join('')}</details>`
    : '';
  const eventsHtml = events.length
    ? `<details style="margin:4px 0"><summary class="muted" style="cursor:pointer">事件流水 ${events.length} 条（存档，不注入提示词）</summary>${events.slice().reverse().slice(0, 60).map((x) => `<div class="meta-line">${esc(String(x.text || '').slice(0, 200))}</div>`).join('')}${events.length > 60 ? `<div class="muted">还有 ${events.length - 60} 条没有列出来</div>` : ''}</details>`
    : '';
  // 短期只当原料：不给模型读，这里也不展开原文，只让人看见「积了多少、什么时候到期」
  const obsHtml = obs.length
    ? obs.slice().sort((a, b) => (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0)).slice(0, 20).map((x) => {
      const scopes = Array.isArray(x.scopes) ? x.scopes : [];
      const cross = scopes.length > 1 ? `跨${scopes.length}群` : (scopes[0] ? '本群' : '');
      return `<div class="short-line">${esc(x.text)}${cross ? `<span class="chip" style="margin-left:6px">${esc(cross)}</span>` : ''}${Number(x.hits) > 1 ? `<span class="badge">提及 ${esc(x.hits)}</span>` : ''}</div>${x.evidence ? `<div class="meta-line" style="opacity:.7">原话：${esc(String(x.evidence).slice(0, 80))}</div>` : ''}`;
    }).join('')
    : '<div class="muted">还没有近期印象。任何群/私聊里记到这个人都写进这一份，第二次提到自动转长期。</div>';
  const shortHtml = `<div class="meta-line">存进档案当原料，不进提示词；${shortDays} 天到期后自动归档${recent ? `，最近一条 ${stamp(recent)}` : ''}</div>
    <div class="meta-line">候审 ${cands.length} 条${cands.length ? `（提及最多 ${maxHits} 次，满 ${minHits} 次才转长期）` : ''}　已归档 ${expired.length} 条</div>`;
  return `<div class="block-primary">${bar('人物画像 · 最高层（可以在这里调试）', traits.length, addTraitBtn)}${traitsHtml}${tagsHtml}</div>
    ${bar('关键点 · 硬事实（优先注入，不压标签）', keyFacts.length)}${keyHtml}
    ${bar('其他结论（性格 / 关系 / 偏好）' + (longDays ? `（近 ${longDays} 天在用）` : ''), memoFacts.length)}${memoHtml}${staleHtml}${upHtml}${eventsHtml}
    ${bar('近期印象 · 跨群共用（喂给模型最近几条）', obs.length)}${obsHtml}
    ${bar('短期记忆 · 原料池（不读原文）', shorts.length)}${shortHtml}`;
}

async function renderProfiles() {
  el('detail').innerHTML = '<div class="muted">读取档案…</div>';
  let out = null;
  try { out = await act('profiles', {}); } catch { /* 已提示 */ }
  const items = (out && out.items) || [];
  const cap = Math.max(1, Number(out && out.ttl && out.ttl.inject) || 5);
  if (!items.length) {
    el('detail').innerHTML = '<div class="empty">档案目录还是空的（整理过一次就会有）</div>';
    return;
  }
  el('detail').innerHTML = `
    <div class="detail-head">
      <h3>按 QQ 号档案（${items.length} 人）</h3>
      <div class="row-actions"><span class="muted">一人一份、跨会话合并</span>
        <button class="btn xs ghost" type="button" data-demote-sweep="1">按设置降级一次</button></div>
    </div>
    <div class="tip"><span class="dot">◆</span><span class="tip-text">点某张卡（或右上「展开档案」）看三层：<b>人物画像</b>（每条旁「调试」可改文字 / 维度 / 置信度，可降到长期或删掉）→ 长期记忆（可升到画像、可降到候选）→ 短期原料（只报条数）</span></div>
    ${items.map((p) => `<div class="member" data-prof="${esc(p.userId)}">
      <div class="top"><span class="name">${esc(p.name)}</span><span class="uid">QQ ${esc(p.userId)}</span>
        <span class="badge" style="margin-left:auto">画像 ${esc(p.portrait)} · 长期 ${esc(p.long)}（喂 ≤${esc(Math.min(cap, p.long || 0))}）· 事件 ${esc(p.events)} · 近期 ${esc(p.recent || 0)} · 短期池 ${esc(p.shortTerm)}${p.demoted ? `（回落 ${esc(p.demoted)}）` : ''}</span>
        <button class="btn xs primary" type="button" data-prof-expand="${esc(p.userId)}">展开档案 ▾</button>
      </div>
      <div class="chips">${(p.tags || []).map((t) => `<span class="chip label">${esc(t)}</span>`).join('')}</div>
      <div class="meta-line">${esc((p.aliases || []).filter((a) => a !== p.userId).join(' / ') || '无别名')}　${esc((p.scopes || []).join(' '))}</div>
      <div data-prof-body="${esc(p.userId)}"></div>
    </div>`).join('')}`;
}

/** 左侧点某个人：右区直接铺开这一个人的全套档案（不用再进「总览」找卡片）。 */
async function renderPersonDetail(uid) {
  const host = el('detail');
  if (!uid) { host.innerHTML = '<div class="empty">还没有档案，先整理一次会话</div>'; return; }
  const token = String(uid);
  const person = (state.people || []).find((p) => String(p.userId) === token);
  host.innerHTML = `<div class="detail-head"><h3>${esc(person?.name || token)}</h3>
    <div class="row-actions"><span class="muted">QQ ${esc(token)}</span></div></div><div class="muted">读取档案…</div>`;
  let out = null;
  try { out = await act('profile-detail', { userId: token }); } catch (error) {
    host.innerHTML = `<div class="muted">读取失败：${esc(error?.message ?? error)}</div>`;
    return;
  }
  if (state.activeProf !== token || state.mode !== 'person') return;   // 人已经切走/切到群了，别拿旧结果盖新页面
  const p = out && out.profile;
  if (!p) { host.innerHTML = `<div class="empty">${esc(token)} 还没有档案</div>`; return; }
  state.profMap = state.profMap || {};
  state.profMap[token] = p;
  const scopes = Array.isArray(p.scopes) ? p.scopes : [];
  host.innerHTML = `<div class="detail-head">
      <h3>${esc(p.name || token)} <span class="uid">QQ ${esc(token)}</span></h3>
      <div class="row-actions">
        <button class="btn primary" id="prof-consolidate" type="button"${scopes.length ? '' : ' disabled title="这个人在任何会话里都还没有记忆：先在「按群查看」里选一个他待的群整理一次"'}>整理这个人</button>
        <span class="muted">${scopes.length} 个会话 · 更新 ${stamp(p.updatedAt)}</span>
      </div>
    </div>
    <div class="meta-line">${scopes.length ? scopes.map((s) => `<span class="chip">${esc(s)}</span>`).join(' ') : '还没有来源会话'}</div>
    ${profBodyHtml(p, out.ttl)}`;

  // 只整理这一个人：回看天数沿用设置里的默认值，进度画在顶部进度条上
  const runBtn = el('prof-consolidate');
  if (runBtn) {
    runBtn.addEventListener('click', async () => {
      const chatKey = scopes[0];
      if (!chatKey) { toast('这个人还没有来源会话，先在「按群查看」里选一个群整理一次', true); return; }
      const days = Number((state.snapshot?.settings || {}).consolidateDays) || 3;
      try {
        const out = await run('consolidate', { chatKey, userIds: [token], days }, `已开始整理 ${p.name || token}（回看 ${days} 天，进度看顶部进度条）`);
        state.job = (out && out.job) || null;
        renderProgress();
        startJobWatch();
      } catch { /* run() 已经弹过提示 */ }
    });
  }
}

/** 仅切到档案视图（列出所有人）。 */
async function openProfiles() {
  state.mode = 'chat';
  state.activeChat = '__profiles';
  renderChats();
  await renderProfiles();
}

/** 从会话视图点「画像」：直接切到这个人，右区就是他的档案。 */
async function jumpToProfile(uid) {
  if (!uid) { await openProfiles(); return; }
  state.mode = 'person';
  state.activeProf = String(uid);
  renderChats();
  await renderPersonDetail(state.activeProf);
  const edit = document.querySelector('#detail [data-trait-edit],#detail [data-trait-new]');
  if (edit) setTimeout(() => edit.focus?.(), 300);
}

/** 展开一个人：按需读取完整档案，避免一次拉 73 人。 */
async function expandProf(btn) {
  const uid = btn.dataset.profExpand;
  const card = btn.closest('.member');
  const box = card && card.querySelector(`[data-prof-body="${uid}"]`);
  if (!box || !uid) return;
  if (btn.dataset.open === '1') {
    box.innerHTML = '';
    btn.dataset.open = '0';
    btn.textContent = '展开 ▾';
    return;
  }
  btn.textContent = '收起';
  btn.dataset.open = '1';
  box.innerHTML = '<div class="muted">读取…</div>';
  try {
    const out = await act('profile-detail', { userId: uid });
    state.profMap = state.profMap || {};
    state.profMap[uid] = (out && out.profile) || null;
    box.innerHTML = profBodyHtml(out && out.profile, out && out.ttl);
  } catch (error) {
    box.innerHTML = `<div class="muted">读取失败：${esc(error?.message ?? error)}</div>`;
  }
}

/** 取某个会话的核心长期印象（只读磁盘，失败就当空，不影响主界面）。 */
async function fetchLong(chatKey) {
  if (!chatKey) { state.longs = []; return; }
  try {
    const out = await act('long-list', { chatKey });
    state.longs = Array.isArray(out?.members) ? out.members : [];
  } catch {
    state.longs = [];
  }
}

function shortContent(item) {
  if (typeof item === 'string') return item;
  return String(item?.content || item?.text || '');
}

function memberBlock(m, longEntry) {
  const uid = esc(m.userId);
  const name = esc(m.name || m.userId);
  const labels = (m.labels || []).map((t) => {
    const tag = typeof t === 'string' ? t : (t?.tag || '');
    return tag ? `<span class="chip label">${esc(tag)}</span>` : '';
  }).join('');
  const impressions = (longEntry?.impressions || [])
    .map((it) => ({ content: String(it?.content || ''), createdAt: Number(it?.createdAt) || 0 }))
    .filter((it) => it.content)
    .sort((a, b) => b.createdAt - a.createdAt || (a.content < b.content ? -1 : 1));
  const longHtml = impressions.length
    ? impressions.map((it) => `<label class="pick"><input type="checkbox" data-long="1" data-text="${esc(it.content)}"><span>${esc(it.content)}</span></label>`).join('')
    : '<div class="muted">还没有长期印象</div>';
  const shorts = (m.short || []).filter((s) => shortContent(s))
    .sort((a, b) => (Number(b?.createdAt) || 0) - (Number(a?.createdAt) || 0));
  const shortHtml = shorts.length
    ? shorts.map((s) => {
      const id = typeof s === 'string' ? '' : String(s.id || '');
      const hits = typeof s === 'string' ? 0 : (Number(s.hits) || 0);
      const kind = typeof s === 'string' ? '' : String(s.kind || '');
      // 约定类显示说定的具体时刻：只写"明天三点"在界面上等于没有信息，过一天就不知道是哪天了
      const dueNote = typeof s === 'string' ? '' : String(s.dueNote || '');
      const dueAt = typeof s === 'string' ? 0 : (Number(s.dueAt) || 0);
      const duePast = dueAt && Date.now() > dueAt;
      const dueHtml = dueNote ? `<span class="badge due${duePast ? ' due-past' : ''}">约在 ${esc(dueNote)}${duePast ? ' · 已到点' : ''}</span>` : '';
      return `<label class="pick"><input type="checkbox" data-short="1" data-id="${esc(id)}"><span>${esc(shortContent(s))}</span>${kind ? `<span class="chip${kind === 'appointment' ? ' appt' : ''}">${esc(kindCn(kind))}</span>` : ''}${dueHtml}${hits ? `<span class="badge">提及 ${hits}</span>` : ''}</label>`;
    }).join('')
    : '<div class="muted">没有短期记忆</div>';
  return `<div class="member" data-uid="${uid}" data-name="${name}">
    <div class="top"><span class="name">${name}</span><span class="uid">${uid}</span><button class="btn xs ghost" style="margin-left:auto" type="button" data-act="consolidate-one" title="只整理这个人（回看天数用上面的范围）">整理他</button><button class="btn xs" type="button" data-prof-jump="${uid}" title="打开他的人物画像，可改文字 / 维度 / 置信度、升到画像或降级">画像</button></div>
    ${labels ? `<div class="chips">${labels}</div>` : ''}
    <div class="bar"><span class="bar-title">印象（核心长期）</span><span class="bar-count" data-count="long"></span></div>
    ${longHtml}
    <div class="bar"><span class="bar-title">短期记忆</span><span class="bar-count" data-count="short"></span></div>
    ${shortHtml}
    <div class="pickbar" data-pickbar hidden>
      <span class="pickbar-sum" data-pick-sum></span>
      <button class="btn xs" type="button" data-act="promote" hidden></button>
      <button class="btn xs ghost" type="button" data-act="short-del" hidden></button>
      <button class="btn xs ghost" type="button" data-act="long-del" hidden></button>
      <button class="btn xs ghost" type="button" data-act="pick-all">全选本区</button>
      <button class="btn xs ghost" type="button" data-act="pick-clear">取消</button>
    </div>
  </div>`;
}

/** 刷新一张卡的计数和浮条：没勾选时只写"共 n 条"，勾了才浮出批量条。
 *  勾选一变也在这里复位"确认删除"的上膛态——条数变了，原来的数字就不对了。 */
function syncCounts(card) {
  if (!card) return;
  const longBoxes = [...card.querySelectorAll('input[data-long]')];
  const shortBoxes = [...card.querySelectorAll('input[data-short]')];
  const nLong = longBoxes.filter((box) => box.checked).length;
  const nShort = shortBoxes.filter((box) => box.checked).length;
  for (const box of [...longBoxes, ...shortBoxes]) {
    const pick = box.closest('.pick');
    if (pick) pick.classList.toggle('on', box.checked);
  }
  const longLabel = card.querySelector('[data-count="long"]');
  if (longLabel) longLabel.textContent = longBoxes.length ? (nLong ? `已选 ${nLong} / ${longBoxes.length}` : `共 ${longBoxes.length} 条`) : '';
  const shortLabel = card.querySelector('[data-count="short"]');
  if (shortLabel) shortLabel.textContent = shortBoxes.length ? (nShort ? `已选 ${nShort} / ${shortBoxes.length}` : `共 ${shortBoxes.length} 条`) : '';

  const bar = card.querySelector('[data-pickbar]');
  if (!bar) return;
  for (const btn of bar.querySelectorAll('[data-act="long-del"],[data-act="short-del"]')) {
    delete btn.dataset.armed;
    btn.classList.remove('danger');
  }
  const any = nLong + nShort > 0;
  bar.hidden = !any;
  if (!any) return;
  const sum = bar.querySelector('[data-pick-sum]');
  if (sum) sum.innerHTML = `已选 ${[nLong ? `长期 <b>${nLong}</b>` : '', nShort ? `短期 <b>${nShort}</b>` : ''].filter(Boolean).join(' · ')}`;
  const promote = bar.querySelector('[data-act="promote"]');
  if (promote) { promote.hidden = !nShort; promote.textContent = `晋升 ${nShort} 条`; }
  const shortDel = bar.querySelector('[data-act="short-del"]');
  if (shortDel) { shortDel.hidden = !nShort; shortDel.textContent = `删除短期 ${nShort} 条`; }
  const longDel = bar.querySelector('[data-act="long-del"]');
  if (longDel) { longDel.hidden = !nLong; longDel.textContent = `删除长期 ${nLong} 条`; }
}

async function onBatch(btn) {
  const card = btn.closest('.member');
  const chatKey = state.activeChat;
  if (!card || !chatKey) return;
  const action = btn.dataset.act;
  const uid = card.dataset.uid;
  const name = card.dataset.name || '';
  if (!uid) return;
  // 只整理这一个人：回看天数沿用标题栏那个范围，其他人完全不动
  if (action === 'consolidate-one') {
    const days = (Number((el('chat-days') || {}).value) || 3);
    const out = await run('consolidate', { chatKey, userIds: [uid], days }, `已启动整理：${name || uid}（回看 ${days} 天）`);
    state.job = (out && out.job) || null;
    renderProgress();
    startJobWatch();
    await load().catch(() => {});
    return;
  }
  if (action === 'pick-all' || action === 'pick-clear') {
    const longBoxes = [...card.querySelectorAll('input[data-long]')];
    const shortBoxes = [...card.querySelectorAll('input[data-short]')];
    if (action === 'pick-clear') {
      longBoxes.forEach((box) => { box.checked = false; });
      shortBoxes.forEach((box) => { box.checked = false; });
    } else {
      // 只全选"已经动过的那一区"；一区都没勾就两区一起全选
      const groups = [];
      if (shortBoxes.some((box) => box.checked)) groups.push(shortBoxes);
      if (longBoxes.some((box) => box.checked)) groups.push(longBoxes);
      if (!groups.length) groups.push(longBoxes, shortBoxes);
      for (const group of groups) {
        const all = group.length > 0 && group.every((box) => box.checked);
        group.forEach((box) => { box.checked = !all; });
      }
    }
    syncCounts(card);
    return;
  }
  const pickedLong = [...card.querySelectorAll('input[data-long]:checked')].map((box) => box.dataset.text || '');
  const pickedShort = [...card.querySelectorAll('input[data-short]:checked')].map((box) => box.dataset.id || '');
  if (action === 'long-del' || action === 'short-del') {
    const n = action === 'long-del' ? pickedLong.length : pickedShort.length;
    if (!n) { toast('先勾选要删除的条目', true); return; }
    if (!btn.dataset.armed) {
      // 第一次点击只是"上膛"：按钮变红并写清要删几条。不设自动复位——
      // 4 秒后自己还原会让用户以为没点上，反而点第三次。
      btn.dataset.armed = '1';
      btn.classList.add('danger');
      btn.textContent = `确认删除 ${n} 条`;
      return;
    }
    delete btn.dataset.armed;
    btn.classList.remove('danger');
    btn.textContent = action === 'long-del' ? `删除长期 ${n} 条` : `删除短期 ${n} 条`;
  }
  if (action === 'long-del') {
    await run('long-delete', { chatKey, userId: uid, name, contents: pickedLong }, `已删除 ${pickedLong.length} 条长期印象`);
    await fetchLong(chatKey);
    renderDetail();
    return;
  }
  if (action === 'promote') {
    if (!pickedShort.length) { toast('先勾选要晋升的短期记忆', true); return; }
    let done = 0;
    for (const shortId of pickedShort) {
      try {
        const out = await act('promote', { chatKey, userId: uid, shortId });
        if (out && out.ok !== false) done += 1;
      } catch (error) { toast(String(error?.message ?? error), true); }
    }
    toast(`已晋升 ${done} 条到长期记忆`);
    await fetchLong(chatKey);
    await load();
    return;
  }
  if (action === 'short-del') {
    let done = 0;
    for (const shortId of pickedShort) {
      try {
        const out = await act('short-delete', { chatKey, userId: uid, shortId });
        if (out && out.ok !== false) done += 1;
      } catch (error) { toast(String(error?.message ?? error), true); }
    }
    toast(done ? `已删除 ${done} 条短期记忆` : '没删掉（可能已被处理）', !done);
    await load();
  }
}

function renderDetail() {
  if (state.mode === 'person' && state.activeProf) { void renderPersonDetail(state.activeProf); return; }
  if (state.activeChat === '__profiles') { void renderProfiles(); return; }
  const chat = (state.snapshot?.chats || []).find((c) => c.chatKey === state.activeChat);
  if (!chat) {
    el('detail').innerHTML = '<div class="empty">选择左侧会话查看成员印象</div>';
    return;
  }
  const members = chat.members || [];
  const meta = chat.meta || [];
  const questions = chat.questions || [];
  const longByUid = new Map((state.longs || []).map((m) => [String(m.userId), m]));
  const sortMode = state.sort;
  const countOf = (m) => (longByUid.get(String(m.userId))?.impressions || []).length + (m.short || []).length;
  const sorted = [...members].sort((a, b) => {
    if (sortMode === 'qq') return String(a.userId).localeCompare(String(b.userId), undefined, { numeric: true });
    if (sortMode === 'name') return String(a.name || a.userId).localeCompare(String(b.name || b.userId), 'zh-Hans-CN');
    return countOf(b) - countOf(a) || String(a.userId).localeCompare(String(b.userId), undefined, { numeric: true });
  });

  const memberHtml = sorted.length
    ? sorted.map((m) => memberBlock(m, longByUid.get(String(m.userId)))).join('')
    : '<div class="empty">这个会话还没有成员印象</div>';

  const metaHtml = meta.length ? meta.map((m) => (
    `<div class="member"><div class="top"><span class="chip">${esc(m.kind || '长期')}</span><span class="uid">提及 ${esc(m.hits || 0)}</span></div>
     <div class="short-line">${esc(m.content)}</div>
     ${m.reason ? `<div class="meta-line">${esc(m.reason)}</div>` : ''}</div>`
  )).join('') : '<div class="empty">暂无长期记忆旁注</div>';

  const questionHtml = questions.length ? questions.map((q) => {
    const text = typeof q === 'string' ? q : (q?.content || q?.question || '');
    return `<div class="q">${esc(text)}${q?.createdAt ? `<div class="meta-line">${stamp(q.createdAt)}</div>` : ''}</div>`;
  }).join('') : '<div class="muted">没有待裁决的问题</div>';

  el('detail').innerHTML = `
    <div class="detail-head">
      <h3>${esc(chat.chatKey)}</h3>
      <div class="row-actions">
        <select id="chat-days" class="sel" title="整理时回看几天聊天记录">
          <option value="1">范围：1 天（今天）</option>
          <option value="3" selected>范围：3 天</option>
          <option value="7">范围：7 天</option>
        </select>
        <button class="btn primary" id="chat-consolidate" type="button">整理这个会话</button>
        <div class="menu-wrap">
          <button class="btn ghost" type="button" data-menu-toggle aria-haspopup="true" aria-expanded="false">更多 ▾</button>
          <div class="menu" hidden>
            <button class="menu-item" id="chat-keypoints" type="button">
              <span class="mi-t">这次能捞到什么</span>
              <span class="mi-d">零成本预览：只显示规则筛出的候选句，不写任何记忆</span>
            </button>
            <button class="menu-item" id="chat-backfill" type="button">
              <span class="mi-t">回填整段历史</span>
              <span class="mi-d">把整段存档过一遍模型，给老会话补课（1~3 次调用）</span>
            </button>
            <div class="menu-sep"></div>
            <button class="menu-item" id="chat-backups" type="button">
              <span class="mi-t">看存档备份</span>
              <span class="mi-d">列出这个会话的备份（时间 / 条数 / 大小），可回档，回档前再留一份</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    <div class="section-title section-row" style="margin-top:6px">
      <span>成员</span>
      <select id="member-sort" class="sel sel-mini" title="成员排序">
        <option value="count">按条数</option>
        <option value="qq">按 QQ 号</option>
        <option value="name">按昵称</option>
      </select>
    </div>${memberHtml}
    <div class="section-title">长期记忆（晋升旁注）</div>${metaHtml}
    <div class="section-title">待裁决（模型拿不准，等你定）</div>${questionHtml}
    <div id="backup-slot"><div class="muted" style="font-size:11px;margin-top:14px">存档备份（可回档）收进「更多 ▾ → 看存档备份」：清理或回档之前都会先留一份，原始记录不会因为点这里被删。</div></div>
  `;
  for (const card of el('detail').querySelectorAll('.member')) syncCounts(card);

  el('member-sort').value = state.sort;
  el('member-sort').addEventListener('change', (event) => {
    state.sort = event.target.value || 'count';
    renderDetail();
  });

  el('chat-consolidate').addEventListener('click', async () => {
    try {
      const daysSel = el('chat-days');
      const days = daysSel ? (Number(daysSel.value) || 3) : 3;
      const out = await run('consolidate', { chatKey: chat.chatKey, days }, `整理任务已启动（回看 ${days} 天，会花一次模型调用）`);
      // 后端已经把任务对象一起返回了：立刻画一帧进度，再开始轮询，点下去就有反馈
      state.job = (out && out.job) || null;
      renderProgress();
      startJobWatch();
      await load();
    } catch { /* 已提示 */ }
  });
  el('chat-keypoints').addEventListener('click', async () => {
    closeMenus();
    // 整理之前先看规则筛出了什么：噪声多就说明这回没东西可记，不是"漏记"
    const days = Number((el('chat-days') || {}).value) || 3;
    try {
      const out = await act('keypoints', { chatKey: chat.chatKey, days, max: 30 });
      const items = (out && out.items) || [];
      el('note').textContent = items.length
        ? `存档 ${out.archived} 条 / 近 ${out.days} 天 ${out.inRange} 条 / 筛出 ${out.count} 条候选：` + items.slice(0, 8).map((i) => `[${i.aspect}] ${i.name}：${i.text}`).join(' ／ ')
        : `近 ${out.days} 天没有筛到候选句（存档 ${out.archived} 条，${out.inRange} 条在范围内）—— 这段确实没有生活事实类的话`;
    } catch (error) {
      toast(String(error?.message ?? error), true);
    }
  });
  el('chat-backfill').addEventListener('click', async () => {
    closeMenus();
    // 自动提取每次只看最近 120 条，老会话的历史永远进不了模型；这里把整段存档过一遍
    if (!confirm(`把 ${chat.chatKey} 的整段存档都扫一遍（不只最近几天），会花 1~3 次小的模型调用。继续？`)) return;
    try {
      const out = await act('backfill', { chatKey: chat.chatKey, batch: 45, maxBatches: 3 }, { timeout: 240000 });
      const head = out.scanned
        ? `整段存档筛出 ${out.scanned} 句候选（可用 ${out.usable} 句），跑了 ${out.calls} 次调用`
        : '存档里没有可用候选';
      el('note').textContent = out.added
        ? `${head}，新增 ${out.added} 条：` + (out.items || []).join(' ／ ')
        : `${head}，模型判定这段没有新的可记事实（已经记过的不重复算）`;
      await load();
      renderDetail();
    } catch (error) {
      toast(String(error?.message ?? error), true);
    }
  });
  // 「看任务状态」已并入「维护 ▾ → 自检」的输出，不再单独留按钮
  // 存档备份：自动清档会先备份，这里把备份列出来并支持一键回档（回档本身也会先留一份安全备份）
  el('chat-backups').addEventListener('click', async () => {
    closeMenus();
    const slot = el('backup-slot');
    slot.innerHTML = '<div class="muted">读取中…</div>';
    try {
      const out = await act('backups', { chatKey: chat.chatKey });
      const list = (out && out.backups) || [];
      if (!list.length) {
        slot.innerHTML = '<div class="muted">这个会话还没有备份。备份只在清理存档或回档时生成，说明至今没有删过它的原始记录。</div>';
        return;
      }
      slot.innerHTML = list.slice(0, 10).map((b) => (
        `<div class="member"><div class="top"><span class="chip">${esc(stamp(b.at))}</span>`
        + `<span class="uid">${b.count >= 0 ? `${b.count} 条` : '内容读不出'} · ${Math.max(1, Math.round((b.bytes || 0) / 1024))} KB</span>`
        + `<button class="btn ghost" data-restore="${esc(b.file)}" type="button">回档</button></div></div>`
      )).join('');
    } catch (error) {
      slot.innerHTML = '';
      toast(String(error?.message ?? error), true);
    }
  });
  el('backup-slot').addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-restore]');
    if (!btn) return;
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = '再点一次确认回档';
      btn.classList.add('danger');
      setTimeout(() => {
        if (!btn.isConnected) return;
        btn.dataset.armed = '';
        btn.classList.remove('danger');
        btn.textContent = '回档';
      }, 4000);
      return;
    }
    btn.disabled = true;
    try {
      const out = await run('backup-restore', { chatKey: chat.chatKey, file: btn.dataset.restore }, '已回档');
      await load();
      el('note').textContent = `已用备份恢复到 ${out?.restored ?? 0} 条记录；回档前当前存档已另存一份，再点一次可以撤回。`
        + '如果这个会话正在被机器人读写，重启控制台后才会按这份备份重读。';
    } catch (error) {
      btn.disabled = false;
      toast(String(error?.message ?? error), true);
    }
  });
}
async function load() {
  el('note').textContent = '读取中…';
  // 手里那张"早就跑完、只是没被收掉"的旧卡先丢掉（跑完 1 分钟内的保留，让用户看得到结果）（2.16.3）
  if (state.job && jobIsDone(state.job)) {
    const endedAt = Number(state.job.finishedAt) || Number(state.job.startedAt) || 0;
    if (!endedAt || Date.now() - endedAt > 60000) { state.job = null; jobWatch.running = false; jobWatch.dismissed = false; }
  }
  const snap = await act('overview', {});
  if (snap && typeof snap === 'object' && !Array.isArray(snap)) snap.readAt = Date.now();
  state.snapshot = snap || {};
  // 左栏默认按人：先拿一人一份的档案清单（含最近印象/长期条数）
  try {
    const out = await act('profiles', {});
    state.people = Array.isArray(out?.items) ? out.items : [];
    state.profTtl = (out && out.ttl) || state.profTtl || null;
  } catch { state.people = []; }
  if (!state.activeChat && (snap.chats || []).length) state.activeChat = snap.chats[0].chatKey;
  if (!state.people.length) {
    state.mode = 'chat';
  } else if (!state.activeProf || !state.people.some((p) => String(p.userId) === String(state.activeProf))) {
    state.activeProf = String(state.people[0].userId || '');
  }
  // 首次进入默认按人；之后刷新（整理/晋升完重载）保留用户当前在看哪一侧
  if (!state.initialized) {
    state.mode = state.people.length ? 'person' : 'chat';
    state.initialized = true;
  }
  renderStats();
  renderBanner();
  renderTools();
  renderChats();
  renderProgress();   // 先画一帧（空闲态也有内容，不然这块是空白）
  // 面板一打开就探一次任务状态：上次点完整理就切走了，回来还能看到进度
  scheduleJobPoll(200);
  if (state.mode === 'person' && state.activeProf) {
    await renderPersonDetail(state.activeProf);
    el('note').textContent = '就绪';
    return;
  }
  if (state.activeChat !== '__profiles') await fetchLong(state.activeChat);
  renderDetail();
  el('note').textContent = '就绪';
}

/** 收起所有下拉菜单。面板每次重绘都会换新的菜单节点，靠委托开合，不用逐个绑定。 */
function closeMenus() {
  for (const wrap of document.querySelectorAll('.menu-wrap.open')) {
    wrap.classList.remove('open');
    const menu = wrap.querySelector('.menu');
    if (menu) menu.hidden = true;
  }
  for (const btn of document.querySelectorAll('[data-menu-toggle]')) btn.setAttribute('aria-expanded', 'false');
}

// 菜单开合：点按钮开合，点菜单外面或按 Esc 收起。菜单内部的点击不算"点外面"，
// 否则自检结果刚写出来，点一下空白就被连带收起了。
document.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-menu-toggle]');
  if (toggle) {
    const wrap = toggle.closest('.menu-wrap');
    const menu = wrap && wrap.querySelector('.menu');
    if (!menu) return;
    const willOpen = menu.hidden;
    closeMenus();
    if (willOpen) {
      menu.hidden = false;
      wrap.classList.add('open');
      toggle.setAttribute('aria-expanded', 'true');
    }
    return;
  }
  if (event.target.closest('.menu')) return;
  closeMenus();
});
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenus(); });

el('detail').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-act]');
  if (btn) void onBatch(btn).catch((error) => toast(String(error?.message ?? error), true));
});

// 档案「展开/收起」：一个人一层点开，才去读他的完整档案；整张卡也能点（只在没展开时展开）
el('detail').addEventListener('click', (event) => {
  if (event.target.closest('button,a,input,textarea,select,label')) {
    const btn = event.target.closest('[data-prof-expand]');
    if (btn) void expandProf(btn).catch((error) => toast(String(error?.message ?? error), true));
    return;
  }
  const card = event.target.closest('.member[data-prof]');
  if (!card) return;
  const btn = card.querySelector('[data-prof-expand]');
  if (btn && btn.dataset.open !== '1') void expandProf(btn).catch((error) => toast(String(error?.message ?? error), true));
});

// 勾选状态一变就刷新计数和浮条；上膛态的复位也在 syncCounts 里做
// （选择变了之后原来那个"确认删除 N 条"就不对了）
el('detail').addEventListener('change', (event) => {
  if (!event.target.matches('input[data-long],input[data-short]')) return;
  const card = event.target.closest('.member');
  if (!card) return;
  syncCounts(card);
});

// 长期结论「升到画像」：升完直接在他自己的卡里重画，不用整页刷新
async function redrawProf(uid, out) {
  if (out && out.profile) {
    state.profMap = state.profMap || {};
    state.profMap[uid] = out.profile;
  }
  const box = document.querySelector(`[data-prof-body="${uid}"]`);
  if (box && out && out.profile) box.innerHTML = profBodyHtml(out.profile, out.ttl);
  // 左侧按人视图没有外层卡片容器：直接整页重画这个人
  else if (state.mode === 'person' && String(state.activeProf) === String(uid)) void renderPersonDetail(uid);
}

async function onTraitAdd(btn) {
  const uid = btn.dataset.uid;
  const id = btn.dataset.traitAdd;
  if (!uid || !id) return;
  btn.disabled = true;
  try {
    const out = await act('promote-trait', { userId: uid, id });
    await redrawProf(uid, out);
    toast(out && out.already ? '这条已经在画像里了' : '已升到人物画像');
  } catch (error) {
    btn.disabled = false;
    toast(String(error?.message ?? error), true);
  }
}

/** 画像调试窗口：打开编辑器 / 保存 / 降到长期 / 删掉；长期那层也能「降到候选」。 */
async function onTraitAction(btn) {
  const uid = btn.dataset.uid || '';
  const editId = btn.dataset.traitEdit;
  const saveId = btn.dataset.traitSave;
  const demoteId = btn.dataset.traitDemote;
  const dropId = btn.dataset.traitDrop;
  const longId = btn.dataset.longDemote;

  // 打开编辑器
  if (editId !== undefined || btn.dataset.traitNew !== undefined) {
    const key = editId !== undefined ? editId : 'new';
    const host = document.querySelector(`[data-trait-box="${key}"]`);
    if (!host) return;
    const p = uid && state.profMap && state.profMap[uid];
    const t = editId !== undefined && p
      ? ((p.persona || {}).traits || []).find((x) => String(x.id) === String(editId))
      : null;
    host.innerHTML = traitEditorHtml(t, uid);
    const ta = host.querySelector('textarea');
    if (ta) ta.focus();
    return;
  }

  // 收起
  if (btn.dataset.traitCancel !== undefined) {
    const host = btn.closest('.trait-editor');
    if (host) host.remove();
    return;
  }

  const scope = btn.closest('.trait-editor');
  try {
    if (saveId !== undefined) {
      const text = (scope && scope.querySelector('[data-trait-text]')?.value) || '';
      const dim = (scope && scope.querySelector('[data-trait-dim]')?.value) || '人格';
      const conf = Number((scope && scope.querySelector('[data-trait-conf]')?.value));
      if (!String(text).trim()) { toast('内容不能为空', true); return; }
      const out = await act('trait-save', { userId: uid, id: saveId, text, dim, confidence: conf });
      await redrawProf(uid, out);
      toast('画像已保存');
      return;
    }
    if (demoteId !== undefined) {
      const out = await act('demote', { userId: uid, layer: 'trait', id: demoteId });
      await redrawProf(uid, out);
      toast('已降到长期记忆');
      return;
    }
    if (dropId !== undefined) {
      const out = await act('trait-delete', { userId: uid, id: dropId });
      await redrawProf(uid, out);
      toast('已删掉这条画像');
      return;
    }
    if (longId !== undefined) {
      const out = await act('demote', { userId: uid, layer: 'long', id: longId });
      await redrawProf(uid, out);
      toast('已降到候选（要重新攒够次数才转正）');
    }
  } catch (error) {
    toast(String(error?.message ?? error), true);
  }
}

el('detail').addEventListener('click', async (event) => {
  const jump = event.target.closest('[data-prof-jump]');
  if (jump) {
    void jumpToProfile(jump.dataset.profJump).catch((error) => toast(String(error?.message ?? error), true));
    return;
  }
  const sweep = event.target.closest('[data-demote-sweep]');
  if (sweep) {
    try {
      const out = await act('demote-sweep', {});
      toast(`按设置降级：长期 ${out.long || 0} 条 → 候选，画像 ${out.trait || 0} 条 → 长期（扫了 ${out.scanned || 0} 人）`);
      await renderProfiles();
    } catch (error) {
      toast(String(error?.message ?? error), true);
    }
    return;
  }
  const add = event.target.closest('[data-trait-add]');
  if (add) { void onTraitAdd(add).catch((error) => toast(String(error?.message ?? error), true)); return; }
  const btn = event.target.closest('[data-trait-edit],[data-trait-new],[data-trait-save],[data-trait-demote],[data-trait-drop],[data-trait-cancel],[data-long-demote]');
  if (btn) void onTraitAction(btn).catch((error) => toast(String(error?.message ?? error), true));
});

// 维护菜单：立刻提取 / 刷新群名片 / 自检（任务状态也并进自检输出）
// 存在性判断：浏览器万一缓存了没有 #tools 的旧 index.html，也不能让整个面板脚本崩掉
const toolsHost = el('tools');
toolsHost && toolsHost.addEventListener('click', async (event) => {
  event.stopPropagation();   // 菜单内部的点击不冒到 document，否则菜单会被自己立刻收起
  const btn = event.target.closest('[data-tool]');
  if (!btn || btn.disabled) return;
  const tool = btn.dataset.tool;
  const title = btn.querySelector('.mi-t');
  const label = title ? title.textContent : btn.textContent;
  btn.disabled = true;
  if (title) title.textContent = '执行中…';
  try {
    if (tool === 'diag') {
      const out = await act('diag', { chatKey: state.activeChat }, { timeout: 30000 });
      const c = (out && out.counts) || {};
      const st = (out && out.settings) || {};
      const lines = [
        `长期 ${c.long ?? 0} · 画像 ${c.traits ?? 0} · 候选 ${c.candidates ?? 0} · 短期 ${c.short ?? 0} · 成员 ${c.members ?? 0} · 标签 ${c.labels ?? 0} · 待裁决 ${c.pendingQuestions ?? 0}`,
        `累计：已晋升 ${c.promoted ?? 0} · 已降级 ${c.demoted ?? 0} · 已过期 ${c.expired ?? 0} · 已清存档 ${c.purged ?? 0}`,
        `提取：${st.autoExtractEnabled ? '开' : '关'}｜每 ${st.intervalHours ?? '?'}h｜攒 ${st.minNew ?? '?'} 条触发｜扫 ${st.scan ?? '?'} 条｜镜像 ${st.mirrorCoreAppend ? '开' : '关'}｜${out.busy ? '正在提取' : '空闲'}${out.backoffUntil ? '｜限流退避中' : ''}`
      ];
      // 「看任务状态」原来单独占一个按钮，看的其实是同一批数据，并进来就够了
      try {
        const job = await act('status', { chatKey: state.activeChat }, { timeout: 20000 });
        const q = (job && job.queue) || {};
        lines.push(`任务：${job && job.running ? '进行中' : '空闲'}${q.active ? `｜整理队列剩 ${q.remaining || 0} / ${q.total || 0}，${q.nextInSec || 0}s 后继续` : '｜整理队列空'}`);
      } catch {
        lines.push('任务：状态没读出来（不影响上面几行结论）');
      }
      const rows = (out.chats || []).slice(0, 6).map((x) => `  ${x.chatKey}｜${x.rows} 行｜最新 ${x.newest || '—'}｜上次提取 ${x.lastAutoExtractAt ? stamp(x.lastAutoExtractAt) : '从未'}`);
      if (rows.length) lines.push('会话：', ...rows);
      if (out.lastExtractError) lines.push(`上次提取报错：${out.lastExtractError}`);
      lines.push(Number(c.long || 0)
        ? `结论：长期层 ${c.long} 条，注入链路在跑。`
        : `结论：长期层 0 条 —— 现有的 ${c.short || 0} 条短期和 ${c.traits || 0} 条画像都没转上去，要么没一条攒够门槛，要么整理一次都没跑。`);
      lines.push(`目录：${out.dataDir || ''}`);
      state.diagText = lines.join('\n');
      const box = el('diag-out');
      if (box) { box.hidden = false; box.textContent = state.diagText; }
      el('note').textContent = '自检完成';
      toast('自检完成');
    } else if (tool === 'extract-now') {
      // 提取要走一次模型调用，30 秒不够，这里放到 120 秒
      const out = await act('extract-now', {}, { timeout: 120000 });
      if (out && out.ok === false) {
        const msg = String(out.note || out.error || '这次没有可提取的对象');
        el('note').textContent = msg;
        toast(msg, true);
      } else {
        const added = Number(out && out.added) || 0;
        const before = Number(out && out.before && out.before.short) || 0;
        const after = Number(out && out.after && out.after.short) || 0;
        const msg = added
          ? `已提取 ${added} 条短期记忆（${out.chatKey}）：短期池 ${before} → ${after}`
          : `没有值得记的新内容${out && out.chatKey ? `（${out.chatKey}）` : ''}`;
        el('note').textContent = msg;
        toast(msg);
        await load().catch(() => {});
      }
    } else if (tool === 'refresh-names') {
      const chatKey = String(state.activeChat || '');
      if (!/^group:\d+$/.test(chatKey)) { toast('只有群聊有群名片：先在左侧选中一个群', true); return; }
      const out = await act('refresh-names', { chatKey }, { timeout: 30000 });
      if (out && out.ok === false) throw new Error(String(out.error || '没刷成'));
      const updated = Number(out && out.updated) || 0;
      const msg = updated ? `已对齐 ${updated} 个昵称：${(out.changed || []).join('、')}` : '昵称都跟群里一致';
      el('note').textContent = msg;
      toast(msg);
      await load().catch(() => {});
    }
  } catch (error) {
    el('note').textContent = '';
    toast(String(error?.message ?? error), true);
  } finally {
    btn.disabled = false;
    if (title) title.textContent = label;
    if (tool !== 'diag') closeMenus();   // 自检结果要留在菜单里看，别的动作点完就收起
  }
});

el('refresh').addEventListener('click', () => { load().catch((e) => toast(String(e?.message ?? e), true)); });
el('export').addEventListener('click', () => { run('export-snapshot', {}, '长期记忆快照已导出').catch(() => {}); });

// 接走头部同步脚本已经收到的握手；还没有就登记一个等待位，
// 等它收到 panel.init 时回调过来（模块脚本比宿主的单发 init 晚执行时全靠这条）。
if (!adoptHandshake()) {
  (window.__mpHandshakeWaiters || (window.__mpHandshakeWaiters = [])).push(adoptHandshake);
}

// 兜底：3 秒还没收到 panel.init 就提示（不在宿主 iframe 里直接打开时就是这样）
setTimeout(() => {
  if (!state.ready) {
    el('note').textContent = '';
    toast('没有收到宿主握手：请在控制台里打开本面板，而不是直接打开这个文件。', true);
  }
}, 3000);
