import {installPanel} from './panel.mjs';
import {installAnnotations} from './annotations.mjs';
import {initLibrary,readPDF} from './library.mjs';
import {installSelection} from './selection.mjs';
import {installRotation} from './rotation.mjs';
import {installSettings} from './settings.mjs';
import {post} from './connection.mjs';
import * as pdf from '/pdfjs/build/pdf.min.mjs';
pdf.GlobalWorkerOptions.workerSrc='/pdfjs/build/pdf.worker.min.mjs';
const $=id=>document.getElementById(id),view=$('view'),pages=$('pages'),store=localStorage;
let timer,current,doc,num=1,scale=1,autoFit=true,observer,version=0,opening=0,engine=store.engine||'google',serial=0;
function toast(s){$('notice').textContent=s;$('notice').hidden=false;clearTimeout(timer);timer=setTimeout(()=>$('notice').hidden=true,3600)}
const annotations=installAnnotations({getCurrent:()=>current,post,toast,translateText:explicitTranslation});
const rotation=installRotation({getPage:()=>num,turn:()=>{resetSelection();layout()},jump,toast});
const sizes=new Map();
const position=id=>Number(store['page:'+id])||1;
function setCurrent(f){
 current=f;
 $('title').textContent=f.displayName || f.name;
 $('title').title=f.path;
}
function closePaper(){
 resetSelection();
 ++opening;++version;observer?.disconnect();doc?.destroy();doc=null;current=null;
 sizes.clear();rotation.load(null,0);
 annotations.reset();pages.replaceChildren();delete store.last;
 $('title').textContent='文献阅读器';$('title').title='';
 $('empty').hidden=false;document.querySelector('nav').hidden=true;
 document.body.classList.remove('focused');$('focus').textContent='专注阅读';
 $('clear').click();
}
async function openPaper(f){
 const ticket=++opening;
 try{
 const task=pdf.getDocument({data:await readPDF(f.path),cMapUrl:'/pdfjs/cmaps/',cMapPacked:true,standardFontDataUrl:'/pdfjs/standard_fonts/',wasmUrl:'/pdfjs/wasm/',isEvalSupported:false});
 task.onPassword=(update)=>{const pw=prompt('请输入 PDF 打开密码');if(pw)update(pw);else task.destroy()};
 const next=await task.promise,first=await next.getPage(1);
 if(ticket!==opening){next.destroy();return}
 resetSelection();
 observer?.disconnect();doc?.destroy();doc=next;setCurrent(f);num=Math.min(position(f.id),doc.numPages);store.last=f.id;
 $('empty').hidden=true;document.querySelector('nav').hidden=false;$('page').max=doc.numPages;$('total').textContent='/ '+doc.numPages;
 sizes.clear();rememberSize(first);rotation.load(f.id,doc.numPages);
 $('clear').click();autoFit=true;layout();annotations.reset();
 }catch(e){if(ticket===opening)toast('无法打开文献，请检查 PDF 文件或密码。')}
}
let fitWidth;
function rememberSize(page){
 const {width,height}=page.getViewport({scale:1});
 sizes.set(page.pageNumber,{width,height});
}
// Fit each page independently, including documents with mixed orientations.
function sizePage(box,n){
 const angle=rotation.angle(n),original=sizes.get(n)||sizes.get(1);
 const width=angle%180?original.height:original.width;
 const height=angle%180?original.width:original.height;
 const factor=autoFit?Math.max(.2,Math.min(2,fitWidth/width)):scale;
 box.dataset.rotation=angle;
 box.factor=factor;
 box.style.width=width*factor+'px';box.style.height=height*factor+'px';
 box.style.setProperty('--scale-factor',factor);
 if(n===doc.numPages)pages.style.paddingBottom=(n===1?16:Math.max(16,view.clientHeight-height*factor-17))+'px';
 if(n===num)showZoom(box);
 return factor;
}
function showZoom(box){
 if(autoFit)scale=box.factor;
 $('zoom').textContent=Math.round(box.factor*100)+'%';
}
function layout(){
 if(!doc)return;annotations.dismiss();observer?.disconnect();const v=++version;
 fitWidth=view.clientWidth-30;
 scale=Math.max(.2,Math.min(4,scale));
 for(const box of pages.children)box.job?.cancel();
 pages.replaceChildren();
 observer=new IntersectionObserver(entries=>{for(const e of entries){
 if(v!==version)return;
 const box=e.target;if(e.isIntersecting&&!box.childElementCount)paint(box,v);
 else if(!e.isIntersecting&&box.childElementCount){box.job?.cancel();box.replaceChildren()}
 }},{root:view,rootMargin:'650px 0px'});
 const group=document.createDocumentFragment();
 for(let i=1;i<=doc.numPages;i++){
   const box=document.createElement('div');box.className='sheet';box.dataset.n=i;
   sizePage(box,i);group.append(box);observer.observe(box);
 }
 pages.append(group);
 jump(num)
}
async function paint(box,v){
 const canvas=document.createElement('canvas'),layer=document.createElement('div');layer.className='textLayer';box.append(canvas,layer);
 try{
 const page=await doc.getPage(+box.dataset.n);if(v!==version||!box.contains(canvas))return;
 rememberSize(page);
 const factor=sizePage(box,page.pageNumber);
 const vp=page.getViewport({scale:factor,rotation:(page.rotate+Number(box.dataset.rotation))%360});
 const ratio=Math.min(2,Math.max(1.5,devicePixelRatio),Math.sqrt(12000000/(vp.width*vp.height)));
 box.style.setProperty('--total-scale-factor',factor*vp.userUnit);
 canvas.width=Math.round(vp.width*ratio);canvas.height=Math.round(vp.height*ratio);
 box.job=page.render({canvasContext:canvas.getContext('2d'),viewport:vp,transform:[ratio,0,0,ratio,0,0]});
 await box.job.promise;if(!box.contains(canvas))return;
 const content=await page.getTextContent();
 if(v!==version||!box.contains(canvas))return;
 // Chinese browser UI can select a fixed-width CJK fallback for Latin
 // characters even when PDF.js measured proportional glyphs on its canvas.
 layer.lang=content.lang||'en';
 const textLayer=new pdf.TextLayer({textContentSource:content,container:layer,viewport:vp});
 await textLayer.render();
 if(v!==version||!box.contains(layer))return;
 // Read all widths first to avoid triggering repeated layouts on dense pages.
 const items=content.items.filter(item=>item.str!==undefined);
 const factors=textLayer.textDivs.map((span,i)=>{
   const item=items[i];
   if(!item?.str||!item.width||content.styles[item.fontName]?.vertical||span.style.getPropertyValue('--rotate'))return 0;
   const bounds=span.getBoundingClientRect();
   const width=vp.rotation%180?bounds.height:bounds.width;
   const expected=item.width*vp.scale*vp.userUnit;
   if(width<.1||Math.abs(width-expected)<.4)return 0;
   return (Number(span.style.getPropertyValue('--scale-x'))||1)*expected/width;
 });
 factors.forEach((k,i)=>{if(k>0&&Number.isFinite(k))textLayer.textDivs[i].style.setProperty('--scale-x',k)});
 annotations.paint(box);
 if(!layer.textContent.trim()&&+box.dataset.n===num)toast('此页没有可选文字，扫描件需先做 OCR')
 }catch(e){if(e.name!=='RenderingCancelledException'&&v===version&&box.isConnected){console.error(e);toast('页面加载失败，请重新打开文献')}}
}
function setPage(n){
 num=n;store['page:'+current.id]=n;
 if(document.activeElement!==$('page'))$('page').value=n;
 showZoom(pages.children[n-1]);rotation.update();
}
function jump(n){if(!doc)return;n=Math.min(doc.numPages,Math.max(1,Math.round(+n)||1));view.scrollTop=pages.children[n-1].offsetTop-pages.offsetTop;setPage(n)}
view.onscroll=()=>{
 if(!doc)return;
 let lo=0,hi=pages.children.length-1;
 while(lo<hi){
   const m=Math.ceil((lo+hi)/2);
   const threshold=Math.min(view.clientHeight*.35,pages.children[m-1].offsetHeight*.5);
   if(pages.children[m].offsetTop-pages.offsetTop<=view.scrollTop+threshold)lo=m;else hi=m-1;
 }
 if(num!==lo+1)setPage(lo+1);
};
$('page').onchange=e=>{e.target.blur();jump(e.target.value)};$('page').onkeydown=e=>{if(e.key==='Enter')e.target.blur()};
$('prev').onclick=()=>jump(num-1);$('next').onclick=()=>jump(num+1);
for(const [id,k] of [['plus',1.15],['minus',1/1.15]])$(id).onclick=()=>{scale*=k;autoFit=false;layout()};
$('fit').onclick=()=>{autoFit=true;layout()};$('focus').onclick=()=>{$('focus').textContent=document.body.classList.toggle('focused')?'退出专注':'专注阅读';layout()};
let resize;window.onresize=()=>{clearTimeout(resize);resize=setTimeout(()=>{if(autoFit)layout()},200)};
const src=$('source'),out=$('result');
const automatic=$('automatic'),manual=$('manual');
// Changing the preference must never submit a previous selection.
if(store.translationMode==='automatic') automatic.checked=true;
else manual.checked=true;
for(const radio of [automatic,manual]){
 radio.onchange=()=>{
  if(!radio.checked)return;
  store.translationMode=radio.value;
  toast(automatic.checked?'选区稳定后将自动发送选文进行翻译。':'点击「翻译」或按 Ctrl + Enter 后才会发送选文。');
 };
}
function lang(){return $('direction').value==='auto'?((src.value.match(/[\u3400-\u9fff]/g)||[]).length*3>(src.value.match(/[a-z]/ig)||[]).length?'en':'zh-CN'):$('direction').value}
const engines={google:'Google',deepseek:'DeepSeek',gpt:'ChatGPT'};
const dsModels={'deepseek-flash':'Flash','deepseek-v4-pro':'V4 Pro'};
const dsModel=()=>Object.hasOwn(dsModels,store.deepseekModel)?store.deepseekModel:'deepseek-flash';
if(!Object.hasOwn(engines,engine))engine='google';
// Keep the last successful output and its language intact while a new selection
// is being prepared. Changing a status must not reset the output's scroll position.
let completed=null;
const progress=$('translationStatus');
const languageLabel=l=>l==='en'?'英文译文':'中文译文';
function translationMessage(message,failed=false){
 progress.hidden=!completed||!message;
 progress.textContent=completed?message:'';
 progress.classList.toggle('failure',!!completed&&failed);
 out.classList.toggle('failure',!completed&&failed);
 if(!completed)out.textContent=message;
 $('copy').disabled=!completed;
 $('target').textContent=languageLabel(completed?.lang||lang());
}
function update(){
 serial++;
 $('retryTranslation').hidden=true;
 $('length').textContent=src.value.length+' / 5000';
 $('go').disabled=!src.value.trim();
 if(completed){
   const same=completed.source===src.value&&completed.lang===lang()&&completed.engine===engine;
   translationMessage(same?'':'下方为上次译文，新译文完成后会自动替换。');
 }else translationMessage(src.value?'点击翻译或按 Ctrl + Enter。':'选中文字后，译文将在这里显示。');
 $('website').textContent=engine==='google'?'在 Google 翻译中打开 ↗':'复制翻译指令并打开 '+engines[engine]+' ↗';
 for(const id of Object.keys(engines)){
   $(id).classList.toggle('active',engine===id);
   $(id).setAttribute('aria-pressed',String(engine===id));
 }
 const status=$('engineStatus');
 status.hidden=engine==='google'&&!settings.ready('google');
 if(engine==='google')status.textContent='Google Cloud Translation · 按用量计费 ›';
 else{
   const model=engine==='deepseek'?dsModels[dsModel()]:(store.model||'gpt-4.1-mini');
   status.textContent=(settings.ready(engine)?model+' · '+settings.state(engine):'设置 '+engines[engine]+' API Key 或使用下方网页')+' ›';
 }
}
function choose(t,auto=true){
 if(t.length>5000){toast('请分段选取，每次最多 5000 字符');return}
 src.value=t;update();
 
 if(auto&&automatic.checked)translate();
}
const resetSelection=installSelection({pages,toast,onModeChange:annotations.dismiss,onSelect(text){
 annotations.selection(text);
 if(!annotations.isNotes()&&!document.body.classList.contains('focused')){
   if(text.length<=5000)choose(text);
   else{src.value='';update();translationMessage('选文超过 5000 字符，可直接标注，翻译请分段选择。',true)}
 }
},onPreview(text,count){
 const preview=$('continuousPreview');
 preview.hidden=!count;
 preview.textContent=count?'已选 '+count+' 段 · '+text.length+' 字符　'+(text.length>96?'…':'')+text.slice(-96):'';
},onContinuous(text){
 const focused=document.body.classList.contains('focused');
 const previewOnly=focused||annotations.isNotes();
 annotations.dismiss();annotations.showTab(false);
 if(focused)$('focus').click();
 choose(text,!previewOnly);
}});
src.oninput=update;$('direction').onchange=update;
$('clear').onclick=()=>{completed=null;src.value='';update()};
for(const id of Object.keys(engines))$(id).onclick=()=>{
 if(id!==engine){store.engine=engine=id;update()}
};
const targetPane=$('right');
function textDrag(event){
 const types=event.dataTransfer.types;
 return types.includes('text/plain')&&!types.includes('Files')&&!types.includes('application/x-leaf-doc');
}
targetPane.addEventListener('dragover',e=>{
 if(!textDrag(e))return;
 e.preventDefault();e.dataTransfer.dropEffect='copy';targetPane.classList.add('dragText');
});
function clearTextDrag(){targetPane.classList.remove('dragText')}
targetPane.addEventListener('dragleave',e=>{if(!targetPane.contains(e.relatedTarget))clearTextDrag()});
document.addEventListener('dragend',clearTextDrag);
targetPane.addEventListener('drop',e=>{
 clearTextDrag();
 if(!textDrag(e))return;
 e.preventDefault();e.stopPropagation();
 const text=e.dataTransfer.getData('text/plain').trim();
 if(!text)return;
 if(text.length>5000)return toast('请分段拖入，每次最多 5000 个字符。');
 const fromNotes=annotations.isNotes();
 annotations.dismiss();annotations.showTab(false);getSelection().removeAllRanges();
 if(text===src.value.trim()&&!fromNotes&&!out.classList.contains('failure')&&!progress.classList.contains('failure'))return;
 choose(text,!fromNotes);
});

function explicitTranslation(text) {
 if(text.length>5000)return toast('请分段选取，每次最多 5000 字符');
 if(document.body.classList.contains('focused'))$('focus').click();
 annotations.dismiss();annotations.showTab(false);
 if(text)choose(text,false);
 getSelection().removeAllRanges();
 translate();
}
async function translate(){
 if(!src.value.trim()||$('go').disabled)return;
 const n=++serial;
 $('retryTranslation').hidden=true;
 if(engine!=='google'&&!settings.ready(engine)){
   translationMessage('请先在「翻译与 API」中填写 '+(engine==='deepseek'?'DeepSeek':'OpenAI')+' API Key，或使用下方网页翻译。',true);
   return;
 }
 $('go').disabled=true;
 translationMessage(completed?'正在翻译新选文，下方为上次译文。':'正在翻译…');
 const waiting=setTimeout(()=>{
  if(n===serial)translationMessage(completed?'正在等待新译文，仍可阅读和复制上次译文。':'正在等待译文，请稍候…');
 },4000);
 function fail(message){
   translationMessage((completed?'已保留上次译文。':'')+message,true);
   $('retryTranslation').hidden=false;
 }
 try {
   const body={text:src.value,lang:lang(),engine};
   if(engine==='gpt')body.model=store.model||'gpt-4.1-mini';
   if(engine==='deepseek')body.model=dsModel();
   const r=await post(engine==='deepseek'?'translate/deepseek':'translate',body,{isCurrent:()=>n===serial});
   if(n!==serial)return;
   if(r?.error||typeof r?.text!=='string'||!r.text.trim()){
     fail(r?.error||'未收到有效译文，请重试。');
     return;
   }
   completed={source:body.text,lang:body.lang,engine:body.engine};
   out.textContent=r.text;out.scrollTop=0;
   translationMessage('');
 } catch(error) {
   if(n!==serial)return;
   fail(error.code==='OUTCOME_UNKNOWN'?'翻译已发出，但未收到结果。为避免重复计费，未自动重发。':'未收到完整译文，请稍后再试。');
 } finally {
   clearTimeout(waiting);
   if(n===serial)$('go').disabled=false;
 }
}
$('go').onclick=$('retryTranslation').onclick=translate;
document.addEventListener('keydown',e=>{
 if(document.querySelector('dialog[open]'))return;
 if(e.ctrlKey&&e.key==='Enter'){
   const selection=getSelection();
   const fromPDF=!selection.isCollapsed&&pages.contains(selection.anchorNode)&&pages.contains(selection.focusNode);
   if(!fromPDF&&annotations.isNotes())return;
   e.preventDefault();
   explicitTranslation(fromPDF?selection.toString().trim():'');
 }
 if(e.key==='Escape'&&document.body.classList.contains('focused'))$('focus').click();
});
$('website').onclick=async()=>{if(engine==='google')window.open('https://translate.google.com/?sl=auto&tl='+lang()+'&text='+encodeURIComponent(src.value)+'&op=translate','_blank','noopener,noreferrer');
 else{if(src.value.trim()){try{await navigator.clipboard.writeText('请将以下学术文本翻译为'+(lang()==='en'?'英文':'简体中文')+'，保留公式和引用，只返回译文：\n'+src.value);toast('已复制，请在 '+engines[engine]+' 中粘贴并发送')}catch{toast('无法复制，请手动复制选文')}}window.open(engine==='deepseek'?'https://chat.deepseek.com/':'https://chatgpt.com/','_blank','noopener,noreferrer')}};
$('copy').onclick=async()=>{await navigator.clipboard.writeText(out.textContent);toast('译文已复制')};
const settings=await installSettings({post,dsModel,changed:update});
$('engineStatus').onclick=$('settings').onclick=()=>settings.open(engine);
update();
installPanel({onResize:()=>{if(autoFit&&doc)layout()},toast});
initLibrary({getCurrent:()=>current,openPaper,closePaper,setCurrent,toast}).catch(error=>toast(error.message));
