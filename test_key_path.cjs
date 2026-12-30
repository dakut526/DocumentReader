// Exercise directory changes in the disposable --test library. The system
// picker is intercepted so the test never displays a dialog on the desktop.
const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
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
    const ds='fixture-only-ds-82',oa='fixture-only-oa-46',other='fixture-only-unrelated-19';
    const sensitive=text=>[ds,oa,other].some(key=>text.includes(key));
    const errors=[];
    let picked='',moves=0;
    p.setDefaultTimeout(8000);
    p.on('pageerror',e=>errors.push(e.message));
    await p.context().route(/^https?:\/\//,async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==url||u.pathname.startsWith('/translate')){
        errors.push('Unexpected destination');
        return route.abort();
      }
      if(u.pathname==='/keys/directory')++moves;
      if(sensitive(req.url())||(u.pathname!=='/keys/update'&&sensitive(req.postData()||''))){
        errors.push('Unexpected credential in request');
      }
      if(u.pathname==='/keys/browse')return route.fulfill({json:{directory:picked}});
      if(u.pathname.startsWith('/keys/')){
        const response=await route.fetch({maxRedirects:0});
        if(sensitive(await response.text()))errors.push('Credential in settings response');
        return route.fulfill({response});
      }
      return route.continue();
    });
    const click=id=>p.click('#'+id);
    const open=async()=>{
      await p.waitForSelector('#add:enabled');
      await click('settings');
      await p.waitForSelector('#keyLocation:not(:empty)');
    };
    const edit=async()=>{
      if(!await p.isVisible('#keyDirectory'))await click('changeKeyDir');
      await p.waitForSelector('#keyDirectory');
    };
    const confirm=async(id,accept)=>{
      const handle=p.waitForEvent('dialog').then(async d=>{
        const type=d.type(),leaked=sensitive(d.message());
        await (accept?d.accept():d.dismiss());
        assert.equal(type,'confirm');assert(!leaked);
      });
      await Promise.all([handle,click(id)]);
    };
    const apply=async()=>{
      const response=p.waitForResponse(r=>r.url()===url+'/keys/directory'&&r.request().method()==='POST');
      await Promise.all([response,confirm('applyKeyDir',true)]);
    };
    const location=async expected=>{
      await p.waitForSelector('#keyDirectory',{state:'hidden'});
      assert.equal((await p.textContent('#keyLocation')).trim(),expected);
      assert.equal(await p.inputValue('#deepseekKey'),'');
      assert.equal(await p.inputValue('#key'),'');
      assert(!sensitive(await p.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))));
    };

    await p.goto(url);
    await p.waitForSelector('#add:enabled');
    await click('deepseek');
    await open();
    const dir=(await p.innerText('#keyLocation')).trim(),root=path.dirname(dir);
    assert(path.isAbsolute(dir));
    assert.equal(path.basename(dir),'.leaf-private');
    assert.match(path.basename(root),/^tmp[\w-]+$/i);
    assert(fs.statSync(path.join(root,'Library')).isDirectory());
    for(const name of ['deepseek.key','openai.key','google.key'])assert(!fs.existsSync(path.join(dir,name)));
    const moved=fs.mkdtempSync(path.join(root,'临时目录 密钥 '));
    const conflict=fs.mkdtempSync(path.join(root,'冲突目录 '));
    const key=(d,name)=>path.join(d,name+'.key');
    const read=(d,name)=>fs.readFileSync(key(d,name),'utf8');
    const absent=(d,name)=>assert(!fs.existsSync(key(d,name)));
    fs.writeFileSync(key(conflict,'openai'),other,{flag:'wx'});
    const unrelated=path.join(moved,'unrelated.txt');
    fs.writeFileSync(unrelated,'unchanged',{flag:'wx'});
    await p.fill('#deepseekKey',ds);
    if(!await p.isVisible('#key'))await click('gptPreferences summary');
    await p.fill('#key',oa);
    await click('save');
    await p.waitForSelector('#dialog',{state:'hidden'});
    assert.equal(read(dir,'deepseek'),ds);assert.equal(read(dir,'openai'),oa);

    await open();await edit();
    await p.screenshot({path:'key-directory-preview.png'});
    await p.fill('#keyDirectory',moved);
    await confirm('applyKeyDir',false);
    assert.equal(moves,0);
    absent(moved,'deepseek');absent(moved,'openai');
    await edit();
    await p.fill('#keyDirectory',conflict);
    await apply();
    await p.waitForSelector('#settingsError:not(:empty)');
    assert.equal(read(conflict,'openai'),other);absent(conflict,'deepseek');
    assert.equal(read(dir,'deepseek'),ds);assert.equal(read(dir,'openai'),oa);
    assert.equal((await p.textContent('#keyLocation')).trim(),dir);

    await edit();picked=moved;
    await click('browseKeyDir');
    await p.waitForFunction(value=>document.getElementById('keyDirectory').value===value,moved);
    await apply();await location(moved);
    assert.equal(read(moved,'deepseek'),ds);assert.equal(read(moved,'openai'),oa);
    absent(dir,'deepseek');absent(dir,'openai');
    await p.reload();await open();await location(moved);
    await confirm('clearDeepseek',true);
    await p.waitForSelector('#clearDeepseek',{state:'hidden'});
    absent(moved,'deepseek');assert.equal(read(moved,'openai'),oa);
    await edit();await click('defaultKeyDir');
    await p.waitForFunction(value=>document.getElementById('keyDirectory').value===value,dir);
    await apply();await location(dir);
    absent(moved,'openai');absent(dir,'deepseek');
    assert.equal(read(dir,'openai'),oa);
    assert.equal(fs.readFileSync(unrelated,'utf8'),'unchanged');
    await p.reload();await open();await location(dir);
    assert.equal(moves,3);
    assert.deepEqual(errors,[]);
    console.log('PASS: key directory picker, cancel, conflict, migration, reload, per-file deletion and restore.');
  }finally{
    try{if(browser)await browser.close()}finally{proc.stdin.end()}
  }
}
test().catch(error=>{console.error(error);process.exitCode=1});
