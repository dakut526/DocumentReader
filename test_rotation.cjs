// Run with node test_rotation.cjs. Only the throwaway --test library is used.
const {chromium}=require('playwright-core');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
process.chdir(__dirname);

function fixture(){
  return execFileSync('python',['-B','-c',`
import io,sys
from reportlab.pdfgen.canvas import Canvas
buffer=io.BytesIO()
pdf=Canvas(buffer,pagesize=(500,700))
for first,second in [('First fragment','Vertical selection'),('Second page','Last fragment')]:
    pdf.setFont('Helvetica',18)
    pdf.drawString(60,420,first)
    pdf.drawString(60,360,second)
    pdf.showPage()
pdf.save()
sys.stdout.buffer.write(buffer.getvalue())
`],{windowsHide:true});
}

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
    const p=await browser.newPage({viewport:{width:1440,height:840},serviceWorkers:'block'});
    p.setDefaultTimeout(8000);
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.context().route(/^https?:\/\//,route=>{
      const u=new URL(route.request().url());
      if(u.origin===url&&!u.pathname.startsWith('/translate'))return route.continue();
      errors.push('Unexpected network request '+u.pathname);
      return route.abort();
    });
    const sheet=n=>p.locator('.sheet[data-n="'+n+'"]');
    const line=text=>sheet(1).locator('.textLayer span').filter({hasText:text}).first();
    const mark=color=>sheet(1).locator('.markRect[data-color="'+color+'"]').first();
    const page=n=>p.waitForFunction(n=>document.getElementById('page').value===String(n),n);
    const checkAngles=async(first,second)=>{
      await p.waitForFunction(expected=>[...document.querySelectorAll('#pages .sheet')]
        .map(el=>el.dataset.rotation).join(',')===expected,[first,second].join(','));
      await line('First fragment').waitFor();
      const bounds=await sheet(1).boundingBox();
      assert(Math.abs(bounds.width/bounds.height-(first%180?700/500:500/700))<.01,
        'Wrong aspect ratio at '+first+' degrees');
    };
    const rotate=async(action,scope)=>{
      await p.click('#rotate');
      await p.waitForSelector('#rotationMenu');
      if(scope)await p.selectOption('#rotationScope',scope);
      else assert.equal(await p.inputValue('#rotationScope'),'page');
      await p.click('#rotate'+action);
      await p.waitForSelector('#rotationMenu',{state:'hidden'});
    };
    // Use real pointer input both before and after rotating the page.
    const select=async(text,vertical)=>{
      const r=await line(text).boundingBox();
      assert.equal(r.height>r.width,vertical);
      const x=vertical?r.x+r.width/2:r.x+1;
      const y=vertical?r.y+1:r.y+r.height/2;
      await p.mouse.move(x,y);
      await p.mouse.down();
      await p.mouse.move(vertical?x:r.x+r.width-1,vertical?r.y+r.height-1:y,{steps:12});
      await p.mouse.up();
      await p.waitForSelector('#markTools');
      assert.equal(await p.inputValue('#source'),text);
    };
    const aligned=async(text,color)=>{
      await mark(color).waitFor();
      const r=await line(text).boundingBox(),m=await mark(color).boundingBox();
      assert(Math.abs(r.x+r.width/2-m.x-m.width/2)<5 &&
             Math.abs(r.y+r.height/2-m.y-m.height/2)<5 &&
             Math.abs(Math.max(r.width,r.height)-Math.max(m.width,m.height))<4,
             'Misaligned '+text+' '+JSON.stringify({r,m}));
      return m;
    };
    await p.goto(url);
    await p.waitForSelector('#add:enabled');
    const buffer=fixture(),name='Rotate.pdf';
    await p.setInputFiles('#pick',{name,mimeType:'application/pdf',buffer});
    await line('First fragment').waitFor();
    await checkAngles(0,0);
    const root=await p.evaluate(async()=>(await (await fetch('/library/list',{method:'POST',
      headers:{'X-Reader':document.querySelector('[name=token]').content},body:'{}'})).json()).root);
    assert.equal(path.basename(root),'Library');
    const local=path.join(root,name);
    assert.deepEqual(fs.readFileSync(local),buffer);
    const modified=fs.statSync(local,{bigint:true}).mtimeNs;
    await select('First fragment',false);
    await p.click('#markTools [data-color=green]');
    await aligned('First fragment','green');
    await rotate('Right');
    await checkAngles(90,0);
    await aligned('First fragment','green');
    await select('Vertical selection',true);
    await p.click('#addNote');
    await p.click('#noteDialog [data-color=blue]');
    await p.fill('#noteText','Rotated note');
    await p.click('#saveMark');
    await aligned('Vertical selection','blue');
    await p.reload();
    await checkAngles(90,0);
    await aligned('First fragment','green');
    await aligned('Vertical selection','blue');
    await rotate('Half','page');
    await checkAngles(270,0);
    await aligned('Vertical selection','blue');
    await rotate('Left','page');
    await checkAngles(180,0);
    await aligned('First fragment','green');
    const blue=await aligned('Vertical selection','blue');
    await p.mouse.click(blue.x+blue.width/2,blue.y+blue.height/2);
    await p.waitForSelector('#noteDialog');
    assert.equal(await p.inputValue('#noteText'),'Rotated note');
    await p.click('#cancelMark');
    await rotate('Reset','page');
    await checkAngles(0,0);
    await aligned('Vertical selection','blue');
    await p.keyboard.press('ArrowRight');
    await page(2);
    await p.keyboard.press('ArrowLeft');
    await page(1);
    await rotate('Left','all');
    await checkAngles(270,270);
    await aligned('First fragment','green');
    await rotate('Reset','all');
    await checkAngles(0,0);
    await p.reload();
    await checkAngles(0,0);
    await aligned('Vertical selection','blue');
    assert.deepEqual(fs.readFileSync(local),buffer);
    assert.equal(fs.statSync(local,{bigint:true}).mtimeNs,modified);
    assert.deepEqual(errors,[]);
    console.log('PASS: page and document rotations, keyboard navigation, rotated text, saved highlights and notes, reset and untouched PDF.');
  }finally{
    proc.stdin.end();
    if(browser)await browser.close();
  }
}
test().catch(e=>{console.error(e);process.exitCode=1});
