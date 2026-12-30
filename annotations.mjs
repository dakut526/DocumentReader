// Stored coordinates refer to the page as opened, before any reader rotation.
const $ = id => document.getElementById(id);
const colors = {yellow:'黄色', green:'绿色', blue:'蓝色', pink:'粉色', purple:'紫色'};
const clamp = n => Math.min(1, Math.max(0,n));
function turn({x,y,w,h},degrees){
  // Coordinates are fractions of the page, so a quarter turn swaps the axes
  // even for non-square pages and at different zoom levels.
  switch((degrees+360)%360){
    case 90: return {x:clamp(1-(y+h)),y:x,w:h,h:w};
    case 180:return {x:clamp(1-(x+w)),y:clamp(1-(y+h)),w,h};
    case 270:return {x:y,y:clamp(1-(x+w)),w:h,h:w};
    default: return {x,y,w,h};
  }
}
function displayed(box,rect){
  return turn(rect,+box.dataset.rotation||0);
}
function element(tag, cls, text) {
  const node=document.createElement(tag);
  if(cls) node.className=cls;
  if(text!=null) node.textContent=text;
  return node;
}
function button(text,cls,run) {
  const node=element('button',cls,text);
  node.type='button'; node.onclick=run;
  return node;
}
function palette(container, action, selected, caption) {
  container.replaceChildren();
  for(const [color,label] of Object.entries(colors)){
    const swatch=button('', 'swatch', ()=>action(color));
    swatch.dataset.color=color;
    swatch.title=caption+label;
    swatch.setAttribute('aria-label',swatch.title);
    if(selected!=null)swatch.setAttribute('aria-pressed',String(selected===color));
    container.append(swatch);
  }
}
function pageLabel(mark){
  const first=mark.rects[0].page, last=mark.rects.at(-1).page;
  return '第 '+(first===last?first:first+'–'+last)+' 页';
}
function extractRects(pages){
  const selection=getSelection();
  if(!selection.rangeCount||selection.isCollapsed)return [];
  const range=selection.getRangeAt(0), result=[];
  if(!pages.contains(range.startContainer)||!pages.contains(range.endContainer))return [];
  // Read ranges of text nodes only. Parent spans in PDF.js may cover a whole
  // block, which would otherwise create oversized or doubled highlights.
  for(const layer of pages.querySelectorAll('.textLayer')){
    if(!range.intersectsNode(layer))continue;
    const box=layer.closest('.sheet'), page=+box.dataset.n;
    const bounds=box.getBoundingClientRect(), angle=+box.dataset.rotation||0;
    const aspect=angle%180 ? bounds.width/bounds.height : bounds.height/bounds.width;
    const parts=[];
    const walker=document.createTreeWalker(layer,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      if(!range.intersectsNode(node))continue;
      const r=document.createRange();
      r.setStart(node,range.startContainer===node?range.startOffset:0);
      r.setEnd(node,range.endContainer===node?range.endOffset:node.length);
      for(const b of r.getClientRects()){
        if(b.width<.2||b.height<.2)continue;
        const x=clamp((b.left-bounds.left)/bounds.width),y=clamp((b.top-bounds.top)/bounds.height);
        const w=clamp((b.right-bounds.left)/bounds.width)-x,h=clamp((b.bottom-bounds.top)/bounds.height)-y;
        if(w<=0||h<=0)continue;
        // Merge neighboring spans in original reading order. After a quarter
        // turn, a line of text runs vertically on the screen.
        const rect=turn({x,y,w,h},-angle);
        const prev=parts.at(-1);
        const gap=rect.h*aspect*.4;
        if(prev && Math.abs(prev.y-rect.y)<rect.h*.22 && Math.abs(prev.y+prev.h-rect.y-rect.h)<rect.h*.22 &&
            rect.x<prev.x+prev.w+gap && rect.x+rect.w>=prev.x-gap){
          const right=Math.max(prev.x+prev.w,rect.x+rect.w);
          prev.x=Math.min(prev.x,rect.x);
          prev.w=clamp(right-prev.x);
        }else parts.push({page,...rect});
      }
    }
    for(const part of parts)result.push(part);
  }
  return result;
}
function samePassage(a,b){
  if(a.text!==b.text)return false;
  const x=a.rects[0],y=b.rects[0];
  return x.page===y.page && Math.abs(x.x-y.x)<.004 && Math.abs(x.y-y.y)<.004;
}

export function installAnnotations({getCurrent,post,toast,translateText}) {
  const pages=$('pages'),view=$('view'),tools=$('markTools'),dialog=$('noteDialog');
  const channel=new BroadcastChannel('leaf-annotations');
  let marks=[], selected=null, editing=null, colorFilter='', located='', inFlight=false;
  let revision=0, paperId=null, locateTimer;
  const isNotes=()=>!$('notesPane').hidden;
  const defaultColor=()=>Object.hasOwn(colors,localStorage.markColor)?localStorage.markColor:'yellow';
  function showTab(notes){
    $('notesPane').hidden=!notes;$('translationPane').hidden=notes;
    $('translateTab').setAttribute('aria-pressed',String(!notes));
    $('notesTab').setAttribute('aria-pressed',String(notes));
    $('right').scrollTop=0;
    if(notes)renderList();
  }
  $('translateTab').onclick=()=>showTab(false);
  $('notesTab').onclick=()=>showTab(true);
  function dismiss(){
    tools.hidden=true;
    selected=null;
  }
  function paint(box){
    box.querySelector('.markLayer')?.remove();
    if(!box.querySelector('.textLayer')||!marks.length)return;
    const overlay=element('div','markLayer');
    overlay.setAttribute('aria-hidden','true');
    const page=+box.dataset.n;
    for(const m of marks){
      for(const r of m.rects){
        if(r.page!==page)continue;
        const node=element('div','markRect');
        node.classList.toggle('commented',!!m.note);
        node.classList.toggle('located',m.id===located);
        node.dataset.color=m.color;node.dataset.markId=m.id;
        const {x,y,w,h}=displayed(box,r);
        Object.assign(node.style,{left:x*100+'%',top:y*100+'%',width:w*100+'%',height:h*100+'%'});
        overlay.append(node);
      }
    }
    if(overlay.childElementCount)box.append(overlay);
  }
  function repaint(){
    for(const layer of pages.querySelectorAll('.textLayer'))paint(layer.closest('.sheet'));
  }
  function locate(m){
    const box=pages.children[m.rects[0].page-1];
    if(!box)return toast('此页暂时不可用。');
    const rect=displayed(box,m.rects[0]);
    const pos=box.getBoundingClientRect(),v=view.getBoundingClientRect();
    view.scrollTop+=pos.top-v.top+rect.y*pos.height-v.height*.28;
    if(pos.width>v.width||pos.left<v.left||pos.right>v.right)
      view.scrollLeft+=pos.left-v.left+(rect.x+rect.w/2)*pos.width-v.width/2;
    located=m.id;repaint();renderList();
    clearTimeout(locateTimer);
    locateTimer=setTimeout(()=>{located='';repaint();renderList()},2000);
  }
  function renderList(){
    $('noteCount').textContent=marks.length;
    if(!isNotes())return;
    const list=$('noteList'),filter=$('noteFilter');
    const all=button('全部','allNotes',()=>{colorFilter='';renderList()});
    all.setAttribute('aria-pressed',String(!colorFilter));
    palette(filter,c=>{colorFilter=colorFilter===c?'':c;renderList()},colorFilter,'筛选');
    filter.prepend(all);
    list.replaceChildren();
    const q=$('searchNotes').value.trim().toLowerCase();
    for(const m of marks){
      if(colorFilter&&m.color!==colorFilter)continue;
      if(q&&!(m.text+'\n'+m.note).toLowerCase().includes(q))continue;
      const card=element('article','noteCard');
      card.dataset.color=m.color;card.classList.toggle('chosen',m.id===located);
      const head=element('div','row');
      head.append(button(pageLabel(m)+'  ↗','locateMark',()=>locate(m)),
                  button(m.note?'编辑批注':'添加批注','editMark',()=>edit(m)));
      const quote=element('blockquote','',m.text);
      quote.onclick=()=>locate(m);quote.title='点击定位原文';
      card.append(head,quote);
      if(m.note)card.append(element('p','',m.note));
      list.append(card);
    }
    if(!list.childElementCount)list.append(element('p','hint',marks.length?'没有匹配的高亮或批注。':'选中 PDF 文字后，点色块保存高亮，或点「批注」添加笔记。点击这里的摘录可回到原文。'));
  }
  $('searchNotes').oninput=renderList;
  function apply(data){
    marks=data.marks.sort((a,b)=>{
      const x=a.rects[0],y=b.rects[0];
      return x.page-y.page||x.y-y.y||x.x-y.x;
    });
    repaint();renderList();
  }
  async function request(action,body={}){
    const f=getCurrent();
    if(!f)throw Error('请先打开文献。');
    const data=await post('library/'+action,{id:f.id,path:f.path,...body});
    if(data.error)throw Error(data.error);
    if(!Array.isArray(data.marks))throw Error('暂时无法读取批注。');
    return data;
  }
  async function reload(){
    if(!paperId||inFlight)return;
    const seq=++revision;
    try{const data=await request('annotations');if(seq===revision)apply(data)}
    catch(e){if(seq===revision)toast(e.message)}
  }
  function reset(){
    revision++;paperId=getCurrent()?.id||null;
    dismiss();marks=[];located='';editing=null;
    if(dialog.open)dialog.close();
    $('searchNotes').value='';colorFilter='';renderList();repaint();
    if(paperId)reload();
  }
  channel.onmessage=e=>{if(e.data===paperId)reload()};
  window.addEventListener('leaf-reconnected',()=>{if(!dialog.open)reload()});
  async function save(mark,remove=false){
    if(inFlight||!mark)return;
    const id=paperId,modal=dialog.open;
    ++revision;inFlight=true;
    $('saveMark').disabled=$('deleteMark').disabled=$('cancelMark').disabled=true;
    tools.inert=true;
    try{
      const data=await request(remove?'unmark':'mark',remove?{markId:mark.id}:{mark});
      channel.postMessage(id);
      if(id!==paperId)return;
      if(!remove)localStorage.markColor=mark.color;
      if(modal)dialog.close();
      dismiss();getSelection().removeAllRanges();
      if(colorFilter&&colorFilter!==mark.color)colorFilter='';
      apply(data);
      toast(remove?'已删除标注':mark.note?'批注已保存到本地':'高亮已保存到本地');
    }catch(e){
      if(paperId===id){
        if(modal)$('noteError').textContent=e.message;
        else toast(e.message);
      }
    }finally{
      inFlight=false;tools.inert=false;
      $('saveMark').disabled=$('deleteMark').disabled=$('cancelMark').disabled=false;
      if(paperId!==id)reload();
    }
  }
  function edit(m){
    if(!m||inFlight||dialog.open)return;
    const existing=marks.some(item=>item.id===m.id);
    editing={...m};dismiss();
    $('noteHeading').textContent=existing?'编辑标注':'添加批注';
    $('deleteMark').hidden=!existing;
    $('notePage').textContent=pageLabel(m);
    $('noteText').value=m.note;
    $('noteError').textContent='';
    $('noteQuote').textContent=m.text;
    function setColor(color){
      editing.color=color;
      $('noteQuote').dataset.color=color;
      palette($('editColors'),setColor,color,'选择');
    }
    setColor(m.color);
    dialog.showModal();$('noteText').focus();
  }
  $('noteForm').onsubmit=e=>{
    e.preventDefault();
    if(editing)save({...editing,note:$('noteText').value.trim()});
  };
  $('noteText').onkeydown=e=>{
    if(e.ctrlKey&&e.key==='Enter'){e.preventDefault();e.stopPropagation();$('noteForm').requestSubmit()}
  };
  $('cancelMark').onclick=()=>dialog.close();
  dialog.oncancel=e=>{if(inFlight)e.preventDefault()};
  dialog.onclose=()=>{editing=null;$('noteQuote').textContent='';$('noteText').value=''};
  $('deleteMark').onclick=()=>{if(confirm('删除这处高亮及其批注？PDF 文件不会被修改。'))save(editing,true)};
  $('addNote').onclick=()=>edit(selected);
  $('translateSelection').onclick=()=>{
    if(!selected)return;
    const text=selected.text;dismiss();showTab(false);translateText(text);
  };
  palette($('quickColors'),color=>{if(selected)save({...selected,color})},null,'高亮为');
  function selection(text){
    if(!paperId||inFlight||dialog.open)return;
    if(text.length>20000)return toast('选文过长，请分段标注。');
    const rects=extractRects(pages);
    if(!rects.length)return;
    if(rects.length>2000)return toast('选区过大，请分段标注。');
    const item={id:crypto.randomUUID(),text,rects,note:'',color:defaultColor()};
    selected=marks.find(m=>samePassage(m,item))||item;
    tools.hidden=false;
    const v=view.getBoundingClientRect(),w=tools.offsetWidth,h=tools.offsetHeight;
    // The first line can be below the last one on a rotated page.
    let top=Infinity,bottom=-Infinity,left,bounds,page;
    for(const r of rects){
      const box=pages.children[r.page-1];
      if(page!==r.page){page=r.page;bounds=box.getBoundingClientRect()}
      const rect=displayed(box,r);
      const y=bounds.top+rect.y*bounds.height,end=y+rect.h*bounds.height;
      if(end<v.top||y>v.bottom)continue;
      top=Math.min(top,y);bottom=Math.max(bottom,end);
      left??=bounds.left+(rect.x+rect.w/2)*bounds.width-w/2;
    }
    if(left===undefined)return dismiss();
    const above=top-h-8,below=bottom+8;
    tools.style.left=Math.max(6,Math.min(innerWidth-w-6,Math.max(v.left+5,Math.min(v.right-w-5,left))))+'px';
    tools.style.top=Math.max(6,Math.min(innerHeight-h-6,above>v.top?above:Math.min(below,v.bottom-h-5)))+'px';
  }
  // Overlays never intercept selection. A stationary click on a marked
  // passage opens its editor; dragging across it still selects new text.
  let down=null,clickTimer;
  document.addEventListener('pointerdown',e=>{
    clearTimeout(clickTimer);
    if(!tools.contains(e.target))dismiss();
    down=e.button===0&&pages.contains(e.target)?[e.clientX,e.clientY]:null;
  },true);
  pages.addEventListener('click',e=>{
    if(!down||e.detail!==1||Math.hypot(e.clientX-down[0],e.clientY-down[1])>3||!getSelection().isCollapsed)return;
    const box=e.target.closest('.sheet');
    if(!box)return;
    const b=box.getBoundingClientRect();
    const {x,y}=turn({x:(e.clientX-b.left)/b.width,y:(e.clientY-b.top)/b.height,w:0,h:0},-box.dataset.rotation);
    const hit=marks.findLast(m=>m.rects.some(r=>r.page===+box.dataset.n&&x>=r.x&&x<=r.x+r.w&&y>=r.y&&y<=r.y+r.h));
    if(hit)clickTimer=setTimeout(()=>{if(box.isConnected&&getSelection().isCollapsed)edit(hit)},285);
  });
  window.addEventListener('resize',dismiss);
  view.addEventListener('scroll',()=>{clearTimeout(clickTimer);dismiss()});
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape')dismiss();
    if(!selected||dialog.open||e.isComposing)return;
    if(e.altKey&&e.code==='KeyH'){e.preventDefault();save({...selected,color:defaultColor()})}
    if(e.altKey&&e.code==='KeyN'){e.preventDefault();edit(selected)}
  });
  return {reset,paint,selection,dismiss,isNotes,showTab};
}

