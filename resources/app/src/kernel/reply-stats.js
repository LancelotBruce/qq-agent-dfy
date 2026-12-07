// 第18条/未完成清单第4项（2026-12-06）：引用诊断事件的消费者。
// send.js 会 emit reply.dropped / reply.corrected，但此前没有任何订阅方，
// bus.emit 在无人 on 时是空转——「引用错对象」这件事数不出来，也无法按天验收。
// 本模块在内核装配处订阅这两个内部事件，累计进程级计数并暴露只读快照给 /api/status。
// 纯内存、无磁盘 IO；重启归零，与 uptimeMs 语义一致。

export function createReplyStats({ bus, log = null }) {
  const state = {
    dropped: 0,
    corrected: 0,
    droppedByReason: Object.create(null),
  };
  const onDropped = (payload) => {
    state.dropped += 1;
    const reason = typeof payload?.reason === 'string' && payload.reason
      ? payload.reason : 'target-not-in-session';
    state.droppedByReason[reason] = (state.droppedByReason[reason] || 0) + 1;
    log?.info?.(`[reply-stats] 引用目标不可用已累计 ${state.dropped} 次（${reason}）`);
  };
  const onCorrected = () => {
    state.corrected += 1;
    log?.info?.(`[reply-stats] 引用目标已纠正已累计 ${state.corrected} 次`);
  };
  const offDropped = bus?.on?.('reply.dropped', onDropped, { internal: true });
  const offCorrected = bus?.on?.('reply.corrected', onCorrected, { internal: true });

  // 返回不可变快照；数值是普通 number，调用方改动不会回写内部状态。
  const snapshot = () => ({
    dropped: state.dropped,
    corrected: state.corrected,
    droppedByReason: { ...state.droppedByReason },
  });
  const dispose = () => { offDropped?.(); offCorrected?.(); };
  return { snapshot, dispose };
}
