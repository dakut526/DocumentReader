// Run with node test_selection.cjs. Only a temporary library and mocked translation are used.
const {chromium} = require('playwright-core');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const assert = require('node:assert/strict');
process.chdir(__dirname);

// An in-memory two-page PDF exercises the real text layers and viewport recycling.
function pdf() {
  const page = id => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 700] ' +
    '/Resources << /Font << /F1 5 0 R >> >> /Contents ' + id + ' 0 R >>';
  const stream = lines => {
    const text = 'BT /F1 18 Tf 60 420 Td 30 TL ' + lines.map(s => '(' + s + ') Tj').join(' T* ') + ' ET\n';
    return '<< /Length ' + text.length + ' >>\nstream\n' + text + 'endstream';
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>', page(6), page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream(['First fragment', 'Separate line']), stream(['Second page'])
  ];
  let data = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const entry = String(data.length).padStart(10,'0') + ' 00000 n \n';
    data += (i+1) + ' 0 obj\n' + object + '\nendobj\n';
    return entry;
  });
  return Buffer.from(data + 'xref\n0 8\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF\n');
}

async function test() {
  const proc = spawn('python',['-B','reader.pyw','--test'],{windowsHide:true,stdio:['pipe','pipe','inherit'],
    env:{...process.env,DEEPSEEK_API_KEY:'',OPENAI_API_KEY:'',GOOGLE_TRANSLATE_API_KEY:''}});
  let browser;
  try {
    const url = String((await once(proc.stdout,'data'))[0]).trim();
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(url,'http://127.0.0.1:18763');
    browser = await chromium.launch({channel:'msedge',headless:true});
    const p = await browser.newPage({viewport:{width:1440,height:900}});
    p.setDefaultTimeout(8000);
    const errors = [], requests = [];
    p.on('pageerror',e => errors.push(e.message));
    await p.route(/^https?:\/\//,r => {
      const u = new URL(r.request().url());
      if (u.origin !== url) { errors.push('Unexpected network request'); return r.abort(); }
      if (u.pathname !== '/translate') return r.continue();
      requests.push(r.request().postDataJSON().text);
      return r.fulfill({json:{text:'测试译文'}});
    });
    const key = p.keyboard, mouse = p.mouse;
    const line = s => p.locator('#pages .textLayer span').filter({hasText:s}).first();
    const mode = () => p.getAttribute('#readingMode','data-mode');
    const top = () => p.locator('#view').evaluate(v => v.scrollTop);
    const drag = async (name,dy=0) => {
      const r = await line(name).boundingBox();
      assert(r);
      const y = r.y + r.height/2;
      await mouse.move(r.x+1,y);
      await mouse.down();
      await mouse.move(r.x+r.width-1,y+dy,{steps:8});
      await mouse.up();
    };
    await p.goto(url);
    await p.waitForSelector('#add:enabled');
    await p.setInputFiles('#pick',{name:'TwoPages.pdf',mimeType:'application/pdf',buffer:pdf()});
    await line('First fragment').waitFor();
    assert.equal(await mode(),'select');
    await p.focus('#source');
    await key.press('m');
    assert.equal(await p.inputValue('#source'),'m');
    await p.click('#clear');
    await key.press('m');
    assert.equal(await mode(),'pan');
    const start = await top();
    await drag('First fragment',-130);
    assert((await top()) > start+100);
    assert.equal(await p.inputValue('#source'),'');
    await p.click('#readingMode');
    assert.equal(await mode(),'select');
    assert(await p.isChecked('#manual'));
    await key.down('Shift');
    await drag('First fragment');
    await drag('Separate line');
    assert.match(await p.innerText('.selectionHint'),/已选 2 段/);
    await mouse.wheel(0,2500);
    await p.waitForFunction(() => document.querySelector('#page').value==='2');
    await line('Second page').waitFor();
    await drag('Second page');
    assert.match(await p.innerText('.selectionHint'),/已选 3 段/);
    await key.up('Shift');
    assert.equal(await p.inputValue('#source'),'First fragment Separate line Second page');
    assert.deepEqual(requests,[]);
    await p.click('#clear');
    await p.check('#automatic');
    await line('Second page').click();
    for (const cancel of ['Escape','blur','finish']) {
      await key.down('Shift');
      await drag('Second page');
      assert.match(await p.innerText('.selectionHint'),/已选 1 段/);
      await p.waitForTimeout(400);
      assert.deepEqual(requests,[]);
      if (cancel==='Escape') await key.press('Escape');
      if (cancel==='blur') await p.evaluate(() => window.dispatchEvent(new Event('blur')));
      await key.up('Shift');
      if (cancel!=='finish') {
        await p.waitForTimeout(400);
        assert.deepEqual(requests,[]);
      }
    }
    await p.waitForFunction(() => document.querySelector('#result').textContent==='测试译文');
    assert.deepEqual(requests,['Second page']);
    await key.press('m');
    assert.equal(await mode(),'pan');
    await p.reload();
    await line('Second page').waitFor();
    assert.equal(await mode(),'pan');
    await key.down('Shift');
    await drag('Second page');
    assert.match(await p.innerText('#continuousPreview'),/Second page/);
    await key.up('Shift');
    await p.waitForFunction(() => document.querySelector('#result').textContent==='测试译文');
    assert.deepEqual(requests,['Second page','Second page']);
    assert.equal(await mode(),'pan');
    assert(await p.isHidden('#continuousPreview'));
    assert.deepEqual(errors,[]);
    console.log('PASS: M, hand scrolling, Shift+wheel, cross-page selection, manual/automatic, Escape and blur.');
  } finally {
    proc.stdin.end();
    if (browser) await browser.close();
  }
}
test().catch(e => { console.error(e); process.exitCode=1; });
