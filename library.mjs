// All file operations are scoped to the reader's own on-disk library.
import {readerRequest} from './connection.mjs';
const $ = id => document.getElementById(id);
const store = localStorage;
const nameOf = path => path.split('/').at(-1);
const parentOf = path => path.split('/').slice(0,-1).join('/');
const inside = (path,dir) => path === dir || path.startsWith(dir+'/');
const display = path => path ? path.replaceAll('/', ' / ') : '文库根目录';
const stem = name => name.replace(/\.pdf$/i,'');
const titleOf = file => file.displayName || stem(file.name);

async function api(action, data = {}, file) {
  let url = '/library/'+action;
  if (file) url += '?'+new URLSearchParams(data);
  const {ok,result} = await readerRequest(url, {
    contentType:file?'application/pdf':'application/json',
    body:file || JSON.stringify(data),
    parse:async r=>({ok:r.ok,result:await (r.ok&&action==='pdf'?r.arrayBuffer():r.json())})
  });
  if (!ok || result.error) throw Error(result.error || '操作失败，请刷新文库。');
  return result;
}
export const readPDF = path => api('pdf',{path});

function upload(file,parent,name=file.name) {
  if (!/\.pdf$/i.test(name) || !file.size || file.size > 512 * 1024 ** 2)
    throw Error('请选择不超过 512 MB 的非空 PDF 文件。');
  return api('import',{parent,name},file);
}
function icon(name) {
  const ns='http://www.w3.org/2000/svg';
  const s=document.createElementNS(ns,'svg'), use=document.createElementNS(ns,'use');
  use.setAttribute('href','#i-'+name); s.append(use); s.setAttribute('aria-hidden','true'); return s;
}
function el(tag,cls,text) {
  const node=document.createElement(tag);
  if (cls) node.className=cls;
  if (text!==undefined) node.textContent=text;
  return node;
}
function size(n) {
  return n>=1048576 ? (n/1048576).toFixed(1)+' MB' : Math.ceil(n/1024)+' KB';
}
const request = r => new Promise((resolve,reject)=>{
  r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error);
});

// Keep the original browser records intact for rollback. Only mark a copy
// migrated after the new file has been written and indexed successfully.
async function migrate(toast) {
  const req=indexedDB.open('leaf-reader',1);
  req.onupgradeneeded=()=>req.result.createObjectStore('papers',{keyPath:'id'});
  const db=await request(req);
  try {
    const records=()=>db.transaction('papers').objectStore('papers');
    const keys=await request(records().getAllKeys());
    const last=store.last;
    let copied=0,failed=0;
    for (const id of keys) {
      if (store.getItem('migrated:'+id)) continue;
      try {
        const old=await request(records().get(id));
        if (!old?.file) continue;
        toast('正在复制旧版文献 · '+old.name);
        const {path}=await upload(old.file,'',old.name);
        const item=(await api('list')).files.find(f=>f.path===path);
        if (!item || item.size!==old.file.size) throw Error('复制不完整');
        store['page:'+item.id]=store['page:'+id]||1;
        if(last===id)store.last=item.id;
        store.setItem('migrated:'+id,item.id);
        copied++;
      } catch { failed++; }
    }
    if (failed) toast(failed+' 篇旧版文献迁移失败，原记录已保留，下次启动将重试。');
    else if(copied) toast('已将 '+copied+' 篇旧版文献复制到本地文库。');
  } finally {db.close()}
}

export async function initLibrary({getCurrent, openPaper, closePaper, setCurrent, toast}) {
  const menu=$('menu'), dialog=$('operation');
  const ALL='*';
  let selected=store.folder||ALL, data={root:'',folders:[],files:[]}, busy=false, ready=false;
  if (store.folder==='') selected='';
  let dragItem=null, version=0;
  const destination=()=>selected===ALL?'':selected;
  const docs=()=>data.files.filter(f=>selected===ALL || parentOf(f.path)===selected);
  const currentPath=()=>data.root+(destination()?'\\'+destination().replaceAll('/','\\'):'');
  const activeItem=()=>getCurrent()?.id;
  function guarded(fn) {
    return async (...args)=>{
      try {return await fn(...args)}
      catch(e) {if(e.name!=='AbortError')toast(e.message)}
    }
  }
  function setBusy(value) {
    busy=value;
    for (const id of ['create','add','refresh','show','firstImport']) $(id).disabled=value;
    $('shelf').toggleAttribute('inert',value);
  }
  function select(path) {
    selected=path;store.folder=path;$('search').value=''; render();
  }
  function render() {
    const counts=new Map();
    for (const f of data.files) {
      const parent=parentOf(f.path);
      counts.set(parent,(counts.get(parent)||0)+1);
    }
    $('folders').replaceChildren();
    folderRow({name:'全部文献',path:ALL},data.files.length);
    folderRow({name:'未分类',path:''},counts.get('')||0);
    const children=new Map();
    for(const f of data.folders) {
      const p=parentOf(f.path);
      if(!children.has(p))children.set(p,[]);
      children.get(p).push(f);
    }
    function tree(path) {
      for (const f of children.get(path)||[]) {
        folderRow(f,counts.get(f.path)||0); tree(f.path);
      }
    }
    tree('');
    $('category').textContent=selected===ALL?'全部文献':selected?nameOf(selected):'未分类';
    $('category').title=selected===ALL?'全部文献':display(selected);
    $('show').title=currentPath();
    $('add').title='导入到 '+display(destination());
    renderPapers();
  }
  function renderPapers() {
    const lib=$('library'),q=$('search').value.trim().toLowerCase();
    const papers=docs().filter(f=>titleOf(f).toLowerCase().includes(q)||f.name.toLowerCase().includes(q));
    $('count').textContent=papers.length+' 篇'; lib.replaceChildren();
    if (!papers.length) {
      const empty=el('div','noFiles');
      empty.append(el('p','',q?'未找到匹配文献':'这里还没有文献'));
      const btn=el('button','',q?'清除搜索':'＋ 导入到这里');
      btn.onclick=()=>q?select(selected):$('add').click();
      empty.append(btn); lib.append(empty);
    }
    for (const f of papers) {
      const row=el('div','doc'+(activeItem()===f.id?' active':''));
      row.dataset.path=f.path; row.draggable=true;
      const btn=el('button','read'); btn.title=display(f.path);
      const line=el('span','filename',titleOf(f));
      const meta=el('small','',selected===ALL&&parentOf(f.path)?display(parentOf(f.path)):size(f.size));
      const info=el('span','info');info.append(line,meta);
      btn.append(icon('file'),info);
      btn.onclick=guarded(async()=>{
        document.body.classList.remove('drawerOpen');
        if(activeItem()!==f.id)await openPaper(f);
        renderPapers();
      });
      row.addEventListener('dragstart',e=>{
        dragItem=f; e.dataTransfer.setData('application/x-leaf-doc',f.id); e.dataTransfer.effectAllowed='move';
      });
      row.addEventListener('dragend',clearDrag);
      row.append(btn);addMenu(row,f,false);lib.append(row);
    }
  }
  function folderRow(f,n) {
    const row=el('div','folder'+(selected===f.path?' selected':''));
    row.dataset.path=f.path;
    if (f.path!==ALL)row.dataset.destination=f.path;
    row.style.paddingLeft=Math.min(54,(f.path.split('/').length-1)*14)+'px';
    const btn=el('button','filter');
    btn.append(icon(f.path===ALL?'all':f.path?'folder':'file'),el('span','',f.name),el('small','',n));
    btn.title=f.path&&f.path!==ALL?display(f.path):f.name;
    btn.onclick=()=>select(f.path);
    row.append(btn);
    if(f.path&&f.path!==ALL)addMenu(row,f,true);
    $('folders').append(row);
  }
  function addMenu(row,item,isFolder) {
    const dots=el('button','dots');
    dots.title='更多操作 · '+(item.displayName||item.name);
    dots.setAttribute('aria-label',dots.title);
    dots.append(icon('dots'));row.append(dots);
    function showMenu(x,y) {
      if(busy)return;
      menu.replaceChildren();
      const option=(id,title,fn)=>{
        const b=el('button',id);
        b.append(icon(id),document.createTextNode(title));
        b.onclick=guarded(()=>{menu.hidePopover();return fn()});
        menu.append(b);
      };
      if(isFolder)option('new','新建子文件夹',()=>operate('mkdir',null,false,item.path));
      option('edit',isFolder?'重命名':'重命名（显示名）',()=>operate('rename',item,isFolder));
      option('move','移动到…',()=>operate('move',item,isFolder));
      option('open','打开所在文件夹',()=>api('show',{path:isFolder?item.path:parentOf(item.path)}));
      option('remove','删除',()=>operate('delete',item,isFolder));
      menu.showPopover();
      menu.style.left=Math.max(6,Math.min(innerWidth-menu.offsetWidth-6,x))+'px';
      menu.style.top=Math.max(6,Math.min(innerHeight-menu.offsetHeight-6,y))+'px';
    }
    dots.onclick=()=>{const r=dots.getBoundingClientRect();showMenu(r.left,r.bottom)};
    row.oncontextmenu=e=>{e.preventDefault();showMenu(e.clientX,e.clientY)};
  }
  async function refresh() {
    const v=++version, next=await api('list');
    if(v!==version)return;
    data=next;
    if (selected!==ALL && selected && !data.folders.some(f=>f.path===selected))selected=ALL;
    store.folder=selected;
    if (getCurrent()) {
      const f=data.files.find(f=>f.id===activeItem());
      if(f)setCurrent(f);else closePaper();
    }
    render();
  }

  async function operate(action,item,folder=false,parent=destination()) {
    if(busy||dialog.open)return;
    const path=item?.path, del=action==='delete', move=action==='move', create=action==='mkdir';
    const preview=del?await api('preview',{path}):null;
    if(dialog.open)return;
    const name=$('opName'),dest=$('destination'),ok=$('opOK'),cancel=$('opCancel');
    const label=folder?'文件夹':'文献',alias=action==='rename'&&!folder;
    $('opTitle').textContent=create?'新建文件夹':alias?'修改文献显示名':({delete:'删除',rename:'重命名',move:'移动'})[action]+label;
    $('opDescription').textContent=create?'在本地文库中创建同名文件夹。':
      alias?'只更改阅读器中的显示名，本地 PDF 文件名保持不变。\n文件名：'+item.name:
      (item.displayName?'《'+item.displayName+'》\n':'')+(del?data.root+'\\'+path.replaceAll('/','\\'):display(path));
    $('opError').textContent='';
    $('nameField').hidden=del||move;
    $('nameLabel').textContent=folder||create?'文件夹名称':'文献显示名';
    name.value=create?'':folder?item.name:titleOf(item);
    $('opForm').querySelector('.restoreTitle')?.remove();
    if(alias && item.displayName){
      const restore=el('button','restoreTitle','恢复原文件名');
      restore.type='button';
      restore.onclick=()=>{name.value=stem(item.name);name.focus();name.select()};
      $('nameField').after(restore);
    }
    name.placeholder='输入名称';
    $('destinationField').hidden=!(create||move);
    $('destinationLabel').textContent=create?'上级文件夹':'移动到';
    dest.replaceChildren();
    for(const p of ['',...data.folders.map(f=>f.path)]) {
      if(move&&folder&&inside(p,path))continue;
      const opt=new Option(p?display(p):'文库根目录（未分类）',p);
      opt.disabled=move&&p===parentOf(path);
      dest.append(opt);
    }
    const valid=[...dest.options].filter(o=>!o.disabled);
    dest.value=valid.find(o=>o.value===parent)?.value??valid[0]?.value??'';
    if(move&&!valid.length)$('opError').textContent='还没有其他可用位置，请先新建文件夹。';
    $('warning').hidden=!del;
    if(del) {
      const {folders,files,others,bytes}=preview;
      $('warning').textContent=folder?
       '将永久删除此文件夹及其全部内容，包括 '+folders+' 个文件夹（含本目录）、'+files+' 份 PDF 和 '+others+' 个其他文件，共 '+size(bytes)+'。不会进入回收站。':
       '将永久删除本地文库中的这份 PDF（'+size(bytes)+'），不会进入回收站。文库外的原始文件不受影响。';
      if(preview.marks)$('warning').textContent+='另有 '+preview.marks+' 条高亮及批注将一同删除。';
    }
    ok.className=del?'danger':'primary';
    ok.textContent=del?'永久删除':move?'移动':create?'创建':'保存';
    ok.disabled=move&&!valid.length;cancel.disabled=false;
    cancel.onclick=()=>dialog.close();
    dialog.oncancel=e=>{if(busy)e.preventDefault()};
    $('opForm').onsubmit=async e=>{
      e.preventDefault();
      if(busy||ok.disabled)return;
      if(!del&&!move&&!name.value.trim()){ $('opError').textContent='名称不能为空。';name.focus();return }
      ok.disabled=cancel.disabled=true;
      setBusy(true);
      try {
        let result;
        if(del) {
          const removed=data.files.filter(f=>inside(f.path,path));
          await api('delete',{path,token:preview.token});
          for(const f of removed){
            store.removeItem('page:'+f.id);
            store.removeItem('rotation:'+f.id);
          }
          if(inside(selected,path))selected=parentOf(path)||ALL;
        }else if(create) {
          result=await api('mkdir',{parent:dest.value,name:name.value.trim()});
          selected=result.path;
        }else if(move) {
          result=await api('move',{path,parent:dest.value});
          selected=folder?result.path:dest.value;
        }else if(alias) {
          await api('display-name',{path,id:item.id,name:name.value.trim()});
        }else {
          result=await api('rename',{path,name:name.value.trim()});
          if(folder&&inside(selected,path))selected=result.path+selected.slice(path.length);
        }
        dialog.close();$('search').value='';
        await refresh();
        revealSelection();
        toast(del?'已从本地文库删除':create?'文件夹已创建':move?'已移动到 '+display(dest.value):alias?'已更新显示名，PDF 文件名未改变':'已重命名');
      } catch(err) {
        if(!dialog.open)toast(err.message);
        else {
          $('opError').textContent=err.message;
          if(del) {await refresh().catch(()=>{});return}
        }
      } finally {
        setBusy(false);cancel.disabled=false;
        ok.disabled=del&&dialog.open;
      }
    };
    dialog.showModal();
    if(del)cancel.focus();
    else if(move)dest.focus();
    else{name.focus();name.select()}
  }
  function revealSelection(){
    $('folders').querySelector('.selected')?.scrollIntoView({block:'nearest'});
    $('library').querySelector('.active')?.scrollIntoView({block:'nearest'});
  }
  async function add(input,parent) {
    const files=Array.from(input);
    if(busy||!ready||!files.length)return;
    setBusy(true);
    let first,success=0,errors=[];
    try {
      for (const file of files) {
        try {
          toast('正在导入 '+file.name);
          const {path}=await upload(file,parent);
          first??=path;success++;
        } catch(e) {errors.push(file.name+' · '+e.message)}
      }
      if(first) {
        selected=parent;$('search').value='';
        await refresh();
        const f=data.files.find(f=>f.path===first);
        if(f)await openPaper(f);
        renderPapers();revealSelection();
        document.body.classList.remove('drawerOpen');
      }
      toast(errors.length?'成功 '+success+' 篇，失败 '+errors.length+' 篇。'+errors[0]:
        '已复制 '+success+' 篇到 '+display(parent));
    } finally { setBusy(false) }
  }

  function clearDrag(){
    dragItem=null;$('drop').hidden=true;
    document.querySelector('.dropHere')?.classList.remove('dropHere');
  }
  window.addEventListener('dragover',e=>{
    if(!dragItem&&!e.dataTransfer.types.includes('Files'))return;
    e.preventDefault();
    const row=e.target.closest('[data-destination]');
    document.querySelector('.dropHere')?.classList.remove('dropHere');
    if(busy||dialog.open||!ready||dragItem&&!row){e.dataTransfer.dropEffect='none';return}
    row?.classList.add('dropHere');
    e.dataTransfer.dropEffect=dragItem?'move':'copy';
    $('drop').textContent='松开以'+(dragItem?'移动':'导入')+'到 '+display(row?.dataset.destination??destination());
    $('drop').hidden=false;
  });
  window.addEventListener('dragleave',e=>{if(!e.relatedTarget){$('drop').hidden=true;document.querySelector('.dropHere')?.classList.remove('dropHere')}});
  window.addEventListener('drop',guarded(async e=>{
    if(!dragItem&&!e.dataTransfer.types.includes('Files'))return;
    e.preventDefault();
    const row=e.target.closest('[data-destination]'),item=dragItem;
    clearDrag();
    if(busy||dialog.open||!ready)return;
    const parent=row?.dataset.destination??destination();
    if(!item)return add(e.dataTransfer.files,parent);
    if(!row||parent===parentOf(item.path))return;
    setBusy(true);
    try{
      await api('move',{path:item.path,parent});
      selected=parent;$('search').value='';await refresh();revealSelection();
      toast('已移动到 '+display(parent));
    }finally{setBusy(false)}
  }));
  $('search').oninput=renderPapers;
  $('add').onclick=()=>$('pick').click();
  $('firstImport').onclick=()=>ready?$('add').click():openInitial();
  $('pick').onchange=guarded(e=>{const input=Array.from(e.target.files);e.target.value='';return add(input,destination())});
  $('create').onclick=guarded(()=>operate('mkdir'));
  $('refresh').onclick=guarded(async()=>{await refresh();toast('已刷新本地文库')});
  $('show').onclick=guarded(()=>api('show',{path:destination()}));
  $('drawer').onclick=()=>document.body.classList.toggle('drawerOpen');
  document.addEventListener('pointerdown',e=>{
    if(!e.target.closest('#shelf,#drawer,#menu,dialog'))document.body.classList.remove('drawerOpen');
  });
  const refreshWhenReady=guarded(async()=>{
    if(!ready&&!busy)return openInitial();
    if (ready&&!busy&&!dialog.open&&!menu.matches(':popover-open'))await refresh();
  });
  window.addEventListener('focus',refreshWhenReady);
  window.addEventListener('leaf-reconnected',refreshWhenReady);
  setBusy(true);
  try {
    if(navigator.locks) await navigator.locks.request('leaf-migration',()=>migrate(toast));
    else await migrate(toast);
  } catch { toast('无法访问旧版文库，本地文件仍可使用。') }
  // Retry only the read phase. Never repeat imports or reinstall UI handlers.
  const empty=$('empty'),heading=empty.querySelector('h2'),hint=empty.querySelector('p');
  const initialCopy=[heading.textContent,hint.textContent,$('firstImport').textContent];
  async function openInitial(){
    setBusy(true);
    try{
      await refresh();
      if(!store.last || store.last==='example') {
        const sample=data.files.find(f=>f.name==='开始阅读 · 双语示例.pdf');
        if(sample)store.last=sample.id;
      }
      const initial=data.files.find(f=>f.id===store.last)||docs()[0]||data.files[0];
      if(initial)await openPaper(initial);
      if(!getCurrent())closePaper();
      [heading.textContent,hint.textContent,$('firstImport').textContent]=initialCopy;
      ready=true;setBusy(false);renderPapers();revealSelection();
    }catch(error){
      busy=false;
      empty.hidden=false;
      heading.textContent='本地文库暂时不可用';
      hint.textContent=error.message;
      $('firstImport').textContent='重新读取文库';$('firstImport').disabled=false;
    }
  }
  await openInitial();
}

