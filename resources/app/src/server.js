// headless 入口（SPEC §4.6）：
// - 插件来源的未捕获异常只记诊断不退出（与 electron/main.js 同口径）；其余 uncaughtException 打印后 process.exit(1)（交给外层守护重启）
// - SIGINT → await stop() → exit(0)（不创建窗口，控制台用浏览器打开）
import fs from 'node:fs';
import path from 'node:path';
import { createApplication } from './kernel/composition.js';
import { acknowledgeUpdateBoot } from './update/health.js';
import { APP_ROOT, resolveDataDir } from './kernel/env.js';
import { fileURLToPath } from 'node:url';
import {updateLaunchState} from './update/startup.js';

const updateLaunch=updateLaunchState({installRoot:APP_ROOT,appRoot:APP_ROOT});
if(!updateLaunch.allowed){console.error(updateLaunch.reason);process.exit(1);}

// 与 electron/main.js 的 appendBootDiag 同口径：诊断永远不能阻塞启动或退出。
const DIAG_FILE = path.join(resolveDataDir(process.env, APP_ROOT), 'boot-diag.log');
function appendBootDiag(stage, detail = '') {
  const line = `${new Date().toISOString()} ${stage}${detail ? ` ${detail}` : ''}\n`;
  try { fs.appendFileSync(DIAG_FILE, line, 'utf8'); } catch { /* diagnostics must never block shutdown */ }
}

// 与 electron/main.js 的 pluginOrigin() 保持同一份判据：
// 扩展里的后台异步（定时收集、顺手打标签）出错不允许拉着宿主一起死。
function pluginOrigin(reason) {
  const text = `${reason?.stack || ''}\n${reason?.message || reason || ''}`;
  return /extension-cache|\\extensions\\|[\/]extensions[\/]|\\plugins\\|[\/]plugins[\/]|\\skills\\|[\/]skills[\/]/i.test(text);
}

process.on('unhandledRejection', (reason) => {
  // plugin-loader 每次回调收尾都会 controller.abort(new Error('插件回调已结束'))。
  // 插件里可能还有未被回收的后台异步挂在同一个 signal 上，abort 让它 reject 又没人接管——不是致命错误。
  if (reason && reason.message === '插件回调已结束') {
    appendBootDiag('benign-rejection', String(reason.message));
    return;
  }
  if (pluginOrigin(reason)) {
    appendBootDiag('plugin-rejection', String(reason?.stack || reason?.message || reason));
    console.error('[server] 插件异步异常（已忽略，不退出）：', reason);
    return;
  }
  console.error('[server] unhandledRejection：', reason);
});
process.on('uncaughtException', (err) => {
  if (pluginOrigin(err)) {
    appendBootDiag('plugin-rejection', String(err?.stack || err?.message || err));
    console.error('[server] 插件异步异常（已忽略，不退出）：', err);
    return;
  }
  appendBootDiag('uncaught-fatal', String(err?.stack || err?.message || err));
  console.error('[server] uncaughtException：', err);
  process.exit(1); // "半死不活地挂着"最难排查，宁可死得明白（SPEC §4.5 同口径）
});

const kernel = await createApplication({ headless: true, appUpdateRuntime: {
  kind: 'source', installRoot: APP_ROOT, restart: { exe: process.execPath, args: [fileURLToPath(import.meta.url)] },
  shutdown: async commit => {
    try{await kernel.stop();commit();process.exit(0);}
    catch(error){console.error('[server] 更新前退出失败：',error.message);process.exit(1);}
  },
} });

kernel.start().then((port) => {
  acknowledgeUpdateBoot({ appRoot: APP_ROOT });
  console.log(`\n  QQ Agent ${kernel.VERSION} · headless`);
  console.log(`  控制台：http://127.0.0.1:${port}/\n`);

  const shutdown = async (sig) => {
    console.log(`\n[server] 收到 ${sig}，清理退出…`);
    try {
      await kernel.stop();
      process.exit(0);
    } catch (err) {
      console.error('[server] 清理异常：', err);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}).catch((err) => {
  console.error('[server] 启动失败：', err);
  process.exit(1);
});