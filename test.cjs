// Integration tests use a temporary library on a separate random port.
const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
process.chdir(__dirname);
async function test(){
 const proc=spawn('python',['-B','reader.pyw','--test'],{windowsHide:true,stdio:['pipe','pipe','inherit'],env:{...process.env,DEEPSEEK_API_KEY:'',OPENAI_API_KEY:'fake-test-key'}});
 let b,p;
 try {
 const url=String((await once(proc.stdout,'data'))[0]).trim();
 assert.match(url,/^http:\/\/127.0.0.1:\d+$/);assert.notEqual(url,'http://127.0.0.1:18763');
 b=await chromium.launch({channel:'msedge',headless:true});
 p=await b.newPage({viewport:{width:1440,height:900}});
 const errors=[];
 p.on('pageerror',e=>{errors.push(e.message);console.log('error',e.message)});
 p.on('console',m=>{if(m.type()==='error'&&!m.text().includes('400 (Bad Request)'))console.log(m.text().slice(0,150))});
 p.setDefaultTimeout(6500);
 const ready=async()=>{await p.waitForSelector('#add:enabled')};
 const click=sel=>p.click(sel), folder=name=>'.folder[data-path="'+name+'"]', file=name=>'.doc[data-path="'+name+'"]';
 const wait=sel=>p.waitForSelector(sel);
 const menu=async(sel,cmd)=>{await click(sel+' .dots');await click('#menu .'+cmd);await wait('#operation[open]')};
 const ok=async()=>{await click('#opOK');await p.waitForSelector('#operation',{state:'hidden'});await ready()};
 const create=async(name,parent='')=>{await click('#create');await p.fill('#opName',name);await p.selectOption('#destination',parent);await ok()};
 const list=()=>p.evaluate(async()=> (await fetch('/library/list',{method:'POST',headers:{'X-Reader':document.querySelector('[name=token]').content},body:'{}'})).json());
 const source=fs.readFileSync('sample.pdf');
 await p.goto(url);await ready();
 const root=(await list()).root;assert.equal(path.basename(root),'Library');
 assert.equal((await p.request.post(url+'/library/delete',{data:{path:'x'}})).status(),403);
 const line=p.locator('.textLayer span').filter({hasText:'Infrared and visible'}).first();
 await line.waitFor();const rect=await line.boundingBox();
 const drag=async distance=>{await p.mouse.move(rect.x+1,rect.y+7);await p.mouse.down();await p.mouse.move(rect.x+1+distance,rect.y+7,{steps:6});await p.mouse.up()};
 const requests=[];let firstAttempt=true;
 await p.route(url+'/translate',r=>{
   requests.push(r.request().postDataJSON());
   if(firstAttempt){firstAttempt=false;return r.fulfill({json:{error:'模拟临时连接超时'}})}
   return r.fulfill({json:{text:'测试译文'}});
 });
 assert(await p.isChecked('#manual'));
 await drag(5);await p.waitForTimeout(420);assert.equal(await p.inputValue('#source'),'');
 await drag(rect.width-3);await p.waitForTimeout(90);assert.equal(await p.inputValue('#source'),'');
 await p.waitForFunction(()=>document.querySelector('#source').value.startsWith('Infrared'));
 await p.waitForTimeout(400);assert.equal(requests.length,0);
 await click('#go');await wait('#retryTranslation');
 assert.equal(requests.length,1);
 await click('#retryTranslation');await p.waitForFunction(()=>document.querySelector('#result').textContent==='测试译文');
 assert.equal(requests.length,2);assert.deepEqual(requests[0],requests[1]);requests.length=0;
 await p.check('#automatic');assert.equal(requests.length,0);
 await p.reload();await ready();await line.waitFor();assert(await p.isChecked('#automatic'));
 await line.dblclick({position:{x:16,y:7}});
 await p.waitForFunction(()=>document.querySelector('#result').textContent==='测试译文');
 assert.equal(requests.length,1);assert.equal(requests[0].text,'Infrared');
 await click('#gpt');await click('#settings');await p.fill('#key','fake-file-key');await click('#save');
 await p.waitForSelector('#dialog',{state:'hidden'});await click('#go');
 await wait('#go:enabled');
 await p.waitForFunction(()=>document.querySelector('#result').textContent==='测试译文');
 assert.equal(requests[1].engine,'gpt');
 await click('#clear');await p.check('#manual');await click('#google');
 console.log('Selection, automatic translation and engine switching ok (mocked network)');
 await menu('.doc','remove');await click('#opCancel');await wait('.doc');
 await menu('.doc','remove');await ok();await wait('#empty');
 await p.reload();await ready();assert.equal((await list()).files.length,0);
 assert(await p.isChecked('#manual'));
 console.log('Example removal persisted');
 await create('图像融合');await create('待读');await create('论文精读','图像融合');
 assert(fs.statSync(path.join(root,'图像融合','论文精读')).isDirectory());
 const pdf=name=>({name,mimeType:'application/pdf',buffer:source});
 await p.setInputFiles('#pick',[pdf('Paper 01.pdf'),pdf('文献二.pdf')]);
 await wait(file('图像融合/论文精读/Paper 01.pdf'));await ready();
 await menu(file('图像融合/论文精读/Paper 01.pdf'),'edit');
 await p.fill('#opName','图像融合研究');await ok();
 assert.equal(await p.innerText('#title'),'图像融合研究');
 assert(!fs.existsSync(path.join(root,'图像融合','论文精读','图像融合研究.pdf')));
 await p.reload();await ready();
 for(const term of ['图像融合研究','Paper 01']){
   await p.fill('#search',term);assert.equal(await p.innerText('.doc .filename'),'图像融合研究');
 }
 await menu(file('图像融合/论文精读/Paper 01.pdf'),'move');
 await p.selectOption('#destination','待读');await ok();
 await wait(file('待读/Paper 01.pdf'));
 assert.deepEqual(fs.readFileSync(path.join(root,'待读','Paper 01.pdf')),source);
 await p.dragAndDrop('.doc .read',folder('图像融合')+' .filter');await wait(file('图像融合/Paper 01.pdf'));
 await menu(folder('图像融合'),'edit');await p.fill('#opName','红外与可见光');await ok();
 await click(folder('*')+' .filter');await wait(file('红外与可见光/Paper 01.pdf'));
 assert.equal(await p.innerText('.doc.active .filename'),'图像融合研究');
 await line.waitFor();await p.waitForSelector('#notice',{state:'hidden'});
 await p.screenshot({path:'preview-v21.png'});
 await menu('.doc.active','edit');await click('.restoreTitle');await ok();
 assert.equal(await p.innerText('.doc.active .filename'),'Paper 01');
 console.log('Folders, imports, rename, menu and drag moves ok');
 await menu(folder('红外与可见光'),'remove');
 assert.match(await p.innerText('#warning'),/2 份 PDF/);
 await p.screenshot({path:'delete-preview.png'});
 await click('#opCancel');
 const base=path.join(root,'红外与可见光');assert(fs.existsSync(base));
 await menu(folder('红外与可见光'),'remove');
 fs.writeFileSync(path.join(base,'notes.txt'),'test');
 await click('#opOK');await wait('#opError:not(:empty)');assert(fs.existsSync(base));await click('#opCancel');
 await menu(folder('红外与可见光'),'remove');assert.match(await p.innerText('#warning'),/1 个其他文件/);await ok();
 assert(!fs.existsSync(base));assert(fs.existsSync(path.join(root,'待读')));assert.deepEqual(fs.readFileSync('sample.pdf'),source);
 console.log('Cancelled, stale, and confirmed delete ok');
 await p.evaluate(async bytes=>{const db=await new Promise((ok,no)=>{const q=indexedDB.open('leaf-reader',1);q.onsuccess=()=>ok(q.result);q.onerror=no});
 const t=db.transaction('papers','readwrite');t.objectStore('papers').put({name:'旧文库.pdf',id:'old-id',file:new File([new Uint8Array(bytes)],'旧文库.pdf')});
 await new Promise((ok,no)=>{t.oncomplete=ok;t.onerror=no});db.close();localStorage.last='old-id'},[...source]);
 await p.reload();await ready();await p.reload();await ready();assert.equal((await list()).files.length,1);
 await wait(file('旧文库.pdf'));await menu('.doc','remove');await ok();await p.reload();await ready();assert.equal((await list()).files.length,0);
 console.log('Legacy migrated once; deletion preserved');
 const paper=fs.readdirSync('..').find(x=>x.endsWith('.pdf')&&!x.includes('(1)'));
 if(paper){
   await p.setInputFiles('#pick',path.join('..',paper));await ready();
   await wait('#next');await click('#next');await wait('.sheet:nth-child(2) .textLayer span');
   await menu('.doc','move');await p.selectOption('#destination','待读');await ok();
   await p.reload();await ready();assert.equal(await p.inputValue('#page'),'2');console.log('Multi-page PDF progress ok');
 }
 assert.deepEqual(errors,[]);
 console.log('PASS')
 }catch(e){if(p&&process.env.LEAF_DEBUG)await p.screenshot({path:'failed-ui.png'});throw e}
 finally{proc.stdin.end();if(b)await b.close()}
}
test().catch(e=>{console.error(e);process.exitCode=1});

