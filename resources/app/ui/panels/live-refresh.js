// Event-driven snapshot recovery: one read in flight, one trailing read for a
// burst, no background polling. Visibility recovery also covers missed events.
export function createLiveRefresh(run,{delay=80,doc=document}={}){
  let dirty=false,busy=false,timer=null,disposed=false;
  // 统一的宿主→面板刷新契约：shell 在「缓存面板回切」与「SSE 重连成功」时派发
  // resync，任何用本原语的面板都自动重拉，无需各自订阅（第19条 B/C）。
  // 用 CustomEvent 而非 window 事件名直接调用，避免和面板自身的 hello/status 订阅重复。
  const resync=()=>request();
  window.addEventListener('panel-resync',resync);
  const clear=()=>{if(timer!==null)clearTimeout(timer);timer=null;};
  async function flush(){
    clear();if(disposed||busy||doc.hidden||!dirty)return;
    dirty=false;busy=true;
    try{await run();}catch{/* The panel owns its visible error state. */}
    finally{busy=false;if(dirty)schedule();}
  }
  function schedule(){if(!disposed&&!busy&&!doc.hidden&&timer===null)timer=setTimeout(flush,delay);}
  function request(){if(disposed)return;dirty=true;schedule();}
  const visibility=()=>{clear();if(!doc.hidden)request();};
  doc.addEventListener('visibilitychange',visibility);
  return {request,dispose(){disposed=true;clear();doc.removeEventListener('visibilitychange',visibility);window.removeEventListener('panel-resync',resync);}};
}
