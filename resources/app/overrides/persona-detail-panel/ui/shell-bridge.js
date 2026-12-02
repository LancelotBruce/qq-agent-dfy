/* 面板握手 + 宿主 RPC 代理（外链脚本，必须有独立文件）
 *
 * ⚠️ 关键约束（踩过的坑）：宿主对 /panels/ 静态页面下发 CSP
 *    `script-src 'self'`（不含 'unsafe-inline'、不给 hash/nonce），
 *    所以面板 HTML 里**不能写内联 <script>**——内联脚本会被浏览器直接拦掉，
 *    结果是壳页脚本一句都不执行、不握手、不转发，内嵌页取不到 nonce 只能回退
 *    裸 fetch，又被 opaque 沙箱的 Origin:null 挡住 → 面板「读取失败」。
 *    任何面板逻辑都必须放在本目录的外链 .js 里。
 *
 * 职责：
 * 1) 与宿主握手（panel.init → panel.ready）；
 * 2) 内嵌页的 api.request 经本层转发给宿主 api，宿主回复再回送内嵌页；
 * 3) 转发 leave/flush 生命周期。
 */
(function () {
  var host = { nonce: '', panel: 'persona-detail', ready: false };
  var inner = document.getElementById('persona-frame');
  var innerReady = false;
  var cachedInit = null;
  var diag = { hostInit: 0, innerReady: 0, fwdReq: 0, fwdReply: 0, last: '' };

  function diagRender() {
    var el = document.getElementById('pd-diag');
    if (!el) return;
    // 平时不挡界面：只有握手未建立或宿主回包里出现错误时才浮出来。
    el.style.display = (diag.hostInit === 0 || diag.err) ? 'block' : 'none';
    el.textContent = 'PD 诊断  宿主init=' + diag.hostInit + ' 内嵌ready=' + diag.innerReady +
      ' 转发请求=' + diag.fwdReq + ' 回包=' + diag.fwdReply + '  nonce=' + (host.nonce ? host.nonce.slice(0, 6) : '—') +
      (diag.last ? '  最近:' + diag.last : '') + (diag.err ? '  错误:' + diag.err.slice(0, 80) : '');
  }

  function postHost(message) {
    message.meta = Object.assign({ nonce: host.nonce, panel: host.panel }, message.meta || {});
    try { parent.postMessage(message, '*'); } catch (e) { /* 宿主未就绪 */ }
  }
  function postInner(message) {
    try { inner.contentWindow && inner.contentWindow.postMessage(message, '*'); } catch (e) {}
  }

  window.addEventListener('message', function (event) {
    var m = event && event.data;
    if (!m || m.jsonrpc !== '2.0') return;

    // —— 来自宿主 ——
    if (event.source === parent) {
      if (m.method === 'panel.init') {
        host.nonce = String((m.params && m.params.nonce) || '');
        if (m.params && m.params.panel) host.panel = String(m.params.panel);
        host.ready = true;
        cachedInit = m; diag.hostInit++; diagRender();
        postHost({ jsonrpc: '2.0', method: 'panel.ready' });
        // 把宿主 init（含 nonce）透传给内嵌页；内嵌脚本若尚未挂载，load 后会补发。
        postInner(m);
        return;
      }
      // 宿主对本层 api.request 的回复：按 id 转回内嵌页
      if (m.id) {
        diag.fwdReply++;
        if (m.error) diag.err = String((m.error && m.error.message) || m.error);
        diagRender(); postInner(m); return;
      }
      // leave / leaveCancelled：转给内嵌页，要求其回 panel.flushed
      if (m.method === 'panel.leave') {
        postInner(m); return;
      }
      return;
    }

    // —— 来自内嵌页 ——
    if (event.source === inner.contentWindow) {
      if (m.method === 'panel.ready') { innerReady = true; diag.innerReady++; diagRender(); return; }
      if (m.method === 'panel.contentReady') {
        // 内嵌页就绪后，壳页代发宿主的 contentReady
        if (host.ready) postHost({ jsonrpc: '2.0', method: 'panel.contentReady' });
        return;
      }
      if (m.method === 'panel.flushed') { postHost(m); return; }
      if (m.method === 'api.request') {
        // 宿主 ApiClient 把「非 undefined 的 body」一律 JSON.stringify 后塞进 fetch，
        // 于是 null 会变成字符串 "null"，GET 直接被浏览器判
        // "Request with GET/HEAD method cannot have body"。内嵌页对 GET 会传 null，
        // 这里统一摘掉，避免整页数据全部读失败。
        var p = m.params || {};
        var hadBody = p.body !== undefined && p.body !== null;
        // GET/HEAD 一律删掉 body 键（内嵌页常传 null，而 null 在宿主里会被
        // JSON.stringify 成 "null"，浏览器随后直接拒绝该 GET 请求）。
        if (/^(GET|HEAD)$/i.test(String(p.method || 'GET'))) delete p.body;
        // 宿主白名单按「不含查询串的路径」匹配，而内嵌页把 ?limit=20 写在 path 里，
        // 会一律被判「未授权的面板 API」。这里把查询串拆进 query 参数，
        // 由宿主 ApiClient 重新拼回 URL。
        var rawPath = String(p.path || '');
        var qi = rawPath.indexOf('?');
        if (qi >= 0) {
          var qs = rawPath.slice(qi + 1);
          p.path = rawPath.slice(0, qi);
          var q = p.query && typeof p.query === 'object' ? p.query : {};
          try {
            new URLSearchParams(qs).forEach(function (v, k) { q[k] = v; });
          } catch (e) {}
          p.query = q;
        }
        diag.last = String(p.method || 'GET') + ' ' + String(p.path || '') + ' body=' + (hadBody ? 'yes' : 'no');
        diag.fwdReq++; diagRender(); postHost(m); return;
      }
    }
  });

  // 内嵌页 load 后补发缓存的 init，弥补“宿主先发、内嵌脚本晚挂”的时序窗口。
  inner.addEventListener('load', function () {
    if (cachedInit) {
      setTimeout(function () { postInner(cachedInit); }, 30);
    }
    setTimeout(function () { if (host.ready) postHost({ jsonrpc: '2.0', method: 'panel.contentReady' }); }, 100);
  });
})();
