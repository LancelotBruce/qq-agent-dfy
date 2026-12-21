import {currentAccountScope} from '../panels/account-scope.js';

const EVENT_NAMES=['hello','accounts','session-start','session-update','session-delta','price-update','blocklist-sync','management-update','session-end','chat-update','memory-update','onebot-status','local-protocols','protocol-login','status','feedback','permission-ask','permission-decision','log','plugin-loaded','plugin-unloaded','plugin-error','session-stall','session-hard-limit','resync'];

export class SseClient {
  constructor({token='',base=currentAccountScope.base,endpoint='/api/events',onEvent=()=>{},onState=()=>{},retryDelay=1500,recoverAuth=null,idleTimeoutMs=45000}={}) {
    this.token=token; this.onEvent=onEvent; this.onState=onState; this.retryDelay=retryDelay; this.recoverAuth=recoverAuth;
    // 空闲看门狗：服务端每 15s 发一次 `: ping` 注释心跳，45s = 3 个周期。
    // 半开 TCP（合盖休眠 / Wi-Fi 切换 / 网络进程抖动）时 reader.read() 与 fetch 都可能
    // 永久 pending——既没有 error 也没有 done，finally 里的重连永远等不到——画面就冻住，
    // 而状态点还显示在线。看门狗把“没有字节”变成一次主动 abort，走既有的重连路径。
    // 0 = 关闭（测试或特殊环境用）。
    this.idleTimeoutMs=Number.isFinite(idleTimeoutMs)&&idleTimeoutMs>0?idleTimeoutMs:0;
    if(typeof endpoint!=='string'||!endpoint.startsWith('/api/')||endpoint.includes('..')||endpoint.includes('?')||endpoint.includes('#'))throw Error('实时事件地址无效');
    Object.defineProperty(this,'url',{value:base+endpoint,enumerable:true});
    this.handlers=new Map(); this.controller=null; this.retryTimer=null; this.closed=true; this.generation=0;
    this.lastByteAt=0; this.idleTimer=null;
    // 第19条缺口②：服务端每帧带 `id:`，断线重连时用 last-event-id 头把它带回去；
    // 宿主据此判断这段空窗里漏了事件，回一条 resync 让我们集中重拉快照。
    this.lastEventId='';
  }
  setToken(token) { this.token=String(token ?? ''); if(!this.closed)this.connect(); }
  connect() { this.close(); this.closed=false; this.open(); return this; }
  on(name,fn) { if(!this.handlers.has(name))this.handlers.set(name,new Set());this.handlers.get(name).add(fn);return()=>this.handlers.get(name).delete(fn); }
  dispatch(name,data) {
    if(!EVENT_NAMES.includes(name))return;
    let payload={}; try { payload=data?JSON.parse(data):{}; } catch {}
    this.onEvent(name,payload); for(const fn of this.handlers.get(name)||[])fn(payload);
  }
  async open() {
    if(this.closed)return;
    const generation=this.generation,controller=new AbortController(),requestToken=this.token;this.controller=controller;let reader;
    const current=()=>!this.closed&&this.generation===generation&&this.controller===controller;
    // 活性记账：任何一个字节（响应头、data 块、`: ping` 注释行）都算活着。
    const touch=()=>{this.lastByteAt=Date.now();};
    const stopIdle=()=>{if(this.idleTimer!==null){clearInterval(this.idleTimer);this.idleTimer=null;}};
    touch();
    if(this.idleTimeoutMs){
      // 布防点是连接建立前，不是拿到响应体之后：若端点 accept 了却连响应头都不回，
      // fetch 会一直挂着，同样必须能被这道看门狗打断。
      this.idleTimer=setInterval(()=>{
        if(!current()){stopIdle();return;}
        if(Date.now()-this.lastByteAt<this.idleTimeoutMs)return;
        stopIdle();
        this.onState('reconnecting',Object.assign(new Error(`实时通道 ${Math.round(this.idleTimeoutMs/1000)}s 无任何数据，已主动重连`),{code:'SSE_IDLE_TIMEOUT'}));
        // 用 AbortError 语义打断悬挂的 fetch/read，好让 catch 不重复报错、finally 走既有重连。
        try{controller.abort(Object.assign(new Error('SSE 空闲超时'),{name:'AbortError'}));}catch{}
      },Math.min(5000,Math.max(250,Math.floor(this.idleTimeoutMs/3))));
      if(typeof this.idleTimer.unref==='function')this.idleTimer.unref();
    }
    this.onState('connecting');
    try {
      const response=await fetch(this.url,{headers:{accept:'text/event-stream','x-console-token':requestToken,...(this.lastEventId?{'last-event-id':this.lastEventId}:{})},cache:'no-store',signal:controller.signal});
      if(!current()){await response.body?.cancel?.();return;}
      touch();
      if(!response.ok){
        let data={};try{data=await response.json();}catch{}
        if(!current())return;
        if(response.status===401&&data.code==='CONSOLE_AUTH_REQUIRED'&&typeof this.recoverAuth==='function'){
          let recovered=false;try{recovered=await this.recoverAuth({token:requestToken});}catch{}
          if(!current())return;
          if(recovered&&this.token!==requestToken){this.connect();return;}
        }
        throw Object.assign(new Error(`SSE 连接失败：HTTP ${response.status}`),{status:response.status});
      }
      if(!response.body)throw new Error('SSE 响应不支持流式读取');
      this.onState('connected');
      reader=response.body.getReader();const decoder=new TextDecoder();let buffer='',eventName='message',data=[],dataLength=0;
      const emit=()=>{if(current()&&data.length)this.dispatch(eventName,data.join('\n'));eventName='message';data=[];dataLength=0;};
      while(current()) {
        const chunk=await reader.read(); if(chunk.done)break;
        if(!current())break;
        touch();
        buffer+=decoder.decode(chunk.value,{stream:true});
        let newline;
        while((newline=buffer.indexOf('\n'))!==-1) {
          let line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);if(line.endsWith('\r'))line=line.slice(0,-1);
          if(!line){emit();continue;} if(line.startsWith(':')){touch();continue;}
          const separator=line.indexOf(':');const field=separator===-1?line:line.slice(0,separator);const value=separator===-1?'':line.slice(separator+1).replace(/^ /,'');
          if(field==='event'){if(value.length>256)throw Error('实时事件名称过长');eventName=value;}else if(field==='id'){if(value.length<=64)this.lastEventId=value.trim();}else if(field==='data'){dataLength+=value.length;if(dataLength>16*1024*1024)throw Error('实时事件超过读取上限');data.push(value);}
        }
        if(buffer.length>16*1024*1024)throw Error('实时事件行超过读取上限');
      }
      emit();
    } catch(error) {
      if(current()&&error.name!=='AbortError')this.onState('reconnecting',error);
    } finally {
      stopIdle();
      if(reader){try{void reader.cancel?.()?.catch?.(()=>{});}catch{}try{reader.releaseLock?.();}catch{}}
      if(current()){
        this.controller=null;
        this.retryTimer=setTimeout(()=>{if(!this.closed&&this.generation===generation)this.open();},this.retryDelay);
      }
    }
  }
  close() { this.closed=true;++this.generation;clearTimeout(this.retryTimer);this.retryTimer=null;if(this.idleTimer!==null){clearInterval(this.idleTimer);this.idleTimer=null;}this.controller?.abort();this.controller=null; }
}
