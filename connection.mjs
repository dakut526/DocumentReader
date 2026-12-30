// Each tab owns its registration. Credentials stay in the page and are read
// again for every request, including PDF uploads and reads.
const windowID=crypto.randomUUID();
const meta=document.querySelector('meta[name=token]');
const banner=document.getElementById('connectionStatus');
const indicator=document.getElementById('serviceStatus');
const reads=new Set(['/library/list','/library/pdf','/library/annotations','/library/preview','/keys/status']);
let lifetime=new AbortController();
let probe=null,nextCheck,hideBanner,wake,refused=null,disconnected=false;
let showOffline;

function indicate(state,label,description){
  clearTimeout(showOffline);
  if(indicator.dataset.state===state&&indicator.title===description)return;
  indicator.dataset.state=state;
  indicator.querySelector('span').textContent=label;
  indicator.title=description;
  indicator.setAttribute('aria-label','后台服务'+label);
}

function send(url,token,{body,contentType,signal,keepalive=false}={}){
  const headers={'X-Reader':token,'X-Reader-Window':windowID};
  if(body!==undefined)headers['Content-Type']=contentType||'application/json';
  return fetch(url,{method:'POST',headers,body,signal,keepalive,
    mode:'same-origin',redirect:'error',cache:'no-store'});
}

function show(state,message){
  clearTimeout(hideBanner);
  banner.dataset.state=state;
  banner.textContent=message;
  banner.hidden=false;
  hideBanner=setTimeout(()=>banner.hidden=true,3000);
}

// Heartbeats, resumes and concurrent operations share one recovery loop.
// Never retry a session exchange in a tight loop if the server rejects it.
async function recover(life){
  let delay=700;
  while(!life.aborted){
    let attemptStarted;
    function retrying(){
      if(attemptStarted!==undefined)return;
      attemptStarted=performance.now();
      indicate('reconnecting','重连中','正在重新连接本地阅读器服务');
    }
    try{
      const token=meta.content;
      if(disconnected||refused===token)retrying();
      const signal=AbortSignal.any([life,AbortSignal.timeout(3500)]);
      const ping=await send('/ping',token,{signal});
      if(life.aborted)return false;
      if(ping.status===403||refused===token){
        retrying();
        const session=await send('/session',token,{signal});
        if(!session.ok)throw Error();
        const data=await session.json();
        if(!/^leaf-v\d+\.\d+$/.test(data?.reader)||!/^[0-9a-f]{48}$/.test(data?.token))throw Error();
        if(life.aborted)return false;
        meta.content=data.token;
        refused=null;
        disconnected=true;
      }else{
        if(!ping.ok)throw Error();
        const body=await ping.json();
        if(!body||typeof body!=='object'||Array.isArray(body)||body.error)throw Error();
      }
      return true;
    }catch{
      if(life.aborted)break;
      if(!disconnected)show('reconnecting','本地服务暂时不可用，将自动重试。');
      disconnected=true;
      // Keep a fast failed attempt visible without delaying the next request.
      // A successful connection always supersedes this pending visual update.
      const offline=()=>indicate('disconnected','已断开','本地阅读器服务已断开，等待自动重试');
      const remaining=attemptStarted===undefined?0:300-(performance.now()-attemptStarted);
      if(remaining>0)showOffline=setTimeout(offline,remaining);
      else offline();
      await new Promise(resolve=>{
        const timer=setTimeout(()=>wake(),delay);
        wake=()=>{clearTimeout(timer);wake=null;resolve()};
      });
      delay=Math.min(5000,delay*2);
    }
  }
  return false;
}

function connect(){
  if(lifetime.signal.aborted)return Promise.resolve(false);
  if(probe)return probe;
  clearTimeout(nextCheck);
  const life=lifetime.signal;
  probe=recover(life).then(ok=>{
    if(life.aborted)return false;
    probe=null;
    nextCheck=setTimeout(connect,5000);
    if(ok)indicate('connected','已连接','已连接到本地阅读器服务');
    if(ok&&disconnected){
      disconnected=false;
      show('restored','已恢复本地连接');
      window.dispatchEvent(new Event('leaf-reconnected'));
    }
    return ok;
  });
  return probe;
}

function resume(){
  wake?.();
  connect();
}
window.addEventListener('focus',resume);
window.addEventListener('online',resume);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)resume()});
window.addEventListener('pageshow',()=>{
  if(lifetime.signal.aborted){
    lifetime=new AbortController();
    indicate('reconnecting','连接中','正在连接本地阅读器服务');
  }
  resume();
});
window.addEventListener('pagehide',()=>{
  lifetime.abort();
  clearTimeout(nextCheck);
  clearTimeout(hideBanner);
  clearTimeout(showOffline);
  wake?.();
  probe=null;
  banner.hidden=true;
  send('/window/close',meta.content,{keepalive:true}).catch(()=>{});
});
indicate('reconnecting','连接中','正在连接本地阅读器服务');
connect();

// A rejected token means the server did not execute the operation. An
// interrupted response is different: only read-only operations may replay.
export async function readerRequest(path,{body,contentType,parse,signal,isCurrent}={}){
  const url=new URL(path,location.origin+'/');
  const read=reads.has(url.pathname);
  const life=lifetime.signal;
  const active=signal?AbortSignal.any([life,signal]):life;
  function check(){
    if(active.aborted||(isCurrent&&!isCurrent()))throw new DOMException('请求已取消','AbortError');
  }
  let rejected=0,interrupted=0;
  while(true){
    check();
    // Preflight before sending any commands, so a disconnected page queues
    // the original operation without gambling on whether it was delivered.
    await connect();
    check();
    const token=meta.content;
    let response;
    try{
      response=await send(url,token,{body,contentType,signal:active});
      if(response.status!==403)return parse?await parse(response):response;
    }catch(error){
      check();
      if(response&&!(error instanceof TypeError))throw error;
      connect();
      if(read&&++interrupted<=2)continue;
      if(read)throw Error('暂时无法读取本地数据，请稍后再试。');
      const unknown=Error('连接中断，无法确认操作结果。为避免重复提交，请先核对。');
      unknown.code='OUTCOME_UNKNOWN';
      throw unknown;
    }
    if(++rejected>2)throw Error('本地服务未接受请求，请稍后再试。');
    if(token===meta.content)refused=token;
  }
}

export function post(path,body={},options={}){
  return readerRequest(path,{...options,body:JSON.stringify(body),parse:r=>r.json()});
}
