// Exercise actual worker replacement on a random port and a disposable library.
// The PID comes from this test's own supervisor stdout, never from a website.
const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const path=require('node:path');
const {createInterface}=require('node:readline');
process.chdir(__dirname);

function within(promise,ms,label){
 let timer;
 const limit=new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('Timeout: '+label)),ms));
 return Promise.race([promise,limit]).finally(()=>clearTimeout(timer));
}
async function test(){
 const proc=spawn('python',['-B','reader.pyw','--test-managed'],{windowsHide:true,stdio:['pipe','pipe','inherit']});
 const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
 const finished=once(proc,'exit');
 async function worker(){
   const {value}=await within(lines.next(),15000,'supervisor announcement');
   const match=value?.match(/^(http:\/\/127\.0\.0\.1:\d+) (\d+)$/);
   assert(match,'No test worker');
   assert.notEqual(match[1],'http://127.0.0.1:18763');
   assert(+match[2]>1&&+match[2]!==proc.pid);
   return {url:match[1],pid:+match[2]};
 }
 let browser;
 try{
   const first=await worker(),url=first.url;
   console.log('Test worker ready');
   browser=await chromium.launch({channel:'msedge',headless:true});
   const ctx=await browser.newContext({viewport:{width:1440,height:840},serviceWorkers:'block'});
   const errors=[];
   let loads=0,sessions=0;
   await ctx.route(/^https?:\/\//,r=>{
     const u=new URL(r.request().url());
     if(u.origin!==url||u.pathname.startsWith('/translate')){
       errors.push('Unexpected destination');return r.abort();
     }
     if(u.pathname==='/'&&r.request().isNavigationRequest())loads++;
     if(u.pathname==='/session')sessions++;
     return r.continue();
   });
   async function open(){
     const p=await ctx.newPage();
     p.on('pageerror',error=>errors.push(error.message));
     p.setDefaultTimeout(15000);
     await p.goto(url);
     await p.waitForSelector('#add:enabled');
     await p.waitForSelector('.sheet .textLayer span');
     await p.evaluate(()=>{window.originalToken=document.querySelector('[name=token]').content});
     return p;
   }
   const a=await open(),b=await open();
   await a.click('#settings');await b.click('#settings');
   const d=await a.innerText('#keyLocation');
   assert.equal(path.basename(d),'.leaf-private');
   const custom=path.join(path.dirname(d),'测试配置');
   await a.click('#changeKeyDir');await a.fill('#keyDirectory',custom);
   a.once('dialog',dialog=>dialog.accept());
   await a.click('#applyKeyDir');
   await b.waitForFunction(dir=>document.querySelector('#keyLocation').textContent===dir,custom);
   await a.click('#cancel');await b.click('#cancel');
   await a.fill('#source','Unsent text');
   await b.click('#rotate');await b.click('#rotateRight');
   await b.waitForSelector('.sheet[data-rotation="90"] .textLayer span');
   // Interrupt just the disposable worker; leave both pages untouched.
   assert.equal(proc.exitCode,null);
   console.log('Simulating exit of temporary process');
   process.kill(first.pid);
   const next=await worker();
   assert.notEqual(next.pid,first.pid);assert.equal(next.url,url);
   await Promise.all([a,b].map(p=>p.waitForFunction(()=>document.querySelector('[name=token]').content!==window.originalToken,null,{timeout:28000})));
   assert.equal(await a.inputValue('#source'),'Unsent text');
   assert.equal(await b.getAttribute('.sheet','data-rotation'),'90');
   assert.equal(loads,2);assert.equal(sessions,2);
   for(const p of [a,b]){
     await p.click('#refresh');await p.waitForSelector('#add:enabled');
     await p.waitForSelector('#serviceStatus[data-state="connected"]');
     await p.click('#settings');await p.waitForSelector('#keyLocation:not(:empty)');
     assert.equal(await p.innerText('#keyLocation'),custom);
     await p.click('#cancel');
   }
   const closed=b.waitForRequest('**/window/close',{timeout:3500}).catch(()=>null);
   await b.close();await closed;
   await a.waitForTimeout(6400);
   assert.equal(proc.exitCode,null);
   const list=a.waitForResponse(r=>r.url()===url+'/library/list'&&r.ok());
   await a.click('#refresh');await list;
   assert.deepEqual(errors,[]);
   await a.close();
   assert.equal((await within(finished,16000,'final window shutdown'))[0],0);
   console.log('PASS: actual worker loss, service light, shared folder preference, two windows, no reload, last-window exit.');
 }finally{
   proc.stdin.end();
   if(browser)await browser.close();
 }
}
test().catch(e=>{console.error(e);process.exitCode=1});

