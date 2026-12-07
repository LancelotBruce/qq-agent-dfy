import {getRefreshInterval} from '../panels/refresh-policy.js';
import { RpcBridge } from './rpc-bridge.js';
import { createPanelViewState } from './panel-view-state.js';
import {settingsSaveIdentity} from './settings-save-lifecycle.js';
import {currentAccountScope} from '../panels/account-scope.js';
// 相对路径（而非 /panels/theme.js）：浏览器解析为 /panels/theme.js，
// Node 侧也能解析到 ui/panels/theme.js —— 用绝对路径会让 Node 找 C:\panels\theme.js。
import { getCurrentTheme, writeTheme, writeVisualTheme } from '../panels/theme.js';
import { animateMount } from '../panels/motion.js';

const ID=/^[A-Za-z0-9_-]{1,64}$/;
const OWNER=/^[a-z0-9][a-z0-9._-]*$/i;
const VALID_KINDS=new Set(['bundled','user']);
const VALID_METHODS=new Set(['GET','POST','PUT','DELETE','PATCH']);
const SAFE_PATH=/^\/api(?:\/[A-Za-z0-9._~-]+|\/:id|\/:key|\/:uid)*$/;

function normalize(def) {
  if(!def||typeof def!=='object'||!ID.test(def.id||''))throw new Error('面板 id 无效');
  if(!VALID_KINDS.has(def.kind))throw new Error('面板 kind 无效');
  if(typeof def.title!=='string'||!def.title.trim())throw new Error('面板标题无效');
  if(def.entry!==undefined&&(typeof def.entry!=='string'||def.entry.includes('..')||def.entry.startsWith('/')||!def.entry.endsWith('.html')))throw new Error('面板入口路径无效');
  if(!Array.isArray(def.permissions)||!def.permissions.every(p=>typeof p==='string'))throw new Error('面板权限无效');
  if(def.kind==='user'&&!def.permissions.includes('ui.panel'))throw new Error('用户面板缺少 ui.panel 权限');
  if(def.kind==='user'&&(!OWNER.test(def.ownerId||'')||!/^[a-f0-9-]{36}$/.test(def.generation||'')))throw new Error('用户面板缺少有效宿主身份');
  if(!Array.isArray(def.api)||!def.api.every(rule=>VALID_METHODS.has(rule?.method)&&SAFE_PATH.test(rule.path||'')))throw new Error('面板 API allowlist 无效');
  const panel={...def,entry:def.entry||'index.html',api:def.api.map(rule=>Object.freeze({...rule}))};
  // Existing processes may still serve the previous bundled manifest.
  if(panel.kind==='bundled'&&panel.id==='community'&&panel.title==='我的')panel.title='社区';
  if(def.kind==='user'){delete panel.navigation;delete panel.viewState;delete panel.saveLifecycle;}
  else{
    if(panel.viewState)panel.viewState=Object.freeze({...panel.viewState,keys:Object.freeze([...(panel.viewState.keys??[])])});
    if(panel.navigation)panel.navigation=Object.freeze({...panel.navigation,...(Array.isArray(panel.navigation.sections)?{sections:Object.freeze([...panel.navigation.sections])}:{})});
  }
  return Object.freeze(panel);
}

export class PanelRegistry {
  constructor({root=currentAccountScope.base+'/panels',frameHost,api,controlApi=api,onNotify,onUserCall,onUserConfig,onOpenExternal,onViewConnectedAccount,onPublishQuote,onPublishFeedback,onManageConsoleToken,onUpdateAction,onPublishMarket,onPublishInstalledExtension,onAuthenticateMarket,onSubmitCommunity,onOpenCommunityAccount,onCaptchaDiagnostics,onDestructiveProgress,viewState=createPanelViewState()}={}) {
    this.root=root.replace(/\/$/,'');this.frameHost=frameHost;this.api=api;this.controlApi=controlApi;this.onNotify=onNotify;this.onUserCall=onUserCall;this.onUserConfig=onUserConfig;this.onOpenExternal=onOpenExternal;this.onPublishQuote=onPublishQuote;
    this.onPublishFeedback=onPublishFeedback;
    this.onManageConsoleToken=onManageConsoleToken;this.onUpdateAction=onUpdateAction;this.onViewConnectedAccount=onViewConnectedAccount;
    this.onPublishMarket=onPublishMarket;this.onPublishInstalledExtension=onPublishInstalledExtension;this.onCaptchaDiagnostics=onCaptchaDiagnostics;
    this.onAuthenticateMarket=onAuthenticateMarket;
    this.onSubmitCommunity=onSubmitCommunity;this.onOpenCommunityAccount=onOpenCommunityAccount;
    this.onDestructiveProgress=onDestructiveProgress;
    this.defs=new Map();this.current=null;this.viewState=viewState;
    // 面板 iframe 缓存：切走的面板只从 DOM 摘下、不销毁文档，切回来直接复用，
    // 省掉重建 iframe + 重跑面板脚本 + 重新拉数据的几百毫秒（插件多时体感最明显）。
    this.cache=new Map();this.cacheLimit=3;this.cacheTTL=5*60*1000;
    this.viewportWindow=frameHost?.ownerDocument?.defaultView??globalThis.window;
    this.viewportFrame=0;
    this.viewportResize=()=>{
      if(this.viewportFrame)return;
      if(this.viewportWindow?.requestAnimationFrame)this.viewportFrame=this.viewportWindow.requestAnimationFrame(()=>{this.viewportFrame=0;this.publishViewport();});
      else this.publishViewport();
    };
    this.viewportWindow?.addEventListener?.('resize',this.viewportResize);
  }
  viewportSize(){const win=this.viewportWindow;return{width:Math.max(1,Math.round(win?.innerWidth||1)),height:Math.max(1,Math.round(win?.innerHeight||1))};}
  publishViewport(){if(this.current?.definition?.kind==='bundled'&&this.current.id==='settings')this.current.bridge.event('viewport-size',this.viewportSize());}
  register(def) { const panel=normalize(def);if(this.defs.has(panel.id))throw new Error(`重复面板 id：${panel.id}`);this.defs.set(panel.id,panel);return panel; }
  async mount(id,{force=false,section=null,connectQQ=null}={}) {
    const definition=this.defs.get(id);if(!definition)throw new Error('未知面板');
    // A host shortcut targets the existing settings UI without inspecting its sandbox
    // or replacing an open form. Other panels receive no settings navigation event.
    const settingsSection=definition.kind==='bundled'&&(id==='settings'||definition.navigation?.role==='configuration')&&['models','access','onebot'].includes(section)?section:null;
    const communitySection=definition.kind==='bundled'&&id==='community'&&['works','account','feed','browser'].includes(section)?section:null;
    const settingsTarget={section:settingsSection,...(settingsSection==='onebot'&&(connectQQ===true||typeof connectQQ==='string'&&/^\d{5,20}$/.test(connectQQ))?{connectQQ}: {})};
    const active=this.current;
    if(!force&&active?.id===id&&active.definition===definition&&active.bridge.ready&&!active.bridge.closed&&active.frame.isConnected!==false){
      if(settingsSection)active.bridge.event('settings-section',settingsTarget);
      if(communitySection)active.bridge.event('community-view',{tab:communitySection});
      return active.frame;
    }
    // 缓存命中：旧面板的文档还在（只是被摘下），挂回 DOM 即恢复，比新建 iframe 快得多
    const cached=force?null:this.cache.get(id);
    if(cached&&!cached.bridge.closed&&Date.now()-cached.at<this.cacheTTL){
      this.cache.delete(id);
      await this.parkCurrent();
      cached.frame.style.visibility='';cached.frame.style.pointerEvents='';cached.frame.style.transform='';cached.frame.style.opacity='';cached.frame.style.zIndex='1';
      // 不要 appendChild：iframe 节点在 DOM 里挪位置会触发整页重载，只靠层级显示即可。
      this.current={id,frame:cached.frame,bridge:cached.bridge,definition,lease:cached.lease};
      try{cached.bridge.event?.('panel-resume',{});}catch{/* 面板没监听这个事件也正常 */}
      // 第19条C：缓存恢复后必须让面板重拉数据，否则切回看到的是摘下那一刻的旧画面。
      // refresh 为统一契约事件；panel-resume 仅作兼容保留。
      try{cached.bridge.event?.('resync',{reason:'panel-resume'});}catch{/* 面板没监听也正常 */}
      return cached.frame;
    }
    await this.parkCurrent();
    if(this.cache.has(id))this.dropCache(id);
    const frame=document.createElement('iframe');frame.title=definition.title;
    // Animate the host-owned frame only; a plugin's sandbox remains opaque.
    frame.addEventListener('load',()=>{if(this.current?.frame===frame&&document.documentElement?.dataset?.accountHandoff!=='incoming')animateMount(frame);},{once:true});
    // user URL 绑定面板 id 和加载代际；宿主只服务其专用 ui/ 资产。
    const src=(definition.kind==='user'&&definition.ownerId)
      ?`${this.root}/u/${encodeURIComponent(definition.id)}/${encodeURIComponent(definition.generation)}/${definition.entry}`
      :`${this.root}/${encodeURIComponent(definition.id)}/${definition.entry}`;
    frame.src=src+(settingsSection?'#'+settingsSection:communitySection?'#'+communitySection:'');
    // Only the proven default editor may ask for the browser's native unload
    // confirmation before its last queued mirror reaches the host. No origin,
    // storage, token, navigation or backend authority is added to the iframe.
    frame.sandbox='allow-scripts'+(settingsSaveIdentity(definition)?' allow-modals':'');frame.setAttribute('referrerpolicy','no-referrer');
    // 首次加载面板要 0.4~1.4 秒，期间给一层轻量占位，避免白屏顿感；load 后立即撤掉。
    const veil=document.createElement('div');veil.className='panel-loading';veil.textContent='正在打开 '+definition.title+'…';
    const veilTimer=setTimeout(()=>veil.remove(),5000);
    frame.addEventListener('load',()=>{clearTimeout(veilTimer);veil.remove();},{once:true});
    this.frameHost.appendChild(frame);this.frameHost.appendChild(veil);
    // 面板是 opaque origin，读不到 localStorage、也拿不到宿主 DOM，
    // 所以主题必须由宿主推给它：ready 时推一次，之后变更再广播。
    // 面板请求换肤走 theme.apply RPC（tokens 经此校验后落地）。
    const stateLease=this.viewState.open(definition);
    const viewState=stateLease?{read:()=>this.viewState.read(stateLease),leave:id=>this.viewState.leave(stateLease,id),finish:(id,data)=>this.viewState.finish(stateLease,id,data),expire:()=>this.viewState.expire(stateLease),cancel:id=>this.viewState.cancel?.(stateLease,id)}:null;
    const bridge=new RpcBridge({
      viewState,controlApi:this.controlApi,
      frame,api:this.api,manifest:definition,onNotify:this.onNotify,onUserCall:this.onUserCall,onUserConfig:this.onUserConfig,onOpenExternal:this.onOpenExternal,onViewConnectedAccount:this.onViewConnectedAccount,onPublishQuote:this.onPublishQuote,onPublishFeedback:this.onPublishFeedback,onManageConsoleToken:this.onManageConsoleToken,onUpdateAction:this.onUpdateAction,onPublishMarket:this.onPublishMarket,onPublishInstalledExtension:this.onPublishInstalledExtension,onAuthenticateMarket:this.onAuthenticateMarket,onSubmitCommunity:this.onSubmitCommunity,onOpenCommunityAccount:this.onOpenCommunityAccount,onCaptchaDiagnostics:this.onCaptchaDiagnostics,onDestructiveProgress:this.onDestructiveProgress,
      onReady:()=>{ try{ bridge.event('theme',getCurrentTheme());if(definition.kind==='bundled'&&id==='settings')bridge.event('viewport-size',this.viewportSize());bridge.event('refresh-policy',{interval:getRefreshInterval()});this.onAppearance?.('appearance.ready',null,definition.id);if(this.visualEditorState)bridge.event('visual-editor',this.visualEditorState());if(settingsSection)bridge.event('settings-section',settingsTarget); }catch{/* 推送失败不影响面板功能 */} },
      onTheme:(tokens)=>{ this.applyThemeEverywhere(tokens); },
    });
    bridge.onAppearance=this.onAppearance;
    this.current={id,frame,bridge,definition,lease:stateLease};return frame;
  }
  emit(name,payload) { if(this.current)this.current.bridge.event(name,payload); }
  /** 落地主题并同步到当前面板（shell 自己 + 面板 iframe）。 */
  applyThemeEverywhere(tokens) {
    const t=writeTheme(tokens);
    this.emit('theme',t);
    return t;
  }
  applyVisualEverywhere(visual){
    const t=writeVisualTheme(visual);
    this.emit(this.current?.definition?.kind==='user'?'theme':'visual-style',this.current?.definition?.kind==='user'?t:t.visual);
    return t;
  }
  async replace(definitions,{isCurrent=()=>true}={}) {
    if(!isCurrent())return;
    const next=new Map();
    for(const def of definitions){try{const panel=normalize(def);if(next.has(panel.id))throw new Error('重复面板 id');const existing=this.defs.get(panel.id);next.set(panel.id,existing&&JSON.stringify(existing)===JSON.stringify(panel)?existing:panel);}catch(error){this.onNotify?.(`已拒绝不安全面板：${error.message}`);}}
    const active=this.current&&this.defs.get(this.current.id),replacement=active&&next.get(active.id);
    // Revoke removed/replaced scopes before awaiting an old frame's flush.
    this.viewState.reconcile([...next.values()]);
    if(active&&(!replacement||JSON.stringify(active)!==JSON.stringify(replacement)))await this.unmount({revoke:true});
    // 缓存里的面板若被移除或定义变了，同样作废，避免挂回过期页面
    for(const id of [...this.cache.keys()]){const fresh=next.get(id);const entry=this.cache.get(id);if(!fresh||JSON.stringify(fresh)!==JSON.stringify(entry.definition))this.dropCache(id);}
    if(isCurrent())this.defs=next;
  }
  async flush() { if(this.current)await this.current.bridge.flush(); }
  whenContentReady(options={}) { return this.current?.bridge.whenContentReady(options)??Promise.resolve({status:'empty'}); }
  beforeUnload(event){return this.current?.bridge.beforeUnload(event)??false;}
  dispose(){this.viewportWindow?.removeEventListener?.('resize',this.viewportResize);if(this.viewportFrame)this.viewportWindow?.cancelAnimationFrame?.(this.viewportFrame);this.viewportFrame=0;this.clearCache();const current=this.current;this.current=null;if(current){current.bridge.close();current.frame.remove();}}
  /** 切换面板时把当前面板摘下寄存（不销毁文档），切回来重新挂上即可。 */
  async parkCurrent() {
    const current=this.current;
    if(!current)return;
    // 未握手完成的面板没有待落地内容，flush 会一直挂着、把切换拖慢；最多等 150ms。
    if(current.bridge.ready&&!current.bridge.closed){
      try{await Promise.race([current.bridge.flush(),new Promise(r=>setTimeout(r,150))]);}catch{/* 失联面板按可用性丢弃 */}
    }
    if(this.current!==current)return;
    this.current=null;
    // 失联的面板直接销毁；其余（含自装面板）都寄存在缓存里等回切。
    // 自装面板换代会改 definition，replace() 里比对到差异即作废，不会挂回旧页面。
    if(current.bridge.closed){current.bridge.close();current.frame.remove();return;}
    // 关键：不能从 DOM 摘下，也不能 display:none —— 前者会卸载文档，后者在部分
    // Chromium 版本里重新显示时又会整页重载。用 visibility 隐藏，帧始终留在渲染树上。
    current.frame.style.visibility='hidden';current.frame.style.pointerEvents='none';current.frame.style.zIndex='0';
    this.cache.set(current.id,{frame:current.frame,bridge:current.bridge,definition:current.definition,lease:current.lease,at:Date.now()});
    this.trimCache(current.id);
  }
  trimCache(keep=null) {
    for(const [id,entry] of this.cache){
      if(id!==keep&&(Date.now()-entry.at>this.cacheTTL||entry.bridge.closed))this.dropCache(id);
    }
    while(this.cache.size>this.cacheLimit){
      const stale=[...this.cache.entries()].filter(([id])=>id!==keep).sort((a,b)=>a[1].at-b[1].at)[0];
      if(!stale)break;this.dropCache(stale[0]);
    }
  }
  dropCache(id) {
    const entry=this.cache.get(id);if(!entry)return;this.cache.delete(id);
    try{entry.bridge.close();}catch{/* 已关闭 */ }
    try{entry.frame.remove();}catch{/* 已移除 */ }
  }
  clearCache(){for(const id of [...this.cache.keys()])this.dropCache(id);}
  async unmount({revoke=false}={}) {
    if(!this.current)return;
    const current=this.current;
    // flush 的硬上限是 RpcBridge.timeout（15s），销毁/换面板时等同冻结。
    // 正常的 panel.leave 往返在 100ms 量级，1.2s 已是极宽裕的上限；
    // 卡死的面板不能靠轮询配置去救 —— 切换手感只跟这个常量有关。
    // 真失败（非超时）仍按原语义抛给调用方；超时只记一笔，不阻断切换。
    const flushGuardMs=1200;
    if(current.bridge.ready&&!current.bridge.closed){
      let timedOut=false;
      const guard=new Promise(resolve=>setTimeout(()=>{timedOut=true;resolve();},flushGuardMs));
      try{await Promise.race([current.bridge.flush(),guard]);}
      catch(error){if(!revoke)throw error;this.onNotify?.(`面板来源已撤销：${error.message}`);}
      if(timedOut)this.onNotify?.(`面板保存未在 ${flushGuardMs/1000} 秒内完成，已强制切换（编辑内容仍保留在面板侧）`);
    }
    if(this.current===current)this.current=null;current.bridge.close();current.frame.remove();
    this.dropCache(current.id);
  }
  list() { return [...this.defs.values()]; }
}
