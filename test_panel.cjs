const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
process.chdir(__dirname);
async function test(){
 const proc=spawn('python',['-B','reader.pyw','--test'],{windowsHide:true,stdio:['pipe','pipe','inherit'],env:{...process.env,DEEPSEEK_API_KEY:'',OPENAI_API_KEY:''}});
 let browser;
 try{
   const url=String((await once(proc.stdout,'data'))[0]).trim();
   assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);assert.notEqual(url,'http://127.0.0.1:18763');
   browser=await chromium.launch({channel:'msedge',headless:true});
   const p=await browser.newPage({viewport:{width:1440,height:920}});
   const errors=[],calls=[];
   p.on('pageerror',e=>errors.push(e.message));
   p.setDefaultTimeout(5500);
   await p.route(/^https?:\/\//,r=>{
     const u=new URL(r.request().url());
     if(u.origin!==url){errors.push('external');return r.abort()}
     if(u.pathname.startsWith('/translate')){
       calls.push([u.pathname,r.request().postDataJSON()]);
       return r.fulfill({json:{text:'红外与可见光图像呈现了同一场景的不同特征。红外传感器记录热辐射，可见光相机则保留细腻的纹理和色彩。'}})
     }
     return r.continue()
   });
   const ready=()=>p.waitForSelector('#add:enabled'), click=s=>p.click(s);
   const bounds=s=>p.locator(s).boundingBox();
   const drag=async(s,dx,dy)=>{
     const q=await bounds(s),x=q.x+q.width/2,y=q.y+q.height/2;
     await p.mouse.move(x,y);await p.mouse.down();await p.mouse.move(x+dx,y+dy,{steps:10});await p.mouse.up();
   };
   const drop=text=>p.evaluate(text=>{
     const transfer=new DataTransfer();transfer.setData('text/plain',text);
     for(const e of ['dragover','drop'])document.querySelector('#right').dispatchEvent(new DragEvent(e,{bubbles:true,cancelable:true,dataTransfer:transfer}));
   },text);
   await p.goto(url);await ready();assert.equal(await p.locator('#analyze,#analysisDialog').count(),0);await click('#deepseek');
   await drop('Infrared and visible images capture different properties of a scene.');
   assert.match(await p.inputValue('#source'),/^Infrared/);assert.equal(calls.length,0);
   await click('#go');assert.match(await p.innerText('#result'),/DeepSeek API Key/);assert.equal(calls.length,0);
   await click('#settings');await p.fill('#deepseekKey','testing-ds');
   const dir=await p.innerText('#keyLocation');
   assert.equal(path.basename(dir),'.leaf-private');
   const localFile=name=>path.join(dir,name+'.key');
   await p.selectOption('#deepseekModel','deepseek-v4-pro');
   await p.locator('#gptPreferences summary').click();await p.fill('#key','testing-oa');
   await p.locator('#googlePreferences summary').click();await p.fill('#googleKey','testing-google');
   await click('#save');await click('#go');
   await p.waitForSelector('#copy:enabled');
   assert.equal(fs.readFileSync(localFile('deepseek'),'utf8'),'testing-ds');
   assert.equal(fs.readFileSync(localFile('openai'),'utf8'),'testing-oa');
   assert.equal(fs.readFileSync(localFile('google'),'utf8'),'testing-google');
   assert.equal(calls[0][0],'/translate/deepseek');assert(!('key' in calls[0][1]));
   assert.equal(calls[0][1].model,'deepseek-v4-pro');assert.equal(calls[0][1].lang,'zh-CN');
   assert(!JSON.stringify(await p.evaluate(()=>({...localStorage}))).includes('testing-'));
   const w=(await bounds('#right')).width;
   await drag('#panelEdge',-78,0);
   assert((await bounds('#right')).width>=w+70);
   await click('#fontPlus');await click('#fontPlus');
   assert.equal(await p.locator('#result').evaluate(e=>getComputedStyle(e).fontSize),'20px');
   await p.waitForSelector('.textLayer span');
   await p.screenshot({path:'panel-preview.png'});
   await drag('#panelDrag',-240,45);await p.waitForSelector('body.panelFloating');
   const float=await bounds('#right');
   await drag('#panelCorner',30,-80);
   assert((await bounds('#right')).height<float.height-60);
   await click('#gpt');await click('#go');await p.waitForSelector('#go:enabled');await p.waitForSelector('#copy:enabled');
   assert(!('key' in calls[1][1]));assert(!JSON.stringify(calls).includes('testing-'));
   await click('#deepseek');await p.check('#automatic');await drop('中文摘要');await p.waitForSelector('#go:enabled');await p.waitForSelector('#copy:enabled');
   assert.equal(calls[2][1].lang,'en');
   await p.reload();await ready();await p.waitForSelector('body.panelFloating');
   assert.equal(await p.innerText('#fontValue'),'20px');
   await click('#panelToggle');await p.waitForSelector('#panelEdge');
   await click('#fontValue');assert.equal(await p.innerText('#fontValue'),'18px');
   await click('#panelReset');
   await click('#settings');assert.equal(await p.inputValue('#deepseekKey'),'');
   assert.equal(await p.inputValue('#deepseekModel'),'deepseek-v4-pro');
   assert.match(await p.innerText('#deepseekState'),/已保存到本地/);
   await click('#gptPreferences summary');
   assert.equal(await p.inputValue('#key'),'');assert.match(await p.innerText('#gptState'),/已保存到本地/);
   p.once('dialog',d=>d.dismiss());await click('#clearGpt');
   assert(fs.existsSync(localFile('openai')));
   const removeKey=async (button,name)=>{
     p.once('dialog',d=>d.accept());
     await click(button);await p.waitForSelector(button,{state:'hidden'});
     assert(await p.isVisible('#dialog'));assert(!fs.existsSync(localFile(name)));
   };
   await removeKey('#clearGpt','openai');
   assert(fs.existsSync(localFile('deepseek')));assert(fs.existsSync(localFile('google')));
   await click('#cancel');
   await p.reload();await ready();await click('#settings');await click('#gptPreferences summary');
   assert.match(await p.innerText('#gptState'),/未设置/);
   assert.match(await p.innerText('#deepseekState'),/已保存到本地/);
   await removeKey('#clearDeepseek','deepseek');
   await click('#googlePreferences summary');
   await removeKey('#clearGoogle','google');
   assert.deepEqual(fs.readdirSync(dir),[]);
   await click('#cancel');
   assert.deepEqual(errors,[]);
   console.log('PASS: Plain key files, cancellation, immediate per-file deletion, reload, panel features.');
 }finally{proc.stdin.end();if(browser)await browser.close()}
}
test().catch(e=>{console.error(e);process.exitCode=1})
