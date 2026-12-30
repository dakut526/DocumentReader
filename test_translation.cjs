// Exercise delayed and out-of-order replies without using any real translator.
const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const {once,EventEmitter}=require('node:events');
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
    p.setDefaultTimeout(8000);
    const errors=[],pending=new EventEmitter();
    p.on('pageerror',e=>errors.push(e.message));
    await p.context().route(/^https?:\/\//,route=>{
      const u=new URL(route.request().url());
      if(u.origin!==url || (u.pathname.startsWith('/translate')&&u.pathname!=='/translate')){
        errors.push('Unexpected destination: '+u.pathname);
        return route.abort();
      }
      if(u.pathname!=='/translate')return route.continue();
      if(!pending.emit('request',route)){
        errors.push('Unexpected translation request');
        return route.abort();
      }
    });
    // Keep clipboard checks inside this test page.
    await p.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{
      value:{writeText:async value=>{window.lastCopy=value}}
    }));
    const click=s=>p.click(s);
    async function start(action){
      const next=once(pending,'request',{signal:AbortSignal.timeout(9000)});
      const [[route]]=await Promise.all([next,action()]);
      assert.equal(route.request().postDataJSON().engine,'google');
      return route;
    }
    async function reply(route,json){
      const req=route.request();
      if(req.failure())return; // Superseded requests may have been aborted.
      const finished=p.waitForEvent('requestfinished',other=>other===req);
      await Promise.all([finished,route.fulfill({json})]);
      await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    }
    async function retained(expected){
      assert.equal(await p.textContent('#result'),expected);
      assert(await p.isEnabled('#copy'));
      assert(await p.isVisible('#result'));
    }
    async function selectLine(prefix){
      const line=p.locator('.textLayer span').filter({hasText:prefix}).first();
      await line.waitFor();
      const r=await line.boundingBox(),y=r.y+r.height/2;
      await p.mouse.move(r.x+1,y);
      await p.mouse.down();
      await p.mouse.move(r.x+r.width-1,y,{steps:8});
      await p.mouse.up();
      await p.waitForFunction(s=>document.getElementById('source').value.startsWith(s),prefix);
    }

    await p.goto(url);
    await p.waitForSelector('#add:enabled');
    assert(await p.isChecked('#manual'));
    await selectLine('Infrared and visible');
    const first='红外图像和可见光图像记录了同一场景的不同特征。',second='第二段完整译文',latest='最近一段的译文';
    await reply(await start(()=>click('#go')),{text:first});
    await retained(first);

    // A new source, a pending translation, and a failed request all preserve copying.
    await selectLine('The infrared sensor');
    await retained(first);
    const failed=await start(()=>click('#go'));
    await retained(first);
    await p.waitForSelector('#translationStatus');
    await click('#rotate');
    await p.waitForSelector('#rotationMenu');
    await p.screenshot({path:'rotation-preview.png'});
    await click('#rotate');
    await click('#copy');
    assert.equal(await p.evaluate(()=>window.lastCopy),first);
    await reply(failed,{error:'模拟翻译服务超时'});
    await p.waitForSelector('#retryTranslation');
    await retained(first);
    assert(await p.isVisible('#translationStatus'));

    const empty=await start(()=>click('#retryTranslation'));
    await retained(first);
    await reply(empty,{text:'   '});
    await p.waitForSelector('#retryTranslation');
    await retained(first);
    const retried=await start(()=>click('#retryTranslation'));
    await retained(first);
    await reply(retried,{text:second});
    await retained(second);
    assert(await p.isHidden('#retryTranslation'));

    // Real PDF selections in automatic mode race; only the newest reply should win.
    await p.check('#automatic');
    const stale=await start(()=>selectLine('preserves fine textures'));
    await retained(second);
    const newest=await start(()=>selectLine('a reader locate'));
    await retained(second);
    await reply(newest,{text:latest});
    await retained(latest);
    await reply(stale,{text:'过期响应'});
    await retained(latest);

    await p.check('#manual');
    await p.fill('#source','Unfinished passage');
    const cleared=await start(()=>click('#go'));
    await retained(latest);
    await click('#clear');
    const placeholder=await p.textContent('#result');
    assert.notEqual(placeholder,latest);
    await reply(cleared,{text:'清空之后返回的响应'});
    assert.equal(await p.textContent('#result'),placeholder);
    assert.equal(await p.inputValue('#source'),'');
    assert(await p.isDisabled('#copy'));
    assert.deepEqual(errors,[]);
    console.log('PASS: keep/copy prior translation through selection, waiting, errors, retry, empty or stale responses and explicit clear.');
  }finally{
    proc.stdin.end();
    if(browser)await browser.close();
  }
}
test().catch(e=>{console.error(e);process.exitCode=1});
