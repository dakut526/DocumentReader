const $=id=>document.getElementById(id);
const normalize=angle=>(angle%360+360)%360;
const valid=angle=>[0,90,180,270].includes(angle);

// A document-wide angle plus exceptions keeps even long papers small in storage.
export function installRotation({getPage,turn,jump,toast}){
 const menu=$('rotationMenu'),button=$('rotate');
 let storageKey='',base=0,exceptions={};
 const angle=page=>exceptions[page]??base;
 function load(id,pageCount){
   if(menu.matches(':popover-open'))menu.hidePopover();
   storageKey=id?'rotation:'+id:'';
   base=0;exceptions={};
   if(!storageKey)return;
   try{
     const saved=JSON.parse(localStorage.getItem(storageKey));
     if(valid(saved?.base))base=saved.base;
     for(const [n,value] of Object.entries(saved?.pages||{})){
       if(Number.isInteger(+n)&&+n>=1&&+n<=pageCount&&valid(value)&&value!==base)exceptions[+n]=value;
     }
   }catch{/* A damaged preference should not block reading. */}
 }
 function update(){
   const current=getPage(),value=angle(current);
   $('rotationLabel').textContent=value?value+'°':'旋转';
   button.classList.toggle('active',!!value);
   button.title='旋转页面 · 当前 '+value+'°';
   $('rotationInfo').textContent='第 '+current+' 页 · '+value+'°';
 }
 function rotate(delta){
   const n=getPage();
   if($('rotationScope').value==='all'){
     if(delta===0){base=0;exceptions={}}
     else{
       base=normalize(base+delta);
       for(const page in exceptions)exceptions[page]=normalize(exceptions[page]+delta);
     }
   }else{
     const value=delta===0?0:normalize(angle(n)+delta);
     if(value===base)delete exceptions[n];
     else exceptions[n]=value;
   }
   try{
     if(base||Object.keys(exceptions).length)localStorage.setItem(storageKey,JSON.stringify({base,pages:exceptions}));
     else localStorage.removeItem(storageKey);
   }catch{toast('本次旋转已生效，但浏览器无法保存方向。')}
   menu.hidePopover();
   turn();
 }
 for(const [id,delta] of Object.entries({Left:-90,Right:90,Half:180,Reset:0})){
   $('rotate'+id).onclick=()=>rotate(delta);
 }
 function place(){
   if(!menu.matches(':popover-open'))return;
   const b=button.getBoundingClientRect();
   menu.style.left=Math.max(6,Math.min(innerWidth-menu.offsetWidth-6,b.left+(b.width-menu.offsetWidth)/2))+'px';
   menu.style.top=Math.max(6,Math.min(innerHeight-menu.offsetHeight-6,b.bottom+8))+'px';
 }
 menu.addEventListener('beforetoggle',event=>{
   if(event.newState==='open'){
     $('rotationScope').value='page';
     update();
     requestAnimationFrame(place);
   }
 });
 window.addEventListener('resize',place);
 document.addEventListener('keydown',e=>{
   if(!storageKey||e.defaultPrevented||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey||e.isComposing)return;
   if(e.target.isContentEditable||e.target.closest('input,textarea,select,[role="textbox"],#right,#shelf')||
      document.querySelector('dialog[open],:popover-open'))return;
   const step={ArrowLeft:-1,ArrowRight:1,PageUp:-1,PageDown:1}[e.key];
   if(!step)return;
   e.preventDefault();
   jump(getPage()+step);
 });
 return {angle,load,update};
}
