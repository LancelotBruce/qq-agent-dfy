let DATA = { entries: [], count: 0, chars: 0, categories: [], file: '' };
let CURRENT = null;

function toast(msg, bad){
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast show' + (bad ? ' bad' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.className = 'toast', 2600);
}

// 控制台内嵌：经宿主 RPC 代理发请求（沙箱内裸 fetch 会被 Origin:null 拦 403）。
// 直接浏览器打开（无宿主）时回退到原生 fetch。
const bridge = window.__personaBridge || null;

async function api(path, opt){
  opt = opt || {};
  const method = (opt.method || 'GET').toUpperCase();
  if (bridge) {
    // 等待壳页透传握手；握手完成前不发裸 fetch（避免启动竞态撞上 403）。
    await bridge.ready();
    if (bridge.state.nonce) {
      const body = opt.body === undefined ? null : (typeof opt.body === 'string' ? JSON.parse(opt.body) : opt.body);
      const result = await bridge.request(method, path, body, {});
      if (result && result.ok === false) throw new Error(result.error || '请求失败');
      return result == null ? {} : result;
    }
  }
  // 直开兜底
  const res = await fetch(path, opt);
  const txt = await res.text();
  let body = null;
  try { body = JSON.parse(txt); } catch { body = { raw: txt }; }
  if (!res.ok) throw new Error(body && body.error ? body.error : ('HTTP ' + res.status));
  return body;
}

async function load(){
  try{
    DATA = await api('/api/persona-detail/entries');
    renderCats();
    renderList();
    document.getElementById('s-count').textContent = DATA.count;
    document.getElementById('s-chars').textContent = DATA.chars;
    document.getElementById('s-cats').textContent = DATA.categories.length;
    document.getElementById('s-file').textContent = DATA.file || '';
    loadQueries();
  }catch(e){
    toast('读取失败：' + e.message, true);
  }
}

async function loadQueries(){
  try{
    const r = await api('/api/persona-detail/queries?limit=20');
    renderQueries(r);
  }catch(e){ toast('借阅记录读取失败：' + e.message, true); }
}

function renderQueries(r){
  const head = document.getElementById('log-head');
  const list = document.getElementById('log-list');
  head.innerHTML = `<div class="hint">共 ${r.total} 次查询，其中 ${r.emptyTotal} 次查空</div>` +
    ((r.topEmpty || []).length
      ? `<div class="hint" style="margin:4px 0 2px">一直查空、可能该补的词：` +
        r.topEmpty.map(x => `<span class="badge" style="margin-right:4px;color:#ffb0b0">${esc(x.query)} ×${x.times}</span>`).join('') + '</div>'
      : '');
  const rows = (r.items || []).map(it => {
    const t = new Date(it.at);
    const hh = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
    const right = it.count
      ? `<span class="hint">${(it.ids || []).map(id => '#' + id).join(' ')}</span>`
      : '<span class="badge" style="color:#ffb0b0">查空</span>';
    return `<div class="bakrow"><span class="hint" style="width:44px">${hh}</span><span class="meta"><b>${esc(it.query)}</b> · ${it.count} 条</span>${right}</div>`;
  }).join('');
  list.innerHTML = rows || '<div class="empty">还没有查询记录</div>';
}

async function runSimulate(){
  const q = String(document.getElementById('sim-q').value || '').trim();
  if (!q) return toast('先写一句要问的话', true);
  try{
    const r = await api('/api/persona-detail/simulate?q=' + encodeURIComponent(q));
    const out = document.getElementById('simout');
    if (!r.count){
      out.innerHTML = `<div class="stagerow"><div class="meta"><div class="t" style="color:#ffb0b0">查不到，模型会搪塞过去</div><div class="x">${esc(r.hint || '')}</div></div></div>`;
      return;
    }
    out.innerHTML = (r.entries || []).map(e => `
      <div class="stagerow">
        <div class="meta">
          <div class="t">#${e.id} ${esc(e.title)} <span class="badge">${esc(e.category || '')}</span>${srcBadge(e.source)}${e.truncated ? ' <span class="badge">已截断</span>' : ''}</div>
          <div class="x">${esc(e.text)}</div>
          ${e.note ? `<div class="x" style="color:#ffb0b0">${esc(e.note)}</div>` : ''}
        </div>
      </div>`).join('') + `<div class="hint" style="margin-top:6px">${esc(r.hint || '')}</div>`;
  }catch(e){ toast('模拟失败：' + e.message, true); }
}

document.getElementById('btn-sim').onclick = runSimulate;
document.getElementById('sim-q').onkeydown = (ev) => { if (ev.key === 'Enter') runSimulate(); };
document.getElementById('btn-log-refresh').onclick = loadQueries;

function renderCats(){
  const sel = document.getElementById('cat');
  const keep = sel.value;
  sel.innerHTML = '<option value="">全部分类</option>' +
    DATA.categories.map(c => `<option value="${c.name}">${c.name}（${c.count}）</option>`).join('');
  sel.value = keep;
  document.getElementById('catlist').innerHTML =
    DATA.categories.map(c => `<option value="${c.name}">`).join('');
}

function renderList(){
  const q = document.getElementById('q').value.trim().toLowerCase();
  const cat = document.getElementById('cat').value;
  let list = DATA.entries.slice();
  if (cat) list = list.filter(e => e.category === cat);
  if (q) list = list.filter(e => (e.title + ' ' + e.text + ' ' + (e.keywords || []).join(' ')).toLowerCase().includes(q));
  const el = document.getElementById('list');
  if (!list.length){ el.innerHTML = '<div class="empty">没有匹配的条目</div>'; return; }
  el.innerHTML = list.map(e => `
    <div class="item ${CURRENT && CURRENT.id === e.id ? 'on' : ''}" data-id="${e.id}">
      <div class="t">#${e.id} ${esc(e.title)}</div>
      <div class="m">${esc(e.category)} · ${(e.text || '').length} 字${e.source ? srcBadge(e.source) : ''}</div>
      <div class="x">${esc(e.text)}</div>
    </div>`).join('');
  [...el.querySelectorAll('.item')].forEach(node => {
    node.onclick = () => selectEntry(node.dataset.id);
  });
}

function esc(s){
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
}

function srcBadge(s){
  const v = String(s || '').trim();
  let k = 'none';
  if (/角色卡|roletext/i.test(v)) k = 'role';
  else if (/聊天|chat/i.test(v)) k = 'chat';
  else if (/主人|owner/i.test(v)) k = 'owner';
  else if (/推断|推测|inferred/i.test(v)) k = 'inf';
  return `<span class="src src-${k}">${esc(v || '未标注')}</span>`;
}

function selectEntry(id){
  const e = DATA.entries.find(x => String(x.id) === String(id));
  if (!e) return;
  CURRENT = e;
  document.getElementById('e-id').textContent = '#' + e.id;
  document.getElementById('e-cat').value = e.category || '';
  document.getElementById('e-title').value = e.title || '';
  document.getElementById('e-text').value = e.text || '';
  document.getElementById('e-kw').value = (e.keywords || []).join(', ');
  document.getElementById('e-src').value = e.source || '';
  document.getElementById('e-meta').textContent = '最后修改：' + (e.at ? new Date(e.at).toLocaleString() : '未知');
  renderList();
}

function clearForm(){
  CURRENT = null;
  document.getElementById('e-id').textContent = '新条目';
  document.getElementById('e-cat').value = '';
  document.getElementById('e-title').value = '';
  document.getElementById('e-text').value = '';
  document.getElementById('e-kw').value = '';
  document.getElementById('e-src').value = '';
  document.getElementById('e-meta').textContent = '';
  renderList();
}

async function save(){
  const title = document.getElementById('e-title').value.trim();
  const text = document.getElementById('e-text').value.trim();
  if (!title) return toast('标题不能为空', true);
  if (!text) return toast('正文不能为空', true);
  const payload = {
    id: CURRENT ? CURRENT.id : undefined,
    category: document.getElementById('e-cat').value.trim() || '人设背景',
    title: title,
    text: text,
    keywords: document.getElementById('e-kw').value,
    source: document.getElementById('e-src').value.trim(),
  };
  try{
    const r = await api('/api/persona-detail/entries', { method:'POST', body: JSON.stringify(payload) });
    toast('已保存 #' + r.id + '（正文 ' + text.length + ' 字）');
    await load();
    selectEntry(r.id);
  }catch(e){ toast('保存失败：' + e.message, true); }
}

async function remove(){
  if (!CURRENT) return toast('先选一条再删', true);
  if (!confirm('删除 #' + CURRENT.id + ' ' + CURRENT.title + '？')) return;
  try{
    await api('/api/persona-detail/delete', { method:'POST', body: JSON.stringify({ id: CURRENT.id }) });
    toast('已删除 #' + CURRENT.id);
    clearForm();
    await load();
  }catch(e){ toast('删除失败：' + e.message, true); }
}

async function runImport(){
  const raw = document.getElementById('im-json').value.trim();
  const out = document.getElementById('im-result');
  if (!raw){ out.textContent = '先粘贴 JSON 数组'; return; }
  let entries;
  try{ entries = JSON.parse(raw); }catch(e){ out.textContent = 'JSON 解析失败：' + e.message; return; }
  if (!Array.isArray(entries)){ out.textContent = '必须是数组'; return; }
  try{
    const r = await api('/api/persona-detail/import', { method:'POST', body: JSON.stringify({ entries, mode: document.getElementById('im-mode').value }) });
    out.textContent = '导入完成：写入 ' + r.added + ' 条' + (r.rejected && r.rejected.length ? '，跳过 ' + r.rejected.length + ' 条（' + r.rejected[0].why + '…）' : '');
    toast('导入 ' + r.added + ' 条');
    await load();
  }catch(e){ out.textContent = '导入失败：' + e.message; }
}

document.getElementById('btn-refresh').onclick = load;
document.getElementById('btn-new').onclick = clearForm;
document.getElementById('btn-save').onclick = save;
document.getElementById('btn-del').onclick = remove;
document.getElementById('q').oninput = renderList;
document.getElementById('cat').onchange = renderList;
document.getElementById('btn-import-toggle').onclick = () => {
  const b = document.getElementById('importbox');
  b.style.display = b.style.display === 'flex' ? 'none' : 'flex';
};
document.getElementById('btn-import-run').onclick = runImport;
document.getElementById('btn-export').onclick = async () => {
  // 内嵌沙箱：经宿主代理取文本后本地落盘；直开浏览器：直接走下载链接。
  if (bridge) await bridge.ready();
  if (bridge && bridge.state.nonce) {
    try {
      const raw = await bridge.request('GET', '/api/persona-detail/export', null, {});
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'store.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) { toast('导出失败：' + e.message, true); }
    return;
  }
  location.href = '/api/persona-detail/export';
};

// ── 备份与回退 ──────────────────────────────────────────────
let BAKE = { persona: [], store: [] };
let bakTab = 'persona';

async function loadBackups(){
  try{
    BAKE = await api('/api/persona-detail/backups');
    document.getElementById('b-persona-n').textContent = BAKE.persona.length;
    document.getElementById('b-store-n').textContent = BAKE.store.length;
    renderBackups();
  }catch(e){ toast('备份列表读取失败：' + e.message, true); }
}

function renderBackups(){
  const list = bakTab === 'persona' ? BAKE.persona : BAKE.store;
  const el = document.getElementById('baklist');
  if (!list.length){ el.innerHTML = '<div class="empty">还没有备份——点上面的「备份当前…」或等整理人设时自动生成</div>'; return; }
  el.innerHTML = list.map(b => {
    const meta = bakTab === 'persona'
      ? ('角色卡 ' + b.roleTextChars + ' 字 · 模板 ' + b.templates + ' 个')
      : (b.count + ' 条 · ' + b.chars + ' 字');
    return `<div class="bakrow">
      <div class="meta"><b>${esc(b.atText || '')}</b> · ${meta}${b.reason ? ' <span class="badge">' + esc(b.reason) + '</span>' : ''}</div>
      <button class="danger" data-restore="${esc(b.file)}">退回</button>
    </div>`;
  }).join('');
  [...el.querySelectorAll('[data-restore]')].forEach(btn => {
    btn.onclick = () => restore(btn.dataset.restore);
  });
}

async function restore(file){
  const isPersona = bakTab === 'persona';
  const tip = isPersona
    ? '退回人设：角色卡正文和模板列表会一起回到这一版，当前版本会先自动备份一份。继续？'
    : '退回档案：整个 store.json 会覆盖成这一版，当前档案会先自动备份一份。继续？';
  if (!confirm(tip)) return;
  try{
    const r = await api('/api/persona-detail/restore', { method:'POST', body: JSON.stringify({ type: isPersona ? 'persona' : 'store', file }) });
    toast('已退回：' + (isPersona ? ('角色卡 ' + r.roleTextChars + ' 字' + (r.templates != null ? '、模板 ' + r.templates + ' 个' : '')) : (r.count + ' 条')));
    await loadBackups();
    if (!isPersona) await load();
  }catch(e){ toast('回退失败：' + e.message, true); }
}

async function makeBackup(type){
  try{
    const r = await api('/api/persona-detail/backups', { method:'POST', body: JSON.stringify({ type, reason: '面板手动备份' }) });
    toast(type === 'persona' ? ('已备份人设：角色卡 ' + r.roleTextChars + ' 字') : ('已备份档案：' + r.count + ' 条'));
    await loadBackups();
  }catch(e){ toast('备份失败：' + e.message, true); }
}

document.getElementById('btn-backup-persona').onclick = () => makeBackup('persona');
document.getElementById('btn-backup-store').onclick = () => makeBackup('store');
[...document.querySelectorAll('.baktabs .tab')].forEach(tab => {
  tab.onclick = () => {
    bakTab = tab.dataset.tab;
    [...document.querySelectorAll('.baktabs .tab')].forEach(t => t.classList.toggle('on', t === tab));
    renderBackups();
  };
});

// ── 待确认队列 ──────────────────────────────────────────────
let STAGE = { count: 0, items: [] };

async function loadStaging(){
  try{
    STAGE = await api('/api/persona-detail/staging');
    document.getElementById('stagebox').style.display = STAGE.count ? 'flex' : 'none';
    renderStaging();
  }catch(e){ toast('待确认列表读取失败：' + e.message, true); }
}

function renderStaging(){
  const el = document.getElementById('stagelist');
  if (!STAGE.count){ el.innerHTML = ''; return; }
  el.innerHTML = STAGE.items.map(it => `
    <div class="stagerow">
      <div class="meta">
        <div class="t">${esc(it.title)} <span class="badge">${esc(it.category || '')}</span>${srcBadge(it.source)}</div>
        <div class="x">${esc(it.text)}</div>
      </div>
      <div class="ops">
        <button class="primary" data-ok="${esc(it.sid)}">入库</button>
        <button class="danger" data-no="${esc(it.sid)}">丢弃</button>
      </div>
    </div>`).join('');
  [...el.querySelectorAll('[data-ok]')].forEach(b => { b.onclick = () => stageAct('accept', [b.dataset.ok]); });
  [...el.querySelectorAll('[data-no]')].forEach(b => { b.onclick = () => stageAct('reject', [b.dataset.no]); });
}

async function stageAct(action, ids){
  try{
    const r = await api('/api/persona-detail/staging', { method:'POST', body: JSON.stringify({ action, ids }) });
    if (action === 'accept'){
      toast('已入库 ' + (r.accepted || 0) + ' 条' + (r.pending ? '，还剩 ' + r.pending + ' 条待确认' : ''));
      await load();
    } else {
      toast('已丢弃 ' + (r.rejected || 0) + ' 条');
    }
    if (r.missing && r.missing.length) toast('有编号已不存在：' + r.missing.join('、') + '，刷新后重新点', true);
    await loadStaging();
  }catch(e){ toast((action === 'accept' ? '入库失败：' : '丢弃失败：') + e.message, true); }
}

document.getElementById('btn-stage-accept-all').onclick = () => {
  if (!STAGE.count) return;
  if (!confirm('把 ' + STAGE.count + ' 条全部写进档案？')) return;
  stageAct('accept');
};
document.getElementById('btn-stage-reject-all').onclick = () => {
  if (!STAGE.count) return;
  if (!confirm('把 ' + STAGE.count + ' 条全部丢弃？')) return;
  stageAct('reject');
};

load();
loadBackups();
loadStaging();
