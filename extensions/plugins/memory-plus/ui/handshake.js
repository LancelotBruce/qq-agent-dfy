/* 握手兜底（同步脚本，最先执行）
 *
 * 宿主只在 iframe load 时**单发一次** panel.init。模块脚本 panel.js 如果晚一步执行，
 * 就永远收不到它 —— 面板会一直停在"加载中"。这里在最早的时刻挂监听：收到 init
 * 立刻回 panel.ready，并把 nonce 存下来给模块脚本接走。
 * 300ms 后再补发一次 ready：宿主对重复的 ready 无害，能救"第一次因时序没被受理"。
 */
(function () {
  var hs = window.__mpHandshake = { nonce: '', panel: 'memory-plus', sent: false, count: 0 };
  window.__mpHandshakeWaiters = [];
  function reply(force) {
    if (!hs.nonce || (hs.sent && !force)) return false;
    try {
      parent.postMessage({ jsonrpc: '2.0', method: 'panel.ready', meta: { nonce: hs.nonce, panel: hs.panel } }, '*');
      hs.sent = true;
      hs.count += 1;
      return true;
    } catch (e) { return false; }
  }
  window.__mpReplyReady = reply;
  function adopt(message) {
    if (!message || message.jsonrpc !== '2.0' || message.method !== 'panel.init') return;
    var params = message.params || {};
    if (params.nonce) hs.nonce = String(params.nonce);
    if (params.panel) hs.panel = String(params.panel);
    reply(false);
    var waiters = window.__mpHandshakeWaiters || [];
    window.__mpHandshakeWaiters = [];
    for (var i = 0; i < waiters.length; i++) { try { waiters[i] && waiters[i](); } catch (e) {} }
  }
  window.addEventListener('message', function (event) { adopt(event && event.data); });
  setTimeout(function () { reply(true); }, 300);
})();
