// agent-runner：一次运行的工具循环（§6.7）。
// maxRounds 12；工具集过滤唯一口径（excludedTools 可解释）；hooks 五时序；剩余 3 轮催发；
// 媒体 parts 不进 tool 消息（随 user 补发 R-19）；内联工具调用解析；finish 收尾。
import { chatCompletionWithRetry, addUsage, emptyUsage } from './llm.js';
import { isDeepStrictEqual } from 'node:util';
import { rescueUnsentReply } from './reply-rescue.js';
import { parseInlineToolCalls } from './inline-tools.js';
import { leaseReplyProvider } from './reply-provider.js';
import { replyBatchPayload } from './reply-batch.js';
import { planReplyCompletion, hasReplyDecisionProvider, AFFIX_COMPLETION_PROMPT, isDirectTrigger } from './reply-completion.js';
import { captureModelNames } from './model-names.js';
import { buildNameIndex, findUngroundedMentions, buildMentionHint, extractAtMarkers } from './mention-guard.js';
import { detectEmptyActionPromise, buildActionPromiseHint, buildActionPromiseCorrection } from './empty-action-promise.js';
export { parseInlineToolCalls } from './inline-tools.js';

const HOOK_TIMEOUT_MS = 5000; // SPEC §17.1：Skill hook 超时（定时器不可 unref——否则进程静默退出）

// 未完成清单第 10.3 项（2026-12-09）：钩子降级可见化计数。
// 第29条有意降级（发送类工具在指纹失效时剥离钩子后放行）此前只写 warn 日志，
// 没有任何可查询的累计计数，值班台无法观测。这里照 sdk-services.js 的
// fingerprintStale 范式加纯内存计数器：只在原有剥离分支 +1，不改任何控制流。
// 刻意不用 bus.emit（未注册事件会被 bus.js:56 丢弃、零订阅空转）。
// 进程级计数，重启归零，与 /api/status 的 uptimeMs 同语义。
const hookDegradeStats = { eventCount: 0, byTool: Object.create(null) };
// 10.3 ① 面板状态位/一次性提示 + ② 30 分钟后自动重建钩子。
// notice 供值班台展示（文本一次性，重建成功后清空）；rebuild 相关字段与计数同走
// hookDegradeSnapshot() → /api/status.hookDegradeStats，不新增 API 字段（console/routes.js 不动）。
let hookDegradeNotice = null;             // { firstDegradedAt, text }；null = 无待处理降级
let hookDegradeRebuild = null;            // 由 kernel.js 注入：() => Promise<boolean>|boolean
let hookDegradeTimer = null;              // 30 分钟重建定时器（unref，不拖住进程退出）
let hookDegradeRebuilding = false;        // 重建期间防重入
let hookDegradeRebuildAt = null;          // 已排定时器计划重建时刻（ISO），供面板显示
let hookDegradeLastRebuildAt = null;      // 最近一次重建完成时刻（ISO）
const HOOK_REBUILD_DELAY_MS = 30 * 60 * 1000;
const HOOK_REBUILD_TAG = '[runner] 钩子降级自动重建';
/** kernel 装配好插件加载器后注入重建回调；函数本身不属于运行行为，仅登记能力。 */
export function setHookDegradeRebuilder(fn) {
  hookDegradeRebuild = typeof fn === 'function' ? fn : null;
}
function scheduleHookDegradeRebuild(log) {
  if (hookDegradeTimer || typeof hookDegradeRebuild !== 'function') return;
  try {
    hookDegradeRebuildAt = new Date(Date.now() + HOOK_REBUILD_DELAY_MS).toISOString();
    hookDegradeTimer = setTimeout(async () => {
      hookDegradeTimer = null;
      hookDegradeRebuildAt = null;
      if (hookDegradeRebuilding) return;
      hookDegradeRebuilding = true;
      try {
        const ok = await hookDegradeRebuild();
        hookDegradeLastRebuildAt = new Date().toISOString();
        if (ok === false) {
          log.warn?.(`${HOOK_REBUILD_TAG} 重建失败，等待下一次降级事件再触发`);
          hookDegradeNotice = null; // 允许下一次降级事件重新排定时器
          return;
        }
        hookDegradeNotice = null;
        log.warn?.(`${HOOK_REBUILD_TAG} 完成，降级提示已清除`);
      } catch (error) {
        log.error?.(`${HOOK_REBUILD_TAG} 异常：${error?.message ?? error}`);
        hookDegradeNotice = null;
      } finally {
        hookDegradeRebuilding = false;
      }
    }, HOOK_REBUILD_DELAY_MS);
    hookDegradeTimer.unref?.();
  } catch (error) {
    log.error?.(`${HOOK_REBUILD_TAG} 无法设置定时器：${error?.message ?? error}`);
  }
}
export function hookDegradeSnapshot() {
  return { eventCount: hookDegradeStats.eventCount, byTool: { ...hookDegradeStats.byTool },
    notice: hookDegradeNotice ? { ...hookDegradeNotice } : null,
    rebuildAt: hookDegradeRebuildAt,
    lastRebuildAt: hookDegradeLastRebuildAt };
}

function inlineDefinition(call) {
  const value=call?.function??call;
  if(typeof value?.name!=='string'||!value.name.trim())return null;
  try {
    return {name:value.name,arguments:typeof value.arguments==='string'?value.arguments:JSON.stringify(value.args??value.arguments??{})};
  } catch {return null;}
}
function sameInline(a,b) {
  if(a.name!==b.name)return false;
  try{return isDeepStrictEqual(JSON.parse(a.arguments),JSON.parse(b.arguments));}
  catch{return a.arguments===b.arguments;}
}

async function runHooks(hooks, payload, log) {
  const results = [];
  for (const { ownerId, fn, recordError, managesTimeout } of hooks) {
    let timer;
    try {
      const call = Promise.resolve(fn(payload));
      const r = await (managesTimeout ? call : Promise.race([
        call,
        new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), HOOK_TIMEOUT_MS); }),
      ]));
      if (r?.__timeout) { recordError?.(new Error(`hook 超时（${HOOK_TIMEOUT_MS}ms）`)); log.warn?.(`[runner] hook ${ownerId} 超时（${HOOK_TIMEOUT_MS}ms），跳过`); }
      else results.push({ ownerId, result: r });
    } catch (err) {
      log.error?.(`[runner] hook ${ownerId} 异常（不阻断）：${err?.message ?? err}`); // 单个抛错只记日志
    } finally { clearTimeout(timer); }
  }
  return results;
}

let generationSequence=0;

// 12-04 方案 P0-2（2026-12-10）：工具结果进上下文前裁剪。
// 只裁「回灌给模型」的 tool 消息正文；metadata（:600）与 hooks（:602）仍用全文，
// batchResults 也保留全文（:680 的错误熔断靠逐字比对，截断会把不同错误判成同一个）。
// 不落盘：v1 只做裁剪，避免把 dataDir 贯穿进 runAgent；模型需要全文可重新调用工具。
const TOOL_RESULT_MAX_CHARS = 200;
const TOOL_RESULT_MAX_CHARS_WIDE = 2500;
// 这些工具的结果截断后模型会重调，反而更贵，放宽到 2500 字。
// web_fetch 抓取上限 2 万字，只回灌 200 字等于白抓，2026-12-13 并入放宽名单。
// search_images 一次 6 条就是 500–1000 字，砍到 200 只剩前 1–2 个 URL（常是无关图），
// 模型据此判定"图都不对"并反复重搜，2026-12-22 并入放宽名单。
const TOOL_RESULT_WIDE_TOOLS = new Set(['web_search', 'web_fetch', 'search_images', 'read_file', 'read_video', 'get_message_detail']);
// 观测计数（2026-12-10）：裁剪是否真的发生过、省了多少，此前无从判断。
// 进程级、重启归零，与 hookDegradeStats 同语义；calls 计所有进入函数的结果条数，
// clipped 只计真的超过上限的；savedChars 是「原文长度 − 回灌正文长度」的毛值，
// 未扣除尾部标记本身的约 40–50 字，故只用于看量级，不作精确账。
const clipStats = { calls: 0, clipped: 0, savedChars: 0, byTool: Object.create(null), lastClippedAt: 0 };
export function clipToolResult(text, toolName) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  const max = TOOL_RESULT_WIDE_TOOLS.has(toolName) ? TOOL_RESULT_MAX_CHARS_WIDE : TOOL_RESULT_MAX_CHARS;
  clipStats.calls += 1;
  if (s.length <= max) return s;
  let head = s.slice(0, max);
  // 不切半个代理对（emoji / 生僻字），否则 JSON 里会出现半个字符
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  const body = `${head}\n…（已截断：原文 ${s.length} 字，仅前 ${head.length} 字回灌。需要全文请缩小参数或重新调用 ${toolName}）`;
  // 2026-12-21：原文刚过默认上限时（如 send_message / read_forward 约 210–240 字），
  // 保留前 200 字再补尾部截断提示，body 反而比原文更长（实测 −223 / −38 字）。
  // 裁完不更短就不裁，直接回灌原文，统计也只记真正发生的裁剪。
  if (body.length >= s.length) return s;
  clipStats.clipped += 1;
  clipStats.savedChars += s.length - body.length;
  clipStats.lastClippedAt = Date.now();
  const key = String(toolName ?? '-');
  const row = clipStats.byTool[key] ?? (clipStats.byTool[key] = { clipped: 0, savedChars: 0 });
  row.clipped += 1;
  row.savedChars += s.length - body.length;
  return body;
}
/** 面板用快照。进程级，重启归零。 */
export function clipSnapshot() {
  const byTool = {};
  for (const [k, v] of Object.entries(clipStats.byTool)) byTool[k] = { ...v };
  return {
    schema: 1,
    calls: clipStats.calls,
    clipped: clipStats.clipped,
    savedChars: clipStats.savedChars,
    lastClippedAt: clipStats.lastClippedAt,
    byTool,
    maxChars: TOOL_RESULT_MAX_CHARS,
    maxCharsWide: TOOL_RESULT_MAX_CHARS_WIDE,
    wideTools: [...TOOL_RESULT_WIDE_TOOLS],
  };
}

/**
 * 跑一次 agent 循环。
 * @returns { sent, rounds, usage, finishReason, messages, error }
 */
export async function runAgent({
  session, systemPrompt, userPrompt, tools, execContext, toolsFor = null,
  cfg, cfgFor = null, canEndAfterSend = null, log = console, callLLM = null, llmInvoker = null, capabilities = null, components = null, lifecycle = null,
  invokeTool, hooksOf: readHooksOf = () => [], signal = null, onRound = null, onStream = null,
  skipBeforeContext = false, triggerEntries = [],
} = {}) {
  const doCallLLM = callLLM ?? llmInvoker ?? components?.['llm.complete'] ?? chatCompletionWithRetry;
  const parseInlineCalls = components?.['core.tools.parseInline'] ?? parseInlineToolCalls;
  const rescueReply = components?.['core.reply.rescue'] ?? rescueUnsentReply;
  const replyState = {};
  const groundedProvider = capabilities?.providers?.('reply.grounded-select')?.[0]?.provider;
  const replySignal = [signal,execContext?.signal,lifecycle?.signal].filter(Boolean);
  const providerSignal = replySignal.length > 1 ? AbortSignal.any(replySignal) : replySignal[0];
  const selectReply = name => leaseReplyProvider(capabilities,name,{signal:providerSignal,timeoutMs:cfg?.api?.timeoutMs});
  const maxRounds = Math.max(1, Number(cfg?.api?.maxRounds) || 12);
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  const sent = [];
  const usage = session.usage ?? emptyUsage();
  let finishReason = null;
  // 未回复的具体成因：silent 真沉默 / affix-only 只剩情绪标记 / deduped 被复读守卫吞 / max-rounds 轮次耗尽。
  // 与 finishReason 分开存：finishReason 是给人看的文案，面板与统计按字符串匹配，不能塞枚举。
  let noreplyCause = null;
  // 第23条补记（2026-12-06）：dedupedSend 是每轮局部变量，模型撞去重后自己调 finish
  // （A1 send_message 被拦 → A2 finish）时，循环退出那一轮的 dedupedSend 已经是 false，
  // 兜底只看 affix/silent 会把 deduped 盖成 silent。用跨轮标记记住「本会话曾撞过去重」。
  let everDeduped = false;
  // 第4层（2026-12-05）：只补一次「只输出了情绪标记」的该回消息。
  let affixCompletionUsed = false;
  let sawAffixOnly = false, sawPlainText = false;
  let rounds = 0;
  let lastError = null;
  let finished = false;
  let searched = Number(session.webSearchCount) > 0;
  let replyCompletion = null, completionAttempts = 0, deliveryAttempted = false;
  // 请求保持标准 messages；详情需要的 raw/toolCall 只加到落盘快照。
  /** 情绪标记（affinity 插件写入正文末尾的隐藏标记），用于判别「只写了标记没有正文」 */
const AFFIX_ONLY_RE = /\[aff[:：][^\]\n]*\]/gi;
const metadata = new Map();
  // Progress belongs to the trace, never to the model's messages. The pending
  // slot has the same message index as the eventual response/result.
  let operation = null;
  let progress = {phase:'preparing', since:Date.now(), updatedAt:Date.now()};
  function beginOperation(kind, extra = {}) {
    const started = performance.now(), step = { kind, messageIndex: messages.length, startedAt: Date.now(), state: 'running', elapsedMs: 0, ...extra };
    progress = {phase:kind === 'tool' ? 'tool' : 'request', since:step.startedAt, updatedAt:step.startedAt,
      ...(kind === 'tool' ? {name:extra.name} : {requestAttempt:0, lastOutputAt:null})};
    step.progress = {...progress};
    let done = false;
    const finish = state => {
      if (!done) { done = true; step.state = state; step.elapsedMs = Math.max(0, performance.now() - started); signal?.removeEventListener('abort', abort); }
      return step;
    };
    const abort = () => { finish('aborted'); publish(); };
    operation = { step, finish, sample: () => ({ ...step, elapsedMs: done ? step.elapsedMs : Math.max(0, performance.now() - started) }) };
    if (signal?.aborted) finish('aborted'); else signal?.addEventListener('abort', abort, { once: true });
    return operation;
  }
  const allSent = () => {
    const out = [];
    for (const item of [...sent, ...(session.sent ?? []), ...(execContext?.session?.sent ?? [])]) {
      if (!out.some((x) => x === item || (x.msgId != null && item.msgId != null && x.msgId === item.msgId && x.text === item.text))) out.push(item);
    }
    return out;
  };
  const publish = () => onRound?.({ round: rounds, messages: messages.map((m) => ({ ...m, ...metadata.get(m) })), sent: allSent(), usage,
    providerId: session.providerId, provider: session.provider, model: session.model, vendor: session.vendor,
    providerName:session.providerName,modelName:session.modelName,progress:{...progress}, activeStep: operation?.sample() ?? null });
  const updateProgress = (value, broadcast = true) => {
    if (signal?.aborted || operation?.step.state !== 'running') return;
    const at = Date.now();
    progress = {...progress, ...value, since:value.phase && value.phase !== progress.phase ? at : progress.since, updatedAt:at};
    operation.step.progress = {...progress};
    if (broadcast) publish();
  };
  const canceled = () => {
    if (!signal?.aborted) return false;
    lastError = signal.reason ?? Object.assign(new Error('已中止'), { __aborted: true });
    return true;
  };
  let finalizationRequired = false;
  const hooksOf = name => {
    const hooks = readHooksOf(name) ?? [];
    // Remember the exact hooks we will execute, including one registered during
    // generation which unloads itself before the after-batch inspection.
    if (['before-tool','after-tool','after-response'].includes(name) && hooks.length) finalizationRequired = true;
    return hooks;
  };
  const keepFinalizationRound = () => {
    // A selected extension may need its next preflight/response/finish hooks.
    // Latch that requirement before awaits: unloading it mid-run must not turn
    // its unfinished work into permission for the fast path.
    try {
      const current = typeof cfgFor === 'function' ? cfgFor() : cfg;
      finalizationRequired ||= cfg?.chatActive?.enabled === true || current?.chatActive?.enabled === true
        || typeof canEndAfterSend !== 'function' || canEndAfterSend() !== true
        || !!session.activeTopic || !!session.finishReason || hasReplyDecisionProvider(capabilities)
        || rescueReply !== rescueUnsentReply || parseInlineCalls !== parseInlineToolCalls
        || ['reply.local-policy','reply.after-tool-batch'].some(name =>
          capabilities?.providers?.(name)?.some(row => typeof row.provider === 'function'))
        || ['before-tool','after-tool','after-response'].some(name => (hooksOf(name) ?? []).length > 0);
    } catch (error) {
      finalizationRequired = true;
      log.warn?.(`[runner] 无法确认收尾依赖，保留正常结束流程：${error?.message??error}`);
    }
    return finalizationRequired;
  };
  publish();

  // before-context（组装前）——已在调用侧做（系统提示/用户提示已组装），此处只跑一次
  const hookContext = { session, signal, chatKey: execContext?.chatKey ?? session.chatKey, botName: execContext?.botName };
  if (!skipBeforeContext) await runHooks(hooksOf('before-context'), { ...hookContext, messages }, log);
  // before-llm-messages：可原地修改 messages（同一数组引用）
  await runHooks(hooksOf('before-llm-messages'), { ...hookContext, messages }, log);

  let toolDefs = [...(toolsFor ? toolsFor() : tools)];
  // 连续两轮撞上同一句去重时才收尾：只撞一轮很常见（A2 被拦、A3 模型自己换说法或 finish），
  // 提前收尾会掐掉后面本来能发出去的新内容。
  let prevDedupedFps = null;
  // 第28条：同一工具 + 同一错误文本连续两次即熔断。指纹失效、参数非法这类错误模型无法自救，
  // 重试只是把一次故障放大成 12 轮空转（实测 7 个会话烧掉 839,610 token）。
  let lastToolError = null;   // { name, text, times }
  // 第29条：这些工具即使插件钩子失效也照常放行——它们的正确性不依赖插件结论。
  const SEND_TOOLS = new Set(['send_message', 'send_to', 'send_poke', 'finish']);
  // O1 空承诺守卫（2026-12-20）：正文 @了某人却没填 atUserId，OneBot 不产生提醒，对方收不到。
  // 索引只取可信来源——本轮真正说话的人 + 人物关系表；不在表里的名字不管（宁可不拦，不可 @ 错人）。
  const mentionIndex = buildNameIndex(triggerEntries, cfg?.persona?.relations ?? []);
  let mentionBlocksUsed = 0;
  // N23 行动型空承诺守卫（2026-12-21）：模型说“稍等我查/看看”但本轮没调任何实际工具。
  // 每次运行最多纠正一次；只认没有非发送工具调用的普通轮，避免误伤已经查过再总结的回合。
  let actionPromiseBlocks = 0;
  let nonSendToolCalls = 0;
  const degradedHooks = [];   // 本次运行里因指纹失效被剥离的钩子（仅记日志，不阻断）
  // One final protocol correction may exceed the normal budget by one request.
  // Its tool set is restricted and it never opens another general agent loop.
  for (let round = 0; round < maxRounds || replyCompletion; round++) {
    const completing = replyCompletion;
    replyCompletion = null;
    rounds = round + 1;
    // 按需工具加载：tool_search 上一轮加载过的工具，这一轮才进 schema。
    if (toolsFor && !completing) toolDefs = [...toolsFor()];
    if (canceled()) break;
    keepFinalizationRound();

    // 本地策略能力可在工具循环前提前收尾；没有 provider 完全回退原行为。
    const preflight = selectReply('reply.local-policy');
    if (preflight) {
      finalizationRequired = true;
      try {
        const policy = await preflight.invoke({ phase:'preflight', session, messages, round, remaining: maxRounds - round });
        if (policy?.shouldEnd) { finishReason = policy.reason ?? 'local_policy'; break; }
      } catch (err) { log.warn?.(`[runner] reply.local-policy 异常，回退默认循环：${err?.message ?? err}`); }
      finally {preflight.dispose();}
    }
    // 剩余 3 轮且未发言 → 注入催发（否则轮次耗尽想说的话发不出去）
    const remaining = maxRounds - round;
    if (!completing && remaining <= 3 && allSent().length === 0 && round > 0) {
      messages.push({
        role: 'user',
        content: `【系统提醒】还剩 ${remaining} 轮工具调用机会。如果你有话想说，请立刻调用 send_message 发出来；不想说就别调用了。`,
      });
    }

    let res, generationDurationMs, generation;
    try {
      if (canceled()) break;
      const tracksRequests = doCallLLM === chatCompletionWithRetry;
      let requests = 0;
      if (!tracksRequests) usage.calls += 1; // 注入调用仍按一次逻辑请求兼容；内置链按实际 HTTP 尝试计费。
      let streamAttempt=0;
      const streamKey=`${session.id}:${Date.now()}:${++generationSequence}`;
      generation = beginOperation('generation',{streamId:`${streamKey}:0`,streamAttempt:0,revision:0,content:'',reasoning:''});publish();
      if (canceled()) break;
      res = await doCallLLM({ messages, tools: completing?.tools ?? toolDefs,
        ...(completing ? { toolChoice: 'required' } : {}),
        ...(completing?.api ? {overrides:completing.api, keepFallback:true} : {}),
        cfg, signal,sessionId:session.chatKey||session.id, capabilities, log, components, lifecycle, onRequest: () => {
        if (tracksRequests || requests > 0) usage.calls += 1;
        requests++;
        updateProgress({requestAttempt:requests}, false);
        publish();
      }, onProgress: value => {
        updateProgress(value);
      }, onDelta: delta => {
        if(signal?.aborted||generation.step.state!=='running')return;
        const step=generation.step;
        if(delta.reset){step.streamId=`${streamKey}:${++streamAttempt}`;step.streamAttempt=streamAttempt;step.revision=0;step.content='';step.reasoning='';updateProgress({phase:'request',lastOutputAt:null},false);}
        if(delta.reasoning||delta.content||delta.toolCalls)updateProgress({phase:delta.toolCalls?'tool-arguments':delta.content?'responding':'thinking',lastOutputAt:Date.now()},false);
        const fromRevision=step.revision;
        step.content+=String(delta.content||'');step.reasoning+=String(delta.reasoning||'');step.revision++;
        const sample=generation.sample();
        if(onStream)onStream({step:sample,delta:{reset:!!delta.reset,content:String(delta.content||''),reasoning:String(delta.reasoning||''),fromRevision,revision:step.revision}});
        else publish();
      } }, completing ? 0 : 2);
      generationDurationMs = generation.finish('completed').elapsedMs;publish();
    } catch (err) {
      generation?.finish(signal?.aborted ? 'aborted' : 'error');publish();
      lastError = err;
      break;
    }
    if (res.usage) addUsage(usage, res.usage);
    for (const [key, value] of Object.entries(res.extraUsage ?? {})) {
      const n = Number(value);
      if (!Number.isFinite(n) || !n) continue;
      usage.extra ??= {};
      usage.extra[key] = (Number(usage.extra[key]) || 0) + n;
    }
    session.model = res._usedModel ?? res.model ?? session.model;
    session.vendor = res._usedApi?.baseUrl ?? session.vendor; // 渠道与模型同源（成本报表）
    session.providerId = res._usedApi?.provider ?? cfg?.api?.provider ?? '';
    session.provider = session.providerId;
    Object.assign(session,captureModelNames({providerId:session.providerId,model:session.model},cfg));
    session.reasoning = res.reasoning ?? session.reasoning;
    const raw = res.raw ?? (res.usage ? { usage: res.usage } : undefined);
    const recordResponse = (message = res.message ?? {}) => {
      // Tool/inline/rescue paths replace content and tool_calls. Keep the final
      // reasoning for both the trace and providers that require it next round.
      const reasoning = res.message?.reasoning_content ?? res.reasoning;
      const entry = { role: 'assistant', ...(typeof reasoning === 'string' ? { reasoning_content: reasoning } : {}), ...message };
      messages.push(entry);
      metadata.set(entry, { ...(raw ? { raw } : {}), generationDurationMs, generationStartedAt: generation.step.startedAt, generationState: generation.step.state });
      if (completing) metadata.set(entry, {...metadata.get(entry), replyCompletion: true});
      if (operation === generation) operation = null;
      return entry;
    };
    if (canceled()) {
      recordResponse();
      break;
    }

    // 第3层修正（2026-12-05）：llm.js:543-547 的 res.raw 与 res.message 是同一对象引用，
    // affinity 的 after-response 会就地删掉 [aff:xx]（plugins/affinity/index.js:941），
    // 删完 raw.choices[0].message.content 也一起变空——事后看 raw 分辨不出「只写了标记」。
    // 所以在钩子之前先留一份模型原文，供最终的 noreplyCause 判定与第4层补发使用。
    const preHookReplyBody = typeof res.message?.content === 'string' ? res.message.content : '';
    if (preHookReplyBody.trim()) {
      if (preHookReplyBody.replace(AFFIX_ONLY_RE, '').trim()) sawPlainText = true;
      else sawAffixOnly = true;
    }
    await runHooks(hooksOf('after-response'), { ...hookContext, response: res }, log);
    if (canceled()) { recordResponse(); break; }

    const msg = res.message ?? {};
    const originalReplyBody = typeof msg.content==='string'?msg.content:'';
    // Remember the selected decision boundary before any async provider can be
    // removed. Unloading a vetoing provider must not enable a fallback send.
    const externalReplyDecision = hasReplyDecisionProvider(capabilities);
    finalizationRequired ||= externalReplyDecision;
    let toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    let rescueGuard = null;
    let rescueLease = null;
    let inlineLease = null;
    let inlineGuard = null;
    try {
    // 内联工具调用（模型把调用写成文本）→ 改写 assistant 条目为 tool_calls 形态
    if (toolCalls.length === 0 && typeof msg.content === 'string') {
      let inline = null;
      inlineLease = selectReply('reply.inline-calls');
      if (inlineLease) {
        finalizationRequired = true;
        try { inline = await inlineLease.invoke({ text: msg.content, response: res, session }); } catch (err) { log.warn?.(`[runner] reply.inline-calls 异常，回退内置解析：${err?.message ?? err}`); }
      }
      const contributed = Array.isArray(inline) || (inline && Array.isArray(inline.calls));
      if (contributed) inlineGuard=inlineLease.valid;
      else {inlineLease?.dispose();inlineLease=null;}
      if (inline && !Array.isArray(inline) && Array.isArray(inline.calls)) {
        // Old reply providers contribute {calls:[{name,args}]}; preserve the
        // selected core parser and merge only their additional definitions.
        const combined=(parseInlineCalls(msg.content)??[]).map(inlineDefinition).filter(Boolean);
        for(const call of inline.calls){const next=inlineDefinition(call);if(next&&!combined.some(old=>sameInline(old,next)))combined.push(next);}
        inline=combined;
      } else if (!Array.isArray(inline)) inline = parseInlineCalls(msg.content);
      inline=(Array.isArray(inline)?inline:[]).map(inlineDefinition).filter(Boolean);
      if (inline.length > 0) {
        toolCalls = inline.map((c, i) => ({ id: `inline_${round}_${i}`, type: 'function', function: c }));
        log.warn?.(`[runner] 从文本中解析出 ${inline.length} 个内联工具调用`);
      }
    }

    if (toolCalls.length === 0) {
      // A scheduled check is not an unanswered user request. Plain prose may
      // be the model choosing not to disturb someone: do not salvage it into
      // a send or spend another round nudging the model to deliver a reply.
      if(session.proactive===true){
        recordResponse({content:msg.content??''});
        finishReason=allSent().length||res.finishReason&&res.finishReason!=='stop'?(res.finishReason??'stop'):'模型决定保持安静';
        break;
      }
      // grounded-select：让外部 reply-rescue/provider 记录候选草稿或重置候选；
      // 没有 provider 时完全回退原始响应，不影响默认行为。
      if (typeof groundedProvider === 'function') {
        try {
          const decision = await groundedProvider({ response: res, content: msg.content ?? '', session, messages });
          if (decision?.reset === true) session.replyDrafts = [];
          if (decision?.remember) { session.replyDrafts = session.replyDrafts ?? []; session.replyDrafts.push(String(decision.remember).slice(0, 400)); }
          if (decision?.content) msg.content = String(decision.content);
        } catch (err) { log.warn?.(`[runner] reply.grounded-select 异常，回退原文：${err?.message ?? err}`); }
      }
      if (canceled()) { recordResponse(msg); break; }
      // N23：纯文本回合只说了“稍等我查一下/让我看看”，却没有任何工具调用——
      // 不要进入发送协议纠正把它发出去，先给一轮机会实际调工具或如实说做不到。
      if (!completing && actionPromiseBlocks < 1 && nonSendToolCalls === 0) {
        try {
          const promiseHit = detectEmptyActionPromise(msg.content ?? '');
          if (promiseHit.detected) {
            actionPromiseBlocks += 1;
            recordResponse({ content: msg.content ?? '' });
            messages.push({ role: 'user', content: buildActionPromiseCorrection(promiseHit) });
            log.warn?.(`[runner] ${session?.id ?? ''} 拦截行动空承诺（纯文本）：${promiseHit.evidence}；要求先调工具或如实拒绝`);
            publish();
            continue;
          }
        } catch (error) {
          log.warn?.(`[runner] 行动空承诺检测异常，按普通正文处理：${error?.message ?? error}`);
        }
      }
      let rescued;
      try {
        const trigger=typeof session.triggerText==='string'?session.triggerText:(Array.isArray(session.trigger)?session.trigger:[]).map(item=>String(item?.text??'')).join('\n').slice(0,400);
        if(originalReplyBody.trim())rescued=await rescueReply({text:originalReplyBody,trigger,sent:allSent(),api:res._usedApi??cfg?.api,
          capabilities,signal,state:replyState,timeoutMs:cfg?.api?.timeoutMs,log});
        rescueLease=rescued;
        const proposed=Array.isArray(rescued?.calls)?rescued.calls.map(inlineDefinition).filter(Boolean):[];
        if(typeof rescued?.valid==='function'&&rescued.valid()&&proposed.length&&proposed.every(call=>call.name==='send_message')){
          rescueGuard=rescued.valid;
          toolCalls=proposed.map((definition,index)=>({id:`rescue_${round}_${index}`,type:'function',function:definition}));
        }
      } catch(error) {log.warn?.(`[runner] reply rescue 失败，保留未发送正文：${error?.message??error}`);}
      if (canceled()) { recordResponse(msg); break; }
      if(!toolCalls.length){
        recordResponse({ content: msg.content ?? '' });
        // 第4层（2026-12-05）：模型把「附在正文末尾的情绪标记」当成整条回复，
        // affinity 钩子剥掉后正文为空，于是被「空正文=决定沉默」的规则当成主动沉默。
        // 只在直呼类上下文里补一次；随机插话/未触发一律不补（用户 2026-12-05 指令）。
        if (!affixCompletionUsed && completionAttempts === 0 && !deliveryAttempted
          && !allSent().length && !sawPlainText && sawAffixOnly
          && isDirectTrigger(session.contextReason)) {
          const affixTools = toolDefs.filter(tool => tool?.type === 'function'
            && ['send_message', 'finish'].includes(tool.function?.name));
          if (affixTools.some(t => t.function.name === 'send_message')
            && affixTools.some(t => t.function.name === 'finish')) {
            affixCompletionUsed = true;
            completionAttempts += 1;
            replyCompletion = { tools: affixTools, prompt: AFFIX_COMPLETION_PROMPT };
            if (res._usedApi) replyCompletion.api = { ...res._usedApi };
            messages.push({ role: 'user', content: AFFIX_COMPLETION_PROMPT });
            log.warn?.(`[runner] 只输出了情绪标记没有正文，进行第 ${completionAttempts} 次发送协议纠正（补该回的回复）`);
            publish();
            continue;
          }
        }
        replyCompletion = planReplyCompletion({text:originalReplyBody,finishReason:res.finishReason,
          tools:toolDefs,sent:allSent(),attempted:affixCompletionUsed||completionAttempts>=2,deliveryAttempted,capabilities,
          defaultRescue:rescueReply===rescueUnsentReply&&!externalReplyDecision,signal});
        if (replyCompletion) {
          // Continue with the already successful model/credential binding, not
          // another pass through unrelated fallback candidates. Never trace it.
          if (res._usedApi) replyCompletion.api = {...res._usedApi};
          completionAttempts += 1;
          messages.push({role:'user',content:replyCompletion.prompt});
          log.warn?.(`[runner] 正文未调用发送工具，进行第 ${completionAttempts} 次发送协议纠正（强制工具）`);
          publish();
          continue;
        }
        finishReason = completing ? `有正文但未调用发送工具（已纠正${completionAttempts}次）` : res.finishReason ?? 'stop';
        break;
      }
    }

    const assistant=recordResponse({ content: rescueGuard?null:msg.content??'', tool_calls: toolCalls });
    if(rescueGuard)metadata.set(assistant,{...metadata.get(assistant),rescued:true});
    publish();
    const mediaParts = []; // 媒体 parts 不进 tool 消息（R-19）
    const beforeSent = allSent().length, batchResults = [];
    let completionSendAttempted = false, endAfterBatch = false, batchOk = true, dedupedSend = false;
    const batchDedupedFps = [];
    // 同一批里已经把查询/看图等工具排上了，就不能把同批的“稍等”当空头承诺拦掉。
    const batchHasNonSendTool = toolCalls.some((tc) => !SEND_TOOLS.has(tc.function?.name));
    for (const tc of toolCalls) {
      if (canceled()) break;
      const name = tc.function?.name;
      // An uncertain prior delivery must not be retried merely because the model
      // later wrote a draft. SendQueue/transport errors use their normal policy.
      if (typeof name === 'string' && name.startsWith('send_')) deliveryAttempted = true;
      let completionBlock = null;
      if (completing) {
        if (!completing.tools.some(tool => tool.function.name === name)) completionBlock = '回复纠正只允许 send_message 或 finish';
        else if (name === 'send_message') {
          if (completionSendAttempted) completionBlock = '回复纠正只允许一次发送调用，多条消息请使用数组';
          completionSendAttempted = true;
        }
      }
      if (name === 'web_search' || name === 'web_fetch') { searched=true;session.webSearchCount=(Number(session.webSearchCount)||0)+1; }
      let args = {}, argumentError = null;
      try {
        args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('not an argument object');
      } catch {
        args = {};
        argumentError = '工具参数必须是有效的 JSON 对象，请按工具定义重新调用；不要把整个参数对象转成字符串';
      }
      const sentBeforeTool = allSent();
      const toolOperation = beginOperation('tool', { name, args });
      try { publish(); } catch (error) { toolOperation.finish('error');throw error; }
      // before-tool（可否决）
      let blocked = null;
      for (const { ownerId, fn, recordError, managesTimeout } of argumentError ? [] : hooksOf('before-tool')) {
        let timer;
        try {
          const call = Promise.resolve(fn({ ...hookContext, toolName: name, argsRaw: tc.function?.arguments }));
          const v = await (managesTimeout ? call : Promise.race([
            call,
            new Promise((r) => { timer = setTimeout(() => { recordError?.(new Error(`before-tool 超时（${HOOK_TIMEOUT_MS}ms）`)); r(null); }, HOOK_TIMEOUT_MS); }),
          ]));
          if (v && v.block) { blocked = v; break; }
          void ownerId;
        } catch (err) {
          const hookMsg = String(err?.message ?? err);
          // 与 tools.js 的 tool.guard 一致：指纹失效时钩子已不能有效否决，放行即等于让 send_message 裸奔。
          if (hookMsg.includes('指纹已失效')) {
            // 第29条：发送类工具不依赖插件钩子的结论，钩子失效时放行比全拦更安全——
            // 全拦的后果是机器人一句话都说不出去，且没有任何自愈路径（沿用旧实例永久失效）。
            if (SEND_TOOLS.has(name)) {
              hookDegradeStats.eventCount += 1;
              hookDegradeStats.byTool[name] = (hookDegradeStats.byTool[name] ?? 0) + 1;
              degradedHooks.push(String(hookMsg).slice(0, 120));
              // 10.3 ① 一次性提示：仅在第一次降级时生成，重建成功后清空；后续降级不重复刷提示。
              if (!hookDegradeNotice) {
                hookDegradeNotice = {
                  firstDegradedAt: new Date().toISOString(),
                  text: '检测到插件钩子指纹失效，发送类工具已剥离钩子放行；系统将在约30分钟后自动重建插件钩子，期间请勿关闭宿主。',
                };
                log.warn?.(`${HOOK_REBUILD_TAG} 降级提示已置位（${name}）`);
              }
              // 10.3 ② 30 分钟后自动重建；同一降级窗口只排一次定时器。
              scheduleHookDegradeRebuild(log);
              log.warn?.(`[runner] before-tool hook 指纹失效，${name} 剥离该钩子后放行（插件降级，建议重启）：${hookMsg}`);
              continue;
            }
            log.warn?.(`[runner] before-tool hook 指纹失效，按 fail-closed 拒绝 ${name}：${hookMsg}`);
            blocked = { block: true, reason: '插件钩子指纹已失效（疑似热重载窗口），本次调用未执行' };
            break;
          }
          log.error?.(`[runner] before-tool hook 异常：${err?.message}`);
        }
        finally { clearTimeout(timer); }
      }
      // 模型偶发用 `[at:号]` 这种代码里不存在的伪语法（2026-12-20 实测 1 例）。
      // 号是明确的，直接认它，别让它重写；同时把伪语法从正文剥掉，否则群里会看到一串方括号数字。
      if (!completing && !argumentError && name === 'send_message'
          && (args.atUserId == null || String(args.atUserId).trim() === '')) {
        try {
          const markers = extractAtMarkers(args.messages ?? args.texts ?? args.text ?? args.message);
          if (markers.ids.length === 1) {
            args.atUserId = markers.ids[0];
            if (Array.isArray(args.messages)) args.messages = markers.texts;
            else if (args.messages != null) args.messages = markers.texts;
            else if (args.texts != null) args.texts = markers.texts;
            log.warn?.(`[runner] ${session?.id ?? ''} 正文含伪语法 [at:${markers.ids[0]}]，已转为 atUserId 并从正文剥离`);
          }
        } catch (error) {
          log.warn?.(`[runner] at 标记解析异常，按原样发送：${error?.message ?? error}`);
        }
      }
      // O1 空承诺守卫：只在普通轮拦一次。第二次一律放行——宁可少一个 @，也不能把已经写好的话吞掉。
      // completing（回复纠正）阶段不拦：那一轮只允许 send_message/finish，拦了就只剩沉默。
      let mentionBlock = null;
      if (!completing && !argumentError && !blocked && name === 'send_message'
          && mentionIndex.size > 0 && mentionBlocksUsed < 1) {
        const atRaw = args.atUserId;
        if (atRaw == null || String(atRaw).trim() === '') {
          try {
            const texts = args.messages ?? args.texts ?? args.text ?? args.message;
            const hits = findUngroundedMentions(texts, atRaw, mentionIndex);
            if (hits.length) {
              mentionBlocksUsed += 1;
              mentionBlock = buildMentionHint(hits);
              log.warn?.(`[runner] ${session?.id ?? ''} 正文 @了 ${hits.map((h) => h.name).join('、')} 但没填 atUserId，拦下本次发送并回填提示`);
            }
          } catch (error) {
            log.warn?.(`[runner] 空承诺守卫检测异常，放行本次发送：${error?.message ?? error}`);
          }
        }
      }
      // N23 行动型空承诺守卫：模型说“稍等我查/看看”却没调任何查询、看图、画图类工具。
      // 拦下这次发送，让它先真正调工具；每轮运行最多拦一次，第二次放行避免吞话。
      let promiseBlock = null;
      if (!completing && !argumentError && !blocked && !mentionBlock && name === 'send_message'
          && actionPromiseBlocks < 1 && nonSendToolCalls === 0 && !batchHasNonSendTool) {
        try {
          const texts = args.messages ?? args.texts ?? args.text ?? args.message;
          const promiseHit = detectEmptyActionPromise(texts);
          if (promiseHit.detected) {
            actionPromiseBlocks += 1;
            promiseBlock = buildActionPromiseHint(promiseHit);
            log.warn?.(`[runner] ${session?.id ?? ''} 拦截行动空承诺（发送）：${promiseHit.evidence}；本轮未调用查询/看图等工具`);
          }
        } catch (error) {
          log.warn?.(`[runner] 行动空承诺检测异常，放行本次发送：${error?.message ?? error}`);
        }
      }
      let resultText;
      let toolOk = false;
      let endTurnRequested = false;
      let rescueCurrent=true;
      const proposalGuard = inlineGuard ?? rescueGuard;
      const proposalLease = inlineLease ?? rescueLease;
      try {if(proposalGuard)rescueCurrent=proposalGuard()===true;}catch{rescueCurrent=false;}
      if (argumentError) {
        resultText = `错误：${argumentError}`;
      } else if (completionBlock) {
        resultText = `错误：${completionBlock}`;
      } else if (mentionBlock) {
        // 不执行 invokeTool：这条根本没发出去，模型看到提示后带上 atUserId 重调。
        resultText = mentionBlock;
      } else if (promiseBlock) {
        // 不执行 invokeTool：空头承诺没发出去，模型看到提示后先调工具或如实拒绝。
        resultText = promiseBlock;
      } else if (blocked) {
        resultText = `错误：${blocked.reason ?? '该工具调用被插件否决'}`;
      } else if(!rescueCurrent) {
        resultText = '错误：回复提供者已变更，未执行这次发送';
      } else {
        try {
          if (canceled()) break;
          if (!SEND_TOOLS.has(name)) nonSendToolCalls += 1;
          const toolContext = proposalGuard && proposalLease?.signal
            ? {...execContext,signal:AbortSignal.any([signal,execContext?.signal,proposalLease.signal].filter(Boolean))}
            : execContext;
          let r = await invokeTool(name, args, toolContext);
          // 外层壳上的 dedupedFps 在下面解包时会被丢掉，先留好；它是判断「连续撞同一句」的唯一依据。
          const rawDedupedFps = Array.isArray(r?.dedupedFps) ? r.dedupedFps : (Array.isArray(r?.result?.dedupedFps) ? r.result.dedupedFps : null);
          // registry 包一层执行结果；捆绑工具自身也有业务 ok/result，兼容直接注入调用。
          if (r?.ok && r.result && typeof r.result === 'object' && typeof r.result.ok === 'boolean') r = r.result;
          const toolSent = r?.sent ?? r?.result?.sent;
          for (const item of Array.isArray(toolSent) ? toolSent : []) {
            if (!sent.some((x) => x === item || (x.msgId != null && item.msgId != null && x.msgId === item.msgId && x.text === item.text))) sent.push(item);
          }
          // Already-returned ToolResult media stays outside text on failures too;
          // collection adds no media/network operation or permission bypass.
          if (Array.isArray(r.mediaParts) && r.mediaParts.length > 0) mediaParts.push(...r.mediaParts);
          if (r.ok) {
            toolOk = true;
            // 发送守卫判为重复内容：本轮不会再发出去，继续纠只会反复撞墙。
            if (name === 'send_message' && (r.deduped === true || r.result?.deduped === true)) {
              dedupedSend = true;
              everDeduped = true;
              if (rawDedupedFps?.length) batchDedupedFps.push(...rawDedupedFps);
            }
            endTurnRequested = name === 'send_message' && (r.result?.endTurn === true || r.endTurn === true);
            // 业务对象也可直接返回 {ok:true,text:...}，不能将其压成空的成功标记。
            // mediaParts 独立补发到 user 消息，不混入 tool 文本。
            const { mediaParts: omittedMedia, ...business } = r;
            const value = Object.hasOwn(r, 'result') ? r.result : business;
            resultText = typeof value === 'string' ? value : JSON.stringify(value);
            if (name === 'finish') {
              finishReason = session.finishReason ?? args.reason ?? args.summary ?? 'finish';
              finished = true;
            }
          } else {
            resultText = `错误：${r.error ?? '执行失败'}`;
          }
        } catch (err) {
          resultText = `错误：${err?.message ?? err}`;
        }
      }
      const entry = { role: 'tool', tool_call_id: tc.id, content: clipToolResult(resultText, name) };
      messages.push(entry);
      batchResults.push({...entry,content:resultText,name,isError:!toolOk});
      const timing = toolOperation.finish(toolOk ? 'completed' : 'error');
      const toolSent = allSent().filter(item => !sentBeforeTool.some(old => old === item || (old.msgId != null && item.msgId != null && old.msgId === item.msgId && old.text === item.text)));
      if (!toolOk) batchOk = false;
      if (endTurnRequested && toolSent.length > 0) endAfterBatch = true;
      metadata.set(entry, { toolCall: { name, args, result: resultText, ok: toolOk, sent: toolSent, durationMs: timing.elapsedMs, startedAt: timing.startedAt, state: timing.state } });
      if (operation === toolOperation) operation = null;
      publish(); // 已发的部分消息立即回写，后续错误不得自动复读
      await runHooks(hooksOf('after-tool'), { ...hookContext, toolName: name, argsRaw: tc.function?.arguments, result: resultText }, log);
      if (canceled() || finished) break;
    }
    if (finished || lastError) break;
    // 媒体 parts 随 user 消息补发（tool 消息只带文本——多数端点不接受 media in tool）
    if (mediaParts.length > 0) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: `[系统：以下是工具返回的 ${mediaParts.length} 个媒体，请直接"看"了回应]` },
          ...mediaParts,
        ],
      });
    }
    publish();
    keepFinalizationRound();
    if (!canceled()) {
      const afterBatch = selectReply('reply.after-tool-batch');
      if (afterBatch) try {
        finalizationRequired = true;
        const policy = await afterBatch.invoke(replyBatchPayload({api:res._usedApi??cfg?.api,
          entries:triggerEntries,calls:toolCalls,results:batchResults,beforeSent,allSent:allSent(),searched,
          session,round,remaining:maxRounds-round-1}));
        if (policy?.shouldEnd) {finishReason=policy.reason??'local_policy_batch';break;}
      } catch (err) {log.warn?.(`[runner] reply.after-tool-batch 异常，回退默认收尾策略：${err?.message??err}`);}
      finally {afterBatch.dispose();}
    }
    // Only the sending tool's acknowledged, explicit completion can omit the
    // next model round. Finish the entire batch first; results from other tools
    // (including plain-text queries) must still reach the agent. Other tools
    // cannot claim this shortcut, even if the model marked the send as final.
    const needsFinalization = keepFinalizationRound();
    if (dedupedSend) {
      // 只撞一次去重很常见：A2 被拦、A3 模型自己换说法或调 finish，实测 17 例里 10 例这样自愈。
      // 真正坏掉的是连续两轮撞同一句——第二层守卫窗口 15 分钟，同一句话在窗口内再发必然还被拦，
      // 继续轮只会在原地转圈（实测 3 例跑满 12 轮、白烧 30+ 次调用）。只有「本轮一条新的都没发出去」
      // 才算卡住：某一轮既发了新内容又顺手撞了去重，说明它还在往前走，不能计数。
      const sentNothingNew = allSent().length === beforeSent;
      const sameAsLast = sentNothingNew && prevDedupedFps && batchDedupedFps.length
        && batchDedupedFps.length === prevDedupedFps.length
        && batchDedupedFps.every((fp) => prevDedupedFps.includes(fp));
      if (sameAsLast) {
        finishReason = allSent().length === 0
          ? '内容与近期发言重复，已拦下'
          : '后续内容与刚发过的重复，已停止续写';
        if (allSent().length === 0) noreplyCause = 'deduped';
        log.info?.(`[runner] ${session?.id ?? ''} 连续两轮撞同一句去重，停止续写（已发出 ${allSent().length} 条）`);
        break;
      }
      if (sentNothingNew) {
        if (batchDedupedFps.length) prevDedupedFps = [...batchDedupedFps];
        else if (allSent().length === 0) {
          // 拿不到指纹（老 SDK 直接调 sendTextBatch）时退回原判断：一条都没发出去，沉默是正确结果。
          finishReason = '内容与近期发言重复，已拦下';
          noreplyCause = 'deduped';
          break;
        } else prevDedupedFps = null;
      } else {
        prevDedupedFps = null;
      }
    } else {
      prevDedupedFps = null;
    }
    if (endAfterBatch && batchOk && batchResults.every(row => row.name === 'send_message')
      && mediaParts.length === 0 && !canceled() && !needsFinalization) {
      finishReason = '已发送并结束本轮';
      break;
    }
    if (endAfterBatch && round < maxRounds - 1 && !canceled()) {
      messages.push({role:'user',content:'【收尾仍需完成】已确认发送成功的消息不要重复发送。当前功能、插件或其它工具结果仍需正常处理；先完成尚需的记忆写入、提醒或后续操作，再调用 finish。需要延续话题时填写 activeTopic，话题已结束时在 reason 中说明“话题结束”。'});
    }
    if (completing && !(needsFinalization && round < maxRounds - 1)) {
      finishReason = allSent().length ? '已纠正发送工具调用' : '回复纠正后仍未发送';
      break;
    }
    // 第28条 工具错误熔断：同一工具同一错误连续两次，模型无法自救，继续轮只会空转。
    // 放在各条正常收尾之后、max_rounds 打标之前，保证已发出去的、已正常结束的都不会被它截胡。
    const errRow = batchResults.find((row) => row.isError && row.content) ?? null;
    if (errRow) {
      const same = lastToolError && lastToolError.name === errRow.name && lastToolError.text === errRow.content;
      lastToolError = { name: errRow.name, text: errRow.content, times: same ? lastToolError.times + 1 : 1 };
      if (lastToolError.times >= 2) {
        finishReason = '工具错误连续重复，已停止重试';
        if (!allSent().length) noreplyCause = 'tool-error-loop';
        log.warn?.(`[runner] ${session?.id ?? ''} 工具 ${errRow.name} 连续 ${lastToolError.times} 轮返回同一错误，熔断收尾（已发出 ${allSent().length} 条）：${String(errRow.content).slice(0, 80)}`);
        break;
      }
    } else if (batchOk) {
      lastToolError = null;
    }
    // 只有「一句都没发出去」才算未回复成因；发了话只是轮次用尽，不属于 noreply。
    if (round === maxRounds - 1) { finishReason = 'max_rounds'; if (!allSent().length) noreplyCause = noreplyCause ?? 'max-rounds'; }
    } finally {
      try {inlineLease?.dispose?.();} catch(error) {log.warn?.(`[runner] inline lease 清理失败：${error?.message??error}`);}
      try {rescueLease?.dispose?.();} catch(error) {log.warn?.(`[runner] reply lease 清理失败：${error?.message??error}`);}
    }
  }

  // sent 的单一真相是 execContext.session.sent（send_message/finish 工具直写）；
  // runner 本地 sent 数组只兜"工具返回 {sent} 但未写 session"的路径（不重复计）
  const finalSent = allSent();
  canceled();
  publish();
  // 未回复成因兜底：deduped / max-rounds 已在具体分支标过；这里只补"真沉默"与"仅情绪标记"。
  // 判据取模型原始响应 res.raw（llm.js:549 存的就是上游 data），而不是钩子处理后的正文——
  // affinity 的 after-response 会把 [aff:xx] 就地删掉（plugins/affinity/index.js:941），
  // 处理后再看只会是空串，分不出"本来就没写"和"写了标记被吃掉"。
  if (!finalSent.length && !noreplyCause) {
    // 判据来自钩子之前的原文快照（sawAffixOnly/sawPlainText），不看 res.raw：
    // raw 与 message 同引用，钩子删标记后两边都是空串，事后读只会一律判成 silent。
    // deduped 优先：模型撞去重后自己调 finish 时本轮 dedupedSend 已复位，靠 everDeduped 记住。
    if (everDeduped) noreplyCause = 'deduped';
    else noreplyCause = sawAffixOnly && !sawPlainText ? 'affix-only' : 'silent';
  }
  return { sent: finalSent, rounds, usage, finishReason, noreplyCause, degradedHooks: degradedHooks.length ? degradedHooks : undefined, messages: messages.map((m) => ({ ...m, ...metadata.get(m) })), activeStep: operation?.sample() ?? null, error: lastError };
}
