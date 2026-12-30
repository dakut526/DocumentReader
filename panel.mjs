// The panel keeps its own geometry. Only changes to the PDF viewport need
// a fit-width recalculation; moving a floating panel never re-renders a PDF.
export function installPanel({onResize, toast}) {
  const $ = id => document.getElementById(id);
  const right = $('right'), main = right.parentElement;
  if ($('panelDrag')) return;
  const tabs = right.querySelector('.sideTabs');
  const key = 'leaf.panel.v1';
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.round(n)));
  let settings = {}, drag = null;
  try { settings = JSON.parse(localStorage.getItem(key)) || {}; } catch {}
  const number = (name, fallback) => Number.isFinite(settings[name]) ? settings[name] : fallback;
  const defaultFont = 18;
  let font = clamp(number('font',defaultFont),13,30);
  let state = {
    floating:settings.floating === true, dock:number('dock',0), bottom:number('bottom',0),
    w:number('w',0), h:number('h',0), x:number('x',null), y:number('y',null)
  };
  function persist() {
    try { localStorage.setItem(key, JSON.stringify({...state,font})); } catch {}
  }
  function make(tag, id, label, text) {
    const el = document.createElement(tag);
    el.id = id;
    if (tag === 'button') el.type = 'button';
    if (label) { el.title = label; el.setAttribute('aria-label',label); }
    if (text) el.textContent = text;
    return el;
  }
  function draw(parent, d) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns,'svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const path = document.createElementNS(ns,'path');
    path.setAttribute('d',d);
    svg.append(path);parent.replaceChildren(svg);
  }
  const handle = make('div','panelDrag','拖动面板，双击切换浮窗与停靠');
  handle.setAttribute('role','presentation');
  const toggle = make('button','panelToggle');
  const reset = make('button','panelReset','还原面板布局');
  draw(reset,'M4 10a8 8 0 1 1 1.5 7M4 4v6h6');
  const buttons = make('div','panelControls');
  buttons.append(toggle,reset);
  tabs.prepend(handle);
  tabs.append(buttons);
  const edge = make('div','panelEdge','拖动调整面板大小，双击还原');
  const corner = make('div','panelCorner','拖动调整浮窗大小');
  for (const el of [edge,corner]) {
    el.tabIndex=0;
    el.setAttribute('role','separator');
    el.setAttribute('aria-controls','right');
    main.append(el);
  }
  const minus = make('button','fontMinus','减小译文字号','A−');
  const plus = make('button','fontPlus','增大译文字号','A+');
  const value = make('button','fontValue','恢复默认字号');
  const fonts = make('div','translationFonts','译文字号');
  fonts.setAttribute('role','group');
  fonts.append(minus,value,plus);
  $('target').after(fonts);
  function changeFont(next) {
    font=clamp(next,13,30);
    right.style.setProperty('--translation-font',font+'px');
    right.style.setProperty('--source-font',Math.max(13,font-2)+'px');
    value.textContent=font+'px';
    value.setAttribute('aria-label','字号 '+font+' 像素，点击恢复默认字号');
    minus.disabled=font===13;
    plus.disabled=font===30;
    persist();
  }
  minus.onclick=()=>changeFont(font-1);
  plus.onclick=()=>changeFont(font+1);
  value.onclick=()=>changeFont(defaultFont);
  changeFont(font);
  // Keep the result in view on short screens as well as in small float windows.
  const result=$('result');
  result.tabIndex=0;
  new MutationObserver(()=>{
    result.scrollTop=0;
    if ($('translationPane').hidden || $('copy').disabled || result.offsetHeight===0) return;
    const panel=right.getBoundingClientRect(), output=result.getBoundingClientRect();
    if (output.top>panel.bottom-90 || output.top<panel.top+tabs.offsetHeight) {
      right.scrollTop+=output.top-panel.top-tabs.offsetHeight-48;
    }
  }).observe(result,{childList:true});

  let floatingMode;
  function drawPanel() {
    const vw=window.innerWidth,vh=window.innerHeight;
    const small=vw<=650;
    const room=main.clientHeight;
    const shelfWidth=vw>975 ? $('shelf').offsetWidth : 0;
    const dockMax=Math.max(290,Math.min(820,vw-shelfWidth-365));
    const dock=clamp(state.dock || Math.max(310,Math.min(vw*.31,540)),290,dockMax);
    const bottom=clamp(state.bottom || room*.44,Math.min(166,room*.46),Math.max(1,room*.72));
    const margin=6;
    const top=vh>480?70:margin;
    const w=clamp(state.w||Math.max(dock,450),305,Math.min(940,vw-2*margin));
    const h=clamp(state.h||Math.max(510,vh*.81),330,vh-top-margin);
    const x=clamp(state.x??(vw-w-22),margin,vw-w-margin);
    const y=clamp(state.y??(top+(vh-top-h)/2),top,vh-h-margin);
    const vars={'dock-width':dock,'dock-height':bottom,'float-width':w,'float-height':h,'float-x':x,'float-y':y};
    for(const [name,n] of Object.entries(vars))main.style.setProperty('--'+name,n+'px');
    if (state.floating!==floatingMode) {
      floatingMode=state.floating;
      document.body.classList.toggle('panelFloating',floatingMode);
      toggle.title=floatingMode?'停靠面板':'浮动面板';
      toggle.setAttribute('aria-label',toggle.title);
      draw(toggle, floatingMode
        ?'M3 4h18v16H3zM14 4v16M6 12h5m-2-2 2 2-2 2'
        :'M11 4H4v16h16v-7M13 3h8v8h-8zM6 17l5-5M7 12h4v4');
    }
    edge.setAttribute('aria-orientation',small?'horizontal':'vertical');
    for (const [el,min,max,n] of [[edge,small?Math.min(166,room*.46):290,small?room*.72:dockMax,small?bottom:dock],[corner,Math.min(305,vw-12),Math.min(940,vw-12),w]]) {
      el.setAttribute('aria-valuemin',String(Math.round(min)));
      el.setAttribute('aria-valuemax',String(Math.round(max)));
      el.setAttribute('aria-valuenow',String(n));
    }
  }
  const changed=()=>{drawPanel();persist();onResize?.()};
  function swap() {
    state.floating=!state.floating;
    changed();
  }
  toggle.onclick=swap;
  handle.ondblclick=swap;
  edge.ondblclick=()=>{state.dock=state.bottom=0;changed()};
  reset.onclick=()=>{
    state={floating:false,dock:0,bottom:0,w:0,h:0,x:null,y:null};
    changed();
    toast?.('面板布局已还原');
  };
  function resizeCorner(rect,dx,dy) {
    state.x=rect.left;state.y=rect.top;
    state.w=Math.max(305,Math.min(rect.width+dx,innerWidth-rect.left-6));
    state.h=Math.max(330,Math.min(rect.height+dy,innerHeight-rect.top-6));
  }
  function resizeEdge(rect,dx,dy) {
    if(innerWidth<=650) state.bottom=clamp(rect.height-dy,Math.min(166,main.clientHeight*.46),main.clientHeight*.72);
    else state.dock=clamp(rect.width-dx,290,Math.max(290,Math.min(820,innerWidth-(innerWidth>975?$('shelf').offsetWidth:0)-365)));
  }
  function start(event,kind) {
    if (drag||event.button!==0||!event.isPrimary||event.target.closest('button'))return;
    event.preventDefault();
    const el=event.currentTarget;
    el.setPointerCapture(event.pointerId);
    drag={id:event.pointerId,el,kind,old:{...state},startX:event.clientX,startY:event.clientY,
          rect:right.getBoundingClientRect(),moved:false};
  }
  function move(event) {
    if(!drag||event.pointerId!==drag.id)return;
    const {startX,startY,rect,kind}=drag;
    const dx=event.clientX-startX,dy=event.clientY-startY;
    if(!drag.moved&&Math.hypot(dx,dy)<4)return;
    if(!drag.moved){
      drag.moved=true;
      document.body.classList.add('panelMoving');
      if(kind==='drag'&&!state.floating) {
        state.w=innerWidth<=650?Math.min(innerWidth-12,450):rect.width;
        state.h=Math.min(Math.max(510,innerHeight*.81),innerHeight-12);
        state.floating=true;
      }
    }
    if(kind==='drag'){
      state.x=rect.left+dx;state.y=rect.top+dy;
    }else if(kind==='corner')resizeCorner(rect,dx,dy);
    else resizeEdge(rect,dx,dy);
    drawPanel();
  }
  function finish(event,cancel=false) {
    if(!drag||event.pointerId!==drag.id)return;
    const {id,old,kind,moved,el}=drag;
    drag=null;
    if(el.hasPointerCapture(id))el.releasePointerCapture(id);
    document.body.classList.remove('panelMoving');
    if(!moved)return;
    if(cancel)state=old;
    else if(state.floating) {
      const rect=right.getBoundingClientRect();
      state.x=rect.left;state.y=rect.top;state.w=rect.width;state.h=rect.height;
    }
    drawPanel();persist();
    if(kind==='edge'||old.floating!==state.floating)onResize?.();
  }
  for(const [el,kind] of [[tabs,'drag'],[edge,'edge'],[corner,'corner']]){
    el.addEventListener('pointerdown',e=>start(e,kind));
    el.addEventListener('pointermove',move);
    el.addEventListener('pointerup',e=>finish(e));
    el.addEventListener('pointercancel',e=>finish(e,true));
    el.addEventListener('lostpointercapture',e=>finish(e));
  }
  for(const el of [edge,corner])el.addEventListener('keydown',e=>{
    const delta={ArrowUp:[0,-16],ArrowDown:[0,16],ArrowLeft:[-16,0],ArrowRight:[16,0]}[e.key];
    if(!delta)return;
    e.preventDefault();
    if(el===edge){resizeEdge(right.getBoundingClientRect(),...delta);changed()}
    else{resizeCorner(right.getBoundingClientRect(),...delta);drawPanel();persist()}
  });
  window.addEventListener('keydown',e=>{
    if(drag&&e.key==='Escape') {e.stopImmediatePropagation();finish({pointerId:drag.id},true)}
  },true);
  window.addEventListener('resize',drawPanel);
  drawPanel();
}
