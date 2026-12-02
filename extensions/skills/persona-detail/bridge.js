/* 面板握手 + 宿主 RPC 代理（普通同步脚本，须先于 panel.js 执行）
 *
 * 控制台给面板 iframe 套的是 opaque 沙箱（sandbox=allow-scripts，无 same-origin），
 * 页面直接 fetch 会带 Origin:null 被服务端 403。这里把所有 /api/ 请求改成经
 * postMessage 交给宿主窗口，由宿主（真实同源身份、带 token）代为请求。
 *
 * 宿主 → 面板：panel.init { nonce, panel }
 * 面板 → 宿主：api.request { method, path, body, query }，宿主回 JSON-RPC result
 */
(function () {
  var state = { nonce: '', panel: 'persona-detail', ready: false, seq: 0 };
  var waiters = new Map();
  var resolveReady;
  // 直开浏览器（无宿主）时握手永不发生，1.5s 后放行，回退原生 fetch。
  var readyPromise = new Promise(function (resolve) {
    resolveReady = resolve;
    setTimeout(resolve, 1500);
  });

  function send(message) {
    try { parent.postMessage(message, '*'); } catch (e) { /* 宿主未就绪时静默 */ }
  }

  function replyReady(force) {
    if (!state.nonce || (state.ready && !force)) return;
    state.ready = true;
    send({ jsonrpc: '2.0', method: 'panel.ready', meta: { nonce: state.nonce, panel: state.panel } });
    resolveReady();
  }

  window.addEventListener('message', function (event) {
    var m = event && event.data;
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.method === 'panel.init' && !state.nonce) {
      state.nonce = String((m.params && m.params.nonce) || '');
      if (m.params && m.params.panel) state.panel = String(m.params.panel);
      replyReady(true);
      return;
    }
    // 宿主 RPC 回复：按 id 交还等待者
    if (m.id && waiters.has(m.id)) {
      var item = waiters.get(m.id);
      waiters.delete(m.id);
      clearTimeout(item.timer);
      if (m.error) item.reject(new Error((m.error && m.error.message) || '宿主请求失败'));
      else item.resolve(m.result);
      return;
    }
    // 离开面板：无待保存状态，直接回 flushed（flushId 原样带回）
    if (m.method === 'panel.leave') {
      send({ jsonrpc: '2.0', method: 'panel.flushed', params: { flushId: (m.params && m.params.flushId) || null }, meta: { nonce: state.nonce, panel: state.panel } });
    }
  });

  /** 经宿主代理发一条 API 请求。返回解析后的 JSON。 */
  function request(method, path, body, query) {
    var id = 'pd-' + (++state.seq);
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        waiters.delete(id);
        reject(new Error('宿主代理请求超时'));
      }, 20000);
      waiters.set(id, { resolve: resolve, reject: reject, timer: timer });
      // GET/HEAD 绝不能带 body：宿主 ApiClient 把非 undefined 的 body 一律
      // JSON.stringify 后塞进 init.body，null 会变成字符串 "null"，
      // 浏览器直接抛 "Request with GET/HEAD method cannot have body"。
      var verb = String(method || 'GET').toUpperCase();
      var payload = (verb === 'GET' || verb === 'HEAD') ? undefined : (body === undefined ? null : body);
      var params = { method: method, path: path, query: query || {} };
      if (payload !== undefined) params.body = payload;
      send({
        jsonrpc: '2.0',
        id: id,
        method: 'api.request',
        params: params,
        meta: { nonce: state.nonce, panel: state.panel },
      });
    });
  }

  // 300ms 后补发一次 ready：宿主对重复 ready 无害，可救“首次时序没被受理”。
  setTimeout(function () { replyReady(true); }, 300);

  window.__personaBridge = { request: request, ready: function () { return readyPromise; }, get state() { return state; } };
})();
