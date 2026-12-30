// Temporary library only. Simulate an outage and a changed service token without
// stopping any real process or replaying a translation against an online API.
const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
process.chdir(__dirname);

async function test(){
  const proc=spawn('python',['-B','reader.pyw','--test'],{
    windowsHide:true,stdio:['pipe','pipe','inherit'],
    env:{...process.env,DEEPSEEK_API_KEY:'',OPENAI_API_KEY:'',GOOGLE_TRANSLATE_API_KEY:''}
  });
  let browser;
  try{
    const url=String((await once(proc.stdout,'data'))[0]).trim();
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(url,'http://127.0.0.1:18763');
    browser=await chromium.launch({channel:'msedge',headless:true});
    const p=await browser.newPage({viewport:{width:1440,height:920},serviceWorkers:'block'});
    p.setDefaultTimeout(15000);
    const errors=[],translations=[];
    let offline=false,restarted=false,renewals=0,loads=0,pingGate;
    p.on('pageerror',err=>errors.push(err.message));

    // The first window has an old but correctly formatted session ID. Once the
    // service "restarts", let the real handler reject that ID and issue a new one.
    const home=await p.request.get(url,{maxRedirects:0});
    assert(home.ok());
    const html=await home.text();
    const current=html.match(/name="token" content="([a-f0-9]{48})"/)?.[1];
    assert(current);
    const old='a'.repeat(48);
    await p.context().route(/^https?:\/\//,async route=>{
      const req=route.request(),u=new URL(req.url()),path=u.pathname;
      if(u.origin!==url){
        errors.push('Unexpected external request');
        return route.abort();
      }
      if(path==='/'&&req.isNavigationRequest()){
        ++loads;
        return route.fulfill({response:home,body:restarted?html:html.replace(current,old)});
      }
      if(req.method()!=='POST')return route.continue();
      const token=req.headers()['x-reader'];
      if(path==='/ping'&&pingGate){
        const gate=pingGate;
        pingGate=null;
        await gate;
      }
      if(path.startsWith('/translate')){
        const {text}=req.postDataJSON();
        translations.push(text);
        if(offline)errors.push('Translation sent before the service returned');
        if(token!==(restarted?current:old))errors.push('Translation used a stale token');
        if(text==='Lost response')return route.abort('connectionreset');
        return route.fulfill({json:{text:'译文 '+text}});
      }
      if(offline)return route.abort('connectionrefused');
      if(path==='/session')++renewals;
      if(!restarted&&token===old){
        return route.continue({headers:{...req.headers(),'x-reader':current}});
      }
      return route.continue();
    });
    const click=id=>p.click('#'+id);
    const submit=async text=>{
      await p.fill('#source',text);
      await click('go');
    };
    const translated=text=>p.waitForFunction(
      text=>document.querySelector('#result').textContent==='译文 '+text,text);
    const reconnecting=()=>p.waitForSelector('#connectionStatus[data-state="reconnecting"]');
    const wake=()=>p.evaluate(()=>window.dispatchEvent(new Event('online')));
    const holdPing=()=>{
      let release;
      pingGate=new Promise(resolve=>{release=resolve});
      return {release,started:p.waitForRequest(url+'/ping')};
    };
    const lamp=async(state,label)=>{
      const node=p.locator('#serviceStatus[data-state="'+state+'"]');
      await node.waitFor();
      assert.equal(await node.locator('span').textContent(),label);
      assert.match(await node.getAttribute('aria-label'),new RegExp(label));
      assert(await node.getAttribute('title'));
      const dot=node.locator('i');
      assert(await dot.isVisible());
      const color=await dot.evaluate(el=>getComputedStyle(el).backgroundColor);
      const [r,g,b]=color.match(/\d+/g).map(Number);
      if(state==='connected')assert(g>r&&g>b,'Expected green, got '+color);
      if(state==='disconnected')assert(r>g&&r>b&&g<r*.6,'Expected red, got '+color);
      if(state==='reconnecting')assert(r>b&&g>b&&g>=r*.55,'Expected yellow, got '+color);
    };
    const refreshLibrary=async()=>{
      const ok=p.waitForResponse(r=>r.url()===url+'/library/list'&&r.ok()&&
        r.request().headers()['x-reader']===current);
      await Promise.all([ok,click('refresh')]);
    };
    await p.goto(url);
    await p.waitForSelector('#add:enabled');
    await p.waitForSelector('.textLayer span');
    assert(await p.isHidden('#connectionStatus'));
    await lamp('connected','已连接');
    // A normal health check must not look like a reconnect, even if it is slow.
    const healthy=holdPing();
    await wake();
    await healthy.started;
    await lamp('connected','已连接');
    healthy.release();
    await submit('First');
    await translated('First');
    const documentState=()=>p.evaluate(()=>[
      document.getElementById('title').textContent,document.getElementById('page').value,
      document.getElementById('view').scrollTop,document.getElementById('source').value,
      document.getElementById('result').textContent]);
    await p.locator('#view').evaluate(el=>{el.scrollTop=84});
    const before=await documentState();

    // Background retry alone must recover, with no reload or interaction.
    offline=true;
    await wake();
    await reconnecting();
    await lamp('disconnected','已断开');
    const retry=holdPing();
    await retry.started;
    await lamp('reconnecting','重连中');
    assert.deepEqual(await documentState(),before);
    restarted=true;
    offline=false;
    retry.release();
    await p.waitForSelector('#connectionStatus[data-state="restored"]');
    await lamp('connected','已连接');
    assert.equal(renewals,1);
    assert(await p.evaluate(token=>document.querySelector('meta[name=token]').content===token,current));
    assert.deepEqual(await documentState(),before);
    await refreshLibrary();
    await submit('After restart');
    await translated('After restart');

    // Requests waiting for connection must not translate a superseded selection.
    offline=true;
    await wake();
    await reconnecting();
    await submit('Superseded');
    await submit('Latest');
    assert.equal(await p.textContent('#result'),'译文 After restart');
    offline=false;
    await wake();
    await translated('Latest');
    await lamp('connected','已连接');
    assert.deepEqual(translations,['First','After restart','Latest']);

    // A failed response after dispatch may already be billable. A reconnect
    // must not resubmit it, even though subsequent requests should work.
    await submit('Lost response');
    await p.waitForSelector('#retryTranslation');
    await wake();
    await refreshLibrary();
    assert.equal(await p.textContent('#result'),'译文 Latest');
    await submit('New request');
    await translated('New request');
    assert.deepEqual(translations,['First','After restart','Latest','Lost response','New request']);
    assert.equal(loads,1);
    assert.deepEqual(errors,[]);
    console.log('PASS: green/red/yellow service indicator, automatic reconnect, session renewal, unchanged state and no duplicate translation.');
  }finally{
    try{if(browser)await browser.close()}finally{proc.stdin.end()}
  }
}
test().catch(e=>{console.error(e);process.exitCode=1});
