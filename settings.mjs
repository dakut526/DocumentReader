const $=id=>document.getElementById(id);
const fields={
 deepseek:{input:'deepseekKey',clear:'clearDeepseek',name:'DeepSeek',file:'deepseek.key'},
 gpt:{input:'key',clear:'clearGpt',name:'OpenAI',file:'openai.key'},
 google:{input:'googleKey',clear:'clearGoogle',name:'Google Cloud',file:'google.key'}
};
const names={saved:'已保存到本地',missing:'未设置密钥',unavailable:'无法读取文件'};
const dialog=$('dialog');

export async function installSettings({post,dsModel,changed}){
 let status={},directory='',defaultDirectory='',locationError='',revision=0,busy=false;
 const editor=$('keyDirEditor'),pathInput=$('keyDirectory');
 function readState(data){
   status=data.status;
   if(data.directory){
     directory=data.directory;
     defaultDirectory=data.defaultDirectory;
     locationError=data.locationError||'';
   }
 }
 function folderNotice(text=''){
   $('keyDirNotice').textContent=text;
   $('keyDirNotice').hidden=!text;
 }
 function editDirectory(edit){
   editor.hidden=!edit;
   $('changeKeyDir').hidden=edit;
   $('changeKeyDir').setAttribute('aria-expanded',String(edit));
   pathInput.value=edit?directory:'';
   $('settingsError').textContent=locationError;
   folderNotice();
   setBusy(busy);
   if(edit){pathInput.focus();pathInput.select()}
 }
 const ready=id=>status[id]==='saved';
 const state=id=>names[status[id]]||'本地服务不可用';
 const channel=new BroadcastChannel('leaf-key-status');
 async function refresh(){
   const ticket=++revision;
   try{
     const data=await post('keys/status');
     if(ticket!==revision)return;
     if(!data.status||!data.directory)throw Error();
     readState(data);
   }catch{if(ticket===revision)status={}}
 }
 await refresh();
 async function syncStatus(){
   if(busy)return;
   const previous=status,oldDirectory=directory;
   await refresh();
   if(dialog.open&&directory!==oldDirectory){
     editDirectory(false);
     folderNotice('其他窗口已更新密钥保存目录。');
   }
   if(dialog.open)render();
   if(Object.keys(fields).some(id=>previous[id]!==status[id]))changed();
 }
 channel.onmessage=syncStatus;
 window.addEventListener('leaf-reconnected',syncStatus);
 function render(){
   $('keyLocation').textContent=locationError?'自定义路径不可用':directory;
   if(locationError)$('settingsError').textContent=locationError;
   for(const [id,{input,clear,name,file}] of Object.entries(fields)){
     $(input).placeholder=ready(id)?'留空保留，输入新密钥可替换':'输入 API Key';
     $(id+'State').textContent=state(id)+' · '+file;
     $(clear).hidden=!['saved','unavailable'].includes(status[id]);
     $(clear).title='删除 '+name+' 的本地密钥文件';
   }
   setBusy(busy);
 }
 function setBusy(value){
   busy=value;
   for(const el of dialog.querySelectorAll('button,input,select'))el.disabled=value;
   if(!value){
     $('save').disabled=!editor.hidden||!!locationError||!directory;
     $('changeKeyDir').disabled=!directory;
     for(const {clear} of Object.values(fields))$(clear).disabled=!editor.hidden||!!locationError;
   }
 }
 async function write(path,body,done){
   if(busy)return;
   setBusy(true);
   ++revision;
   $('settingsError').textContent='';
   try{
     const data=await post(path,{...body,expectedDirectory:directory});
     if(data.error){$('settingsError').textContent=data.error;return}
     if(!data.status)throw Error();
     readState(data);
     ++revision;
     done(data);
     render();
     changed();
     channel.postMessage('refresh');
   }catch{
     $('settingsError').textContent='无法确认操作结果，请检查本地服务后重新打开设置。';
   }finally{setBusy(false)}
 }
 $('changeKeyDir').onclick=()=>editDirectory(true);
 $('cancelKeyDir').onclick=()=>editDirectory(false);
 $('defaultKeyDir').onclick=()=>{
   pathInput.value=defaultDirectory;
   pathInput.focus();
   $('settingsError').textContent='';
 };
 $('browseKeyDir').onclick=async()=>{
   if(busy)return;
   setBusy(true);
   $('settingsError').textContent='';
   try{
     const data=await post('keys/browse');
     if(data.error)$('settingsError').textContent=data.error;
     else if(data.directory)pathInput.value=data.directory;
   }catch{
     $('settingsError').textContent='无法选择文件夹，可手动输入本机目录的完整路径。';
   }finally{setBusy(false);pathInput.focus()}
 };
 $('applyKeyDir').onclick=()=>{
   const next=pathInput.value.trim();
   if(!next){$('settingsError').textContent='请输入或选择本机目录。';pathInput.focus();return}
   if(!locationError&&next===directory){editDirectory(false);return}
   const note=locationError?'旧目录不可用，其中的文件将保留。':'已保存的密钥将从原目录移至新目录。';
   if(!confirm('确定将密钥保存目录改为以下位置？\n\n'+next+'\n\n'+note+'新目录中已有的密钥将被使用，同名密钥内容不同时会停止迁移。'))return;
   write('keys/directory',{directory:next},data=>{
     editDirectory(false);
     if(data.warning)$('settingsError').textContent=data.warning;
     else folderNotice('目录已更新，后续保存和删除均在这里生效。');
   });
 };
 pathInput.onkeydown=e=>{
   if(e.key==='Enter'&&!e.isComposing){e.preventDefault();$('applyKeyDir').click()}
 };
 for(const [id,{input,clear,name,file}] of Object.entries(fields)){
   $(clear).onclick=()=>{
     if(!confirm('确定删除 '+name+' 的本地密钥文件 '+file+'？\n确认后立即删除，无法撤销。'))return;
     write('keys/delete',{provider:id},()=>{
       $(input).value='';
       $(input).placeholder='输入 API Key';
     });
   };
 }
 function clearInputs(){
   for(const {input} of Object.values(fields))$(input).value='';
 }
 async function open(provider){
   if(dialog.open)return;
   clearInputs();
   editDirectory(false);
   $('model').value=localStorage.model||'gpt-4.1-mini';
   $('deepseekModel').value=dsModel();
   $('gptPreferences').open=provider==='gpt';
   $('googlePreferences').open=provider==='google';
   render();
   dialog.showModal();
   dialog.scrollTop=0;
   if(provider!=='google'&&fields[provider])$(fields[provider].input).focus();
   const previous=status;
   await refresh();
   if(dialog.open)render();
   if(Object.keys(fields).some(id=>previous[id]!==status[id]))changed();
 }
 $('cancel').onclick=()=>dialog.close();
 dialog.oncancel=e=>{if(busy)e.preventDefault()};
 dialog.onclose=clearInputs;
 $('save').onclick=()=>{
   const model=$('model').value.trim()||'gpt-4.1-mini';
   if(!/^[a-z0-9._:-]+$/i.test(model)||/^sk-/i.test(model)){
     $('gptPreferences').open=true;
     $('settingsError').textContent='请检查 OpenAI 模型名称。密钥请填写在 API Key 一栏。';
     return;
   }
   const changes={};
   for(const [id,{input}] of Object.entries(fields)){
     if($(input).value.trim())changes[id]=$(input).value.trim();
   }
   write('keys/update',{changes},()=>{
     localStorage.model=model;
     localStorage.deepseekModel=$('deepseekModel').value;
     dialog.close();
   });
 };
 return {ready,state,open};
}
