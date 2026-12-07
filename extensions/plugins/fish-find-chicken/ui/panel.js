/* 插件工作进度 · 面板客户端
 *
 * 面板 iframe 是 sandbox=allow-scripts（无同源），不能直接 fetch，只能走 postMessage RPC：
 *   宿主 → 面板：panel.init{nonce}
 *   面板 → 宿主：ctx.call{tool,args}（只转发到本插件自己的工具）
 * 数据来自 fish-find-chicken__panel_api：它读 data-v05/plugin-progress/*.json，
 * 把鱼鱼找鸡 / B站视频转发 / 小黑盒转发三个插件的进度合在一起。
 */
const TOOL = 'fish-find-chicken__panel_api';
const PANEL_ID = 'fish-find-chicken-panel';
const EXPECT_MS = 75000; // 单次任务预估时长，仅用于进度条推算

// 已知的进度上报插件；某个插件没写文件就显示「未接入」，而不是凭空少一行
const KNOWN = [
  { id: 'memory-plus', name: '记忆整理', hint: '「记忆」页点整理，或到点自动提取', expectMs: 240000 },
  { id: 'music-link-voice', name: '音乐转发', hint: '贴音乐链接 / 让机器人点歌', expectMs: 30000 },
  { id: 'fish-find-chicken', name: '鱼鱼找鸡', hint: '引用图 + /鱼鱼找鸡', expectMs: 75000 },
  { id: 'bili-video', name: 'B站视频转发', hint: '贴 B 站链接', expectMs: 40000 },
  { id: 'xhh-post', name: '小黑盒转发', hint: '贴小黑盒帖子链接', expectMs: 40000 },
  { id: 'dfy-state', name: '某机器人状态灯', hint: '/状态 查看', expectMs: 0 }
];

const st = { nonce: '', seq: 0, pending: new Map(), timer: null, snap: null, fast: false };

const el = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function nonceOf() {
  return (window.__ffcHandshake && window.__ffcHandshake.nonce) || st.nonce || '';
}

function rpc(method, params, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const nonce = nonceOf();
    if (!nonce) { reject(new Error('还没和宿主握手')); return; }
    const id = `ffc-${++st.seq}`;
    const t = setTimeout(() => { st.pending.delete(id); reject(new Error('调用超时')); }, timeoutMs);
    st.pending.set(id, { resolve, reject, t });
    parent.postMessage({ jsonrpc: '2.0', id, method, params, meta: { nonce, panel: PANEL_ID } }, '*');
  });
}

window.addEventListener('message', (event) => {
  const msg = event && event.data;
  if (!msg || msg.jsonrpc !== '2.0') return;
  if (msg.method === 'panel.init') {
    const p = msg.params || {};
    if (p.nonce) st.nonce = String(p.nonce);
    return;
  }
  const slot = st.pending.get(msg.id);
  if (!slot) return;
  st.pending.delete(msg.id);
  clearTimeout(slot.t);
  if (msg.error) slot.reject(new Error(msg.error.message || '宿主拒绝'));
  else slot.resolve(msg.result ?? msg.data ?? msg);
});

function chatLabel(key) {
  const k = String(key || '');
  const m = /^(group|private):(\d+)$/.exec(k);
  if (!m) return k || '—';
  return m[1] === 'group' ? `群 ${m[2]}` : `私聊 ${m[2]}`;
}
function clock(ms) {
  const d = new Date(Number(ms) || 0);
  const p = (v) => String(v).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function renderSources(snap) {
  const byId = new Map((snap.sources || []).map((s) => [s.id, s]));
  const running = snap.running || [];
  el('sources').innerHTML = KNOWN.map((p) => {
    const src = byId.get(p.id);
    // 状态灯不是任务队列，显示此刻的四项刻度，而不是「空闲 / 运行中」
    if (p.id === 'dfy-state') {
      const led = src && src.state;
      const state = led ? led.stage : '未接入';
      const sub = led ? `${clock(led.at)} 更新${led.inject ? ' · 注入开' : ' · 注入关'}` : p.hint;
      return `<div class="src ${led ? 'src-live' : ''}">
      <div class="src-name">${esc(p.name)}</div>
      <div class="src-state">${esc(state)}</div>
      <div class="src-hint">${esc(sub)}</div>
    </div>`;
    }
    const busy = running.filter((r) => r.plugin === p.id).length;
    const last = src && src.last ? `最近活动 ${clock(src.last)}` : '';
    const state = busy ? `运行中 ${busy}` : '空闲';
    return `<div class="src ${busy ? 'src-busy' : ''}">
      <div class="src-name">${esc(p.name)}</div>
      <div class="src-state">${esc(state)}</div>
      <div class="src-hint">${esc(src ? (last || p.hint) : p.hint)}</div>
    </div>`;
  }).join('');
}

function renderRunning(snap) {
  const list = snap.running || [];
  const badge = el('badge');
  if (!list.length) {
    badge.textContent = '全部空闲';
    badge.className = 'badge idle';
    el('running').innerHTML = '';
    return;
  }
  badge.textContent = `${list.length} 个任务在跑`;
  badge.className = 'badge hot';
  el('running').innerHTML = list.map((job) => {
    const sec = (Number(job.elapsedMs) || 0) / 1000;
    const known = KNOWN.find((k) => k.id === job.plugin);
    const expectMs = (known && known.expectMs) || EXPECT_MS;
    const pct = Math.min(96, (sec * 1000 / expectMs) * 100);
    const names = Object.keys(job.engines || {});
    const engineChips = names.length ? names.map((name) => {
      const info = job.engines[name];
      const cls = info.state === 'fail' ? 'fail' : 'done';
      const label = `${name} ${info.state === 'fail' ? '失败' : `${((info.ms || 0) / 1000).toFixed(1)}s`}`;
      return `<span class="eng ${cls}">${esc(label)}</span>`;
    }).join('') : '';
    return `<section class="card running">
      <div class="run-top">
        <div>
          <div class="run-label">${esc(job.pluginName)} · 正在跑</div>
          <div class="run-chat">${esc(chatLabel(job.chatKey))}</div>
        </div>
        <div class="run-clock">${sec.toFixed(1)}<small>s</small></div>
      </div>
      <div class="bar"><div class="bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
      <div class="run-bottom">
        <span>${esc(job.stage || '进行中')}</span>
        <span class="engines">${engineChips}</span>
      </div>
    </section>`;
  }).join('');
}

function renderHistory(snap) {
  const list = snap.history || [];
  const box = el('history');
  if (!list.length) {
    box.innerHTML = '<div class="empty">还没有任务记录。群里发 <code>/鱼鱼找鸡</code>、贴 B 站链接或小黑盒帖子、贴音乐链接试试。</div>';
    return;
  }
  box.innerHTML = list.map((h) => {
    const out = h.outcome || '—';
    const cls = /已发|已发送|已转发|成功|《|整理完成|记下/.test(out) ? 'ok' : /出错|失败|没有|超长|没发/.test(out) ? 'miss' : 'ok';
    const sec = ((Number(h.elapsedMs) || 0) / 1000).toFixed(1);
    return `<div class="row">
      <span class="t">${clock(h.startedAt)}</span>
      <span class="chat"><b>${esc(h.pluginName)}</b> ${esc(chatLabel(h.chatKey))}</span>
      <span class="dur">${sec}s</span>
      <span class="out ${cls}">${esc(out)}</span>
    </div>`;
  }).join('');
}

function render(snap) {
  st.snap = snap;
  renderSources(snap);
  renderRunning(snap);
  renderHistory(snap);
  const running = (snap.running || []).length;
  el('meta').textContent = running ? `${running} 个任务在跑` : '全部空闲，等指令';
  el('note').textContent = '进度来自各插件自报，重启宿主后历史会清空；开关在插件设置里改。';
}

// 宿主回报可能套一层 { ok, result }，工具返回值也可能被包成 { content }（字符串 JSON）
function unwrap(reply) {
  let v = reply;
  if (v && typeof v === 'object' && 'result' in v) v = v.result;
  if (v && typeof v === 'object' && 'content' in v) v = v.content;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  return v && typeof v === 'object' ? v : null;
}

async function tick() {
  try {
    const res = await rpc('ctx.call', { tool: TOOL, args: {} });
    const snap = unwrap(res);
    if (!snap) throw new Error('插件返回的数据不是对象');
    render(snap);
    st.fast = Boolean((snap.running || []).length);
  } catch (error) {
    el('meta').textContent = `连不上插件：${error.message}`;
  }
  schedule();
}

function schedule() {
  if (st.timer) clearTimeout(st.timer);
  st.timer = setTimeout(tick, st.fast ? 800 : 2500);
}

function boot() {
  el('refresh').addEventListener('click', () => { tick(); });
  tick();
  if (typeof window.__ffcReplyReady === 'function') window.__ffcReplyReady(true);
}

if (nonceOf()) boot();
else {
  window.__ffcWaiters = [boot];
  setTimeout(() => { if (!st.timer) boot(); }, 900);
}
