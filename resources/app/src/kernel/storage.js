// 存储：内核仓目录约定 + 插件命名空间 KV。
// 目录布局以 SPEC §12.1 为准（messages/ 而非 archives/——用户已批 A-3：存量兼容优先）。
// M0 只落骨架：目录创建 + 插件命名空间；memory/sessions/messages/stickers/reminders 仓在 M1/M2 实现。
import fs from 'node:fs';
import path from 'node:path';

// SPEC §12.1 data/ 目录树（0.5 必须接住的存量布局）
export const DATA_DIRS = ['logs', 'messages', 'memory', 'sessions', 'stickers', 'plugins'];

export function createStorage({ dataDir, log = console }) {
  fs.mkdirSync(dataDir, { recursive: true });
  for (const d of DATA_DIRS) fs.mkdirSync(path.join(dataDir, d), { recursive: true });

  // 插件命名空间：data/plugins/<id>/（DSH §10.2）。互访必须走能力；卸载默认保留数据。
  function namespace(pluginId) {
    const dir = path.join(dataDir, 'plugins', pluginId);
    const kvFile = path.join(dir, 'kv.json');
    const readKv = () => {
      let raw;
      try {
        raw = fs.readFileSync(kvFile, 'utf8');
      } catch {
        return {}; // 文件不存在 = 空命名空间
      }
      try {
        return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw); // 剥 BOM
      } catch (error) {
        // 损坏时先留证据再隔离：绝不静默当空返回，否则下一次 set() 会把整份 kv 覆盖成只剩新键。
        const bad = `${kvFile}.corrupt-${Date.now()}`;
        try { fs.renameSync(kvFile, bad); } catch { /* 隔离失败也要继续跑，不能让插件因存储不可用而崩 */ }
        log.error?.(`[storage] ${pluginId} kv.json 解析失败（${error.message}），已隔离为 ${path.basename(bad)}`);
        return {};
      }
    };
    return {
      dir,
      ensure() { fs.mkdirSync(dir, { recursive: true }); },
      get(key) { return readKv()[key]; },
      set(key, value) {
        const kv = readKv();
        kv[key] = value;
        fs.mkdirSync(dir, { recursive: true });
        const tmp = kvFile + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(kv, null, 2), 'utf8');
        fs.renameSync(tmp, kvFile); // 原子写
        return value;
      },
      delete(key) {
        const kv = readKv();
        delete kv[key];
        fs.mkdirSync(dir, { recursive: true });
        const tmp = kvFile + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(kv, null, 2), 'utf8');
        fs.renameSync(tmp, kvFile); // 原子写，与 set() 对齐
        return true;
      },
    };
  }

  return {
    dataDir,
    namespace,
    ensureDirs() { for (const d of DATA_DIRS) fs.mkdirSync(path.join(dataDir, d), { recursive: true }); },
  };
}
