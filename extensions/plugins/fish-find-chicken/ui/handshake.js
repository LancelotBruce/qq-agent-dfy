/* 握手兜底：宿主只在 iframe load 时单发一次 panel.init，
 * 模块脚本晚一步执行就永远收不到，所以最早在这里挂监听并回 ready。 */
(function () {
  var hs = window.__ffcHandshake = { nonce: '', panel: 'fish-find-chicken-panel', sent: false };
  window.__ffcWaiters = [];
  function reply(force) {
    if (!hs.nonce || (hs.sent && !force)) return false;
    try {
      parent.postMessage({ jsonrpc: '2.0', method: 'panel.ready', meta: { nonce: hs.nonce, panel: hs.panel } }, '*');
      hs.sent = true;
      return true;
    } catch (e) { return false; }
  }
  window.__ffcReplyReady = reply;
  window.addEventListener('message', function (event) {
    var m = event && event.data;
    if (!m || m.jsonrpc !== '2.0' || m.method !== 'panel.init') return;
    var p = m.params || {};
    if (p.nonce) hs.nonce = String(p.nonce);
    if (p.panel) hs.panel = String(p.panel);
    reply(false);
    var list = window.__ffcWaiters || [];
    window.__ffcWaiters = [];
    for (var i = 0; i < list.length; i++) { try { list[i] && list[i](); } catch (e) {} }
  });
  setTimeout(function () { reply(true); }, 300);
})();
