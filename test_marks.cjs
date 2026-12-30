// Run with node test_marks.cjs. No permanent library or online translation is used.
const { chromium } = require('playwright-core');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.chdir(__dirname);

function fingerprint(file) {
  return { bytes: fs.readFileSync(file), modified: fs.statSync(file, {bigint: true}).mtimeNs };
}

async function test() {
  const source = fingerprint('sample.pdf');
  const proc = spawn('python', ['-B', 'reader.pyw', '--test'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env:{...process.env,DEEPSEEK_API_KEY:'',OPENAI_API_KEY:'',GOOGLE_TRANSLATE_API_KEY:''}
  });
  let browser;
  try {
    const url = String((await once(proc.stdout, 'data'))[0]).trim();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(url, 'http://127.0.0.1:18763');
    browser = await chromium.launch({channel: 'msedge', headless: true});
    const page = await browser.newPage({viewport: {width: 1440, height: 900}});
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.route(/^https?:\/\//, route => {
      const u = new URL(route.request().url());
      if (u.origin === url && u.pathname !== '/translate') return route.continue();
      errors.push('Unexpected network request: ' + u.pathname);
      return route.abort();
    });

    const line = page.locator('#pages .textLayer span').filter({hasText: 'Infrared and visible'}).first();
    const green = page.locator('.markRect[data-color=green]').first();
    const pink = page.locator('.markRect[data-color=pink]').first();
    const dialog = page.locator('#noteDialog');
    const note = '对照阅读：红外传感器记录热辐射，可见光相机保留纹理和色彩。';
    const ready = async () => {
      await page.waitForSelector('#add:enabled');
      await line.waitFor();
    };
    const record = (action, payload={}) => page.evaluate(async ({action, payload}) => {
      const res = await fetch('/library/' + action, {
        method: 'POST',
        headers: {'X-Reader': document.querySelector('[name=token]').content, 'Content-Type': 'application/json'},
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw Error('Library ' + action + ' returned ' + res.status);
      return res.json();
    }, {action, payload});
    await page.goto(url);
    await ready();
    const library = await record('list');
    assert.equal(path.basename(library.root), 'Library');
    assert.equal(library.files.length, 1);
    const sample = library.files[0];
    assert.equal(path.basename(sample.path), sample.path);
    const copy = path.join(library.root, sample.path);
    const original = fingerprint(copy);
    assert.deepEqual(original.bytes, source.bytes);
    const marks = async () => (await record('annotations', {id: sample.id, path: sample.path})).marks;
    assert.equal((await marks()).length, 0);
    assert(await page.isChecked('#manual'));

    const r = await line.boundingBox();
    await page.mouse.move(r.x + 1, r.y + r.height / 2);
    await page.mouse.down();
    await page.mouse.move(r.x + r.width - 1, r.y + r.height / 2, {steps: 14});
    await page.mouse.up();
    await page.waitForSelector('#markTools');
    assert(Math.abs(r.width / (await page.locator('.sheet').first().boundingBox()).width - 0.708)<0.01,'Selected line must stop at the last visible glyph');
    await page.screenshot({path:'selection-preview.png'});
    await page.click('#markTools [data-color=green]');
    await green.waitFor();
    const rect = await green.boundingBox();
    assert(Math.abs(rect.width-r.width)<2);
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await dialog.waitFor();
    await page.fill('#noteText', note);
    await page.click('#saveMark');
    await dialog.waitFor({state: 'hidden'});
    await green.waitFor();
    const initial = await marks();
    assert.equal(initial.length, 1);
    assert.match(initial[0].text, /^Infrared and visible/);
    assert.equal(initial[0].note, note);
    assert.equal(initial[0].color, 'green');
    assert.equal(initial[0].rects[0].page, 1);
    assert.deepEqual(fingerprint(copy), original);
    console.log('Selected real PDF text, saved a green highlight and note, PDF untouched');

    await page.reload();
    await ready();
    await green.waitFor();
    const normalWidth = (await line.boundingBox()).width;
    await page.click('#plus');
    await page.waitForFunction(width =>
      Array.from(document.querySelectorAll('#pages .textLayer span')).some(el =>
        el.textContent.includes('Infrared and visible') && el.getBoundingClientRect().width > width * 1.05),
      normalWidth);
    await green.waitFor();
    const zoomed = await line.boundingBox(), markBox = await green.boundingBox();
    assert(Math.abs(zoomed.width-markBox.width)<2);
    assert(Math.abs(zoomed.y + zoomed.height/2 - markBox.y - markBox.height/2) < zoomed.height,
           'Highlight has shifted off the line after zoom');
    assert(Math.abs(zoomed.x - markBox.x) < 12, 'Highlight has shifted horizontally after zoom');
    await page.click('#notesTab');
    const card = page.locator('.noteCard').filter({hasText: note});
    await card.waitFor();
    await card.locator('.editMark').click();
    await dialog.waitFor();
    assert.equal(await page.inputValue('#noteText'), note);
    await page.click('#noteDialog [data-color=pink]');
    await page.click('#saveMark');
    await dialog.waitFor({state: 'hidden'});
    await pink.waitFor();
    await card.waitFor();
    const changed = await marks();
    assert.equal(changed.length, 1);
    assert.equal(changed[0].id, initial[0].id);
    assert.equal(changed[0].color, 'pink');
    assert.equal(changed[0].note, note);
    assert.deepEqual(fingerprint(copy), original);
    await page.mouse.move(1, 1);
    await page.locator('#notice').waitFor({state: 'hidden'});
    await page.screenshot({path: 'notes-preview.png'});
    console.log('Restored after reload and zoom, recolored the saved annotation');

    await card.locator('.editMark').click();
    await dialog.waitFor();
    let confirmed = false;
    page.once('dialog', async prompt => {
      confirmed = prompt.type() === 'confirm';
      await prompt.accept();
    });
    await page.click('#deleteMark');
    await dialog.waitFor({state: 'hidden'});
    assert(confirmed, 'Missing delete confirmation');
    await pink.waitFor({state: 'detached'});
    assert.equal((await marks()).length, 0);
    await page.reload();
    await ready();
    assert.equal(await page.locator('.markRect').count(), 0);
    assert.deepEqual(fingerprint(copy), original);
    assert.deepEqual(fingerprint('sample.pdf'), source);
    await page.check('#automatic');
    await page.click('#notesTab');
    await line.dblclick({position:{x:15,y:9}});
    await page.waitForSelector('#markTools');
    await page.click('#addNote');
    await page.click('#noteDialog [data-color=blue]');
    await page.fill('#noteText','单词批注');
    await page.click('#saveMark');
    await page.waitForSelector('.markRect[data-color=blue]');
    const word = (await marks())[0];
    assert.equal(word.text,'Infrared');
    assert(word.rects[0].w>.06&&word.rects[0].w<.12);
    await page.click('#noteFilter [data-color=pink]');
    assert.equal(await page.locator('.noteCard').count(),0);
    await page.click('#noteFilter [data-color=blue]');
    await page.click('.locateMark');
    await page.waitForSelector('.markRect.located');
    await page.fill('#searchNotes','单词');
    assert.equal(await page.locator('.noteCard').count(),1);
    await page.click('.doc .dots');await page.click('#menu .remove');
    await page.waitForSelector('#warning');
    assert.match(await page.innerText('#warning'), /1 条高亮/);
    await page.click('#opCancel');
    assert.deepEqual(fingerprint(copy),original);
    console.log('Single word, annotation mode privacy, note filtering, navigation, and delete preview ok');
    assert.deepEqual(errors, []);
    console.log('Confirmed delete persisted, template and library PDF bytes and timestamps unchanged. PASS');
  } finally {
    proc.stdin.end();
    if (browser) await browser.close();
  }
}

test().catch(err => { console.error(err); process.exitCode = 1; });
