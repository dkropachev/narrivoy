import {adminSession} from '/admin/auth.js';

const $=id=>document.getElementById(id);
const query=new URLSearchParams(location.search);
const run=query.get('run'),bookId=query.get('book');
const reader=$('reader'),audio=$('audio'),position=$('position'),passages=$('passages');
const language=$('language'),narrator=$('narrator'),play=$('play'),scene=$('scene');
const remarksDialog=$('remarks'),openRemarks=$('open-remarks'),remarkNote=$('remark-note'),remarkStatus=$('remark-status');
const saveRemark=$('save-remark'),closeRemarks=$('close-remarks');
const illustrationChoice=$('illustration-choice'),approveIllustration=$('approve-illustration'),illustrationStatus=$('illustration-status');
const languageNames={en:'English',es:'Español',ru:'Русский'};
const art=new Map(),bookmarks=new Map(),voices=new Map();
let preview,loading,trackRequest,track,trackUrl,frame,shown,spoken;
let speechNodes,editionLanguage,scenes,restore=0,resume=false;
let remarkRequest,remarkDraft;
let pictureRequest,pictureTimer,pictureGroup,pictureBusy=false;

if(bookId)$('back').href='/admin/#book-status/'+encodeURIComponent(bookId);
if(run){
 $('review').href='/admin/#runs/'+encodeURIComponent(run)+'/review';
 $('review').hidden=false;
}

const session=adminSession({
 signIn:$('sign-in'),signOut:$('sign-out'),status:$('auth-status'),loading:$('loading'),
 onSignIn(){ $('sign-in').hidden=true; void openBook(); },
 onSignOut(){ clearBook(); $('sign-in').hidden=false; },
});

function clearTrack(){
 trackRequest?.abort();
 audio.pause();
 audio.removeAttribute('src');
 audio.load();
 if(trackUrl)URL.revokeObjectURL(trackUrl);
 trackUrl=undefined;
 play.disabled=true;
 position.disabled=true;
 openRemarks.disabled=true;
}

function clearBook(){
 loading?.abort();
 remarkRequest?.abort();
 remarksDialog.close();
 pictureRequest?.abort();
 clearTimeout(pictureTimer);
 pictureGroup=undefined;
 illustrationChoice.hidden=true;
 approveIllustration.hidden=true;
 illustrationStatus.textContent='';
 clearTrack();
 for(const entry of art.values())if(entry.url)URL.revokeObjectURL(entry.url);
 art.clear();
 bookmarks.clear();
 voices.clear();
 preview=track=scenes=editionLanguage=spoken=shown=undefined;
 scene.replaceChildren();
 delete scene.dataset.path;
 reader.hidden=true;
}

async function openBook(){
 clearBook();
 const request=loading=new AbortController();
 const status=$('loading');
 status.hidden=false;
 status.textContent='Preparing the reader package…';
 try {
  if(!run)throw Error('Open a verified book from Book status to preview it.');
  const details=Object.fromEntries(['title','author'].flatMap(field=>query.get(field)?.trim()
   ?[[field,query.get(field).trim().slice(0,160)]]:[]));
  const response=await session.request(`/admin/api/onboarding/${encodeURIComponent(run)}/reader-preview`,{
   method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(details),signal:request.signal,
  });
  const result=await response.json();
  if(request.signal.aborted)return;
  preview=result;
  const {book}=preview;
  scenes=new Map(book.scenes.map(item=>[item.id,item]));
  $('author').textContent=book.author;
  language.replaceChildren(...Object.keys(book.editions).map(lang=>new Option(languageNames[lang],lang)));
  language.value=book.sourceLanguage;
  status.hidden=true;
  status.textContent='';
  reader.hidden=false;
  chooseLanguage();
 }catch(error){
  if(!request.signal.aborted)status.textContent=error.message;
 }
}

async function asset(path,signal){
 const search=new URLSearchParams({key:preview.key,path});
 const response=await session.request(`/admin/api/onboarding/${encodeURIComponent(run)}/reader-preview-asset?${search}`,{signal});
 return response.blob();
}

function illustration(path){
 if(!art.has(path)){
  const entry={};
  const {signal}=loading;
  entry.ready=asset(path,signal).then(blob=>{
   if(signal.aborted)return;
   return entry.url=URL.createObjectURL(blob);
  }).catch(()=>{
   if(art.get(path)===entry)art.delete(path);
  });
  art.set(path,entry);
 }
 return art.get(path).ready;
}

function showPassage(index){
 if(index===shown)return;
 shown=index;
 const passage=track.passages[index];
 $('caption').textContent=`${index+1} / ${track.passages.length}  ·  ${passage.title}`;
 const group=scenes.get(passage.sceneId).background;
 if(pictureGroup===group)return;
 pictureGroup=group;
 const choices=(preview.illustrations??[]).filter(item=>item.group===group);
 illustrationChoice.replaceChildren(...choices.map(item=>new Option(item.label,item.image)));
 illustrationChoice.value=group;
 illustrationChoice.hidden=choices.length<2;
 showIllustration(group);
 const next=track.passages.slice(index+1).map(p=>scenes.get(p.sceneId).background).find(image=>image!==group);
 if(next)void illustration(next);
}

function showIllustration(path){
 if(scene.dataset.path===path)return;
 scene.dataset.path=path;
 approveIllustration.hidden=true;
 illustrationStatus.textContent='';
 void loadIllustrationApproval(path);
 scene.replaceChildren();
 const {signal}=loading;
 void illustration(path).then(url=>{
  if(!url||signal.aborted||scene.dataset.path!==path||reader.hidden)return;
  const image=new Image();
  image.alt=illustrationChoice.selectedOptions[0]?.label??`Illustrated scene: ${track.passages[shown].title}`;
  image.addEventListener('load',()=>{if(scene.firstElementChild===image)updatePictureButton();},{once:true});
  image.src=url;
  scene.replaceChildren(image);
 });
}

illustrationChoice.addEventListener('change',()=>{
 audio.pause();
 showIllustration(illustrationChoice.value);
});

function pictureUrl(){
 return `/admin/api/onboarding/${encodeURIComponent(run)}/reader-preview-illustration`;
}

function updatePictureButton(){
 approveIllustration.disabled=pictureBusy||!scene.firstElementChild?.naturalWidth;
}

function renderIllustrationApproval(image,{state,moving}){
 const messages={queued:'Animation queued',running:'Generating animation…',done:moving?'Animation ready':'Illustration approved',
  failed:'Animation blocked'};
 illustrationStatus.textContent=messages[state]??'';
 approveIllustration.hidden=!['waiting','failed'].includes(state);
 approveIllustration.textContent=state==='failed'?'Retry animation':'Approve illustration';
 if(state==='queued'||state==='running')pictureTimer=setTimeout(()=>void loadIllustrationApproval(image),3000);
}

async function loadIllustrationApproval(image){
 if(scene.dataset.path!==image||reader.hidden)return;
 pictureRequest?.abort();
 clearTimeout(pictureTimer);
 const request=pictureRequest=new AbortController();
 pictureBusy=true;
 updatePictureButton();
 try {
  const search=new URLSearchParams({key:preview.key,image});
  const response=await session.request(`${pictureUrl()}?${search}`,{signal:request.signal});
  const approval=await response.json();
  if(!request.signal.aborted)renderIllustrationApproval(image,approval);
 }catch(error){
  if(!request.signal.aborted){
   approveIllustration.hidden=true;
   illustrationStatus.textContent=error.message;
  }
 }finally{
  if(!request.signal.aborted){
   pictureBusy=false;
   updatePictureButton();
  }
 }
}

approveIllustration.addEventListener('click',async()=>{
 audio.pause();
 const image=scene.dataset.path;
 pictureBusy=true;
 updatePictureButton();
 const {signal}=loading;
 try {
  const response=await session.request(pictureUrl(),{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({key:preview.key,image}),signal});
  const approval=await response.json();
  if(!signal.aborted&&scene.dataset.path===image)renderIllustrationApproval(image,approval);
 }catch(error){
  if(!signal.aborted&&scene.dataset.path===image)illustrationStatus.textContent=error.message;
 }finally{
  if(!signal.aborted&&scene.dataset.path===image){
   pictureBusy=false;
   updatePictureButton();
  }
 }
});

function renderWords(base){
 speechNodes=new Map();
 const items=base.passages.map(passage=>{
  const paragraph=document.createElement('p');
  for(const word of passage.words){
   const token=document.createElement('span');
   token.textContent=word.text;
   speechNodes.set(word.id,token);
   paragraph.append(token,' ');
  }
  return paragraph;
 });
 passages.replaceChildren(...items);
 passages.scrollTop=0;
 spoken=undefined;
}

function chooseLanguage(){
 if(track)bookmarks.set(editionLanguage,position.disabled?restore:Math.floor(audio.currentTime*1000));
 editionLanguage=language.value;
 const base=preview.book.editions[editionLanguage];
 $('title').textContent=base.title;
 document.title=base.title+' · Narrivoy';
 passages.lang=editionLanguage;
 renderWords(base);
 narrator.replaceChildren(new Option(base.narrator??'Original narration','default'),
  ...(base.narrations??[]).map(voice=>new Option(voice.title,voice.id)));
 narrator.value=voices.get(editionLanguage)??'default';
 narrator.disabled=narrator.options.length===1;
 void selectTrack(base,bookmarks.get(editionLanguage)??0,false);
}

function selectedTrack(base){
 const voice=base.narrations?.find(item=>item.id===narrator.value);
 if(!voice)return base;
 const timing=new Map(voice.words.map(word=>[word.id,word]));
 return {...base,audio:voice.audio,duration:voice.duration,
  passages:base.passages.map(passage=>({...passage,words:passage.words.map(word=>({...word,...timing.get(word.id)}))}))};
}

function atPassage(edition,time){
 return Math.max(0,edition.passages.findLastIndex(passage=>passage.words[0].start<=time));
}

async function selectTrack(base,start,playing,edition=selectedTrack(base)){
 clearTrack();
 const request=trackRequest=new AbortController();
 track=edition;
 restore=Math.min(start,track.duration);
 resume=playing;
 shown=undefined;
 position.max=track.duration;
 renderTime(restore);
 $('media-status').textContent='Loading narration…';
 try{
  const recording=await asset(track.audio,request.signal);
  if(request.signal.aborted)return;
  trackUrl=URL.createObjectURL(recording);
  audio.src=trackUrl;
 }catch(error){
  if(!request.signal.aborted)$('media-status').textContent=error.message;
 }
}

function formatTime(ms){
 const seconds=Math.floor(ms/1000);
 return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
}

function remarkPlace(atMs,passage){
 return `${formatTime(atMs)}.${String(atMs%1000).padStart(3,'0')} · ${passage.title}`;
}

function renderRemarks(remarks){
 $('remark-list').replaceChildren(...remarks.map(remark=>{
  const passage=track.passages.find(item=>item.id===remark.passageId);
  const item=document.createElement('li');
  const jump=document.createElement('button');
  jump.type='button';
  jump.textContent=remarkPlace(remark.atMs,passage);
  jump.addEventListener('click',()=>{
   if(saveRemark.disabled)return;
   audio.currentTime=remark.atMs/1000;
   renderTime(remark.atMs);
   remarksDialog.close();
   position.focus();
  });
  const note=document.createElement('p');
  note.textContent=remark.note;
  item.append(jump,note);
  return item;
 }));
}

function remarkUrl(){
 return `/admin/api/onboarding/${encodeURIComponent(run)}/reader-preview-remarks`;
}

openRemarks.addEventListener('click',async()=>{
 if(!track||position.disabled)return;
 audio.pause();
 const atMs=Math.min(track.duration,Math.max(0,Math.floor(audio.currentTime*1000)));
 const selection={key:preview.key,language:editionLanguage,narrator:narrator.value};
 remarkDraft={selection,atMs,id:crypto.randomUUID()};
 remarkNote.value='';
 $('remark-position').textContent=remarkPlace(atMs,track.passages[atPassage(track,atMs)]);
 $('remark-list').replaceChildren();
 remarkStatus.textContent='Loading remarks…';
 remarksDialog.showModal();
 remarkNote.focus();
 remarkRequest?.abort();
 const request=remarkRequest=new AbortController();
 try {
  const response=await session.request(`${remarkUrl()}?${new URLSearchParams(selection)}`,{signal:request.signal});
  const {remarks}=await response.json();
  if(request.signal.aborted)return;
  renderRemarks(remarks);
  remarkStatus.textContent='';
 }catch(error){
  if(!request.signal.aborted)remarkStatus.textContent=error.message;
 }
});

closeRemarks.addEventListener('click',()=>remarksDialog.close());
remarksDialog.addEventListener('close',()=>remarkRequest?.abort());
remarksDialog.addEventListener('cancel',event=>{if(saveRemark.disabled)event.preventDefault();});
$('remark-form').addEventListener('submit',async event=>{
 event.preventDefault();
 const note=remarkNote.value.trim();
 if(!note||!remarkDraft||saveRemark.disabled)return;
 const {selection,atMs}=remarkDraft;
 if(remarkDraft.note!==undefined&&remarkDraft.note!==note)remarkDraft.id=crypto.randomUUID();
 remarkDraft.note=note;
 const {id}=remarkDraft;
 remarkRequest?.abort();
 saveRemark.disabled=closeRemarks.disabled=remarkNote.readOnly=true;
 remarkStatus.textContent='Saving remark…';
 const {signal}=loading;
 try {
  const response=await session.request(remarkUrl(),{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({...selection,remark:{id,atMs,note}}),signal});
  const {remarks}=await response.json();
  if(signal.aborted)return;
  renderRemarks(remarks);
  remarkNote.value='';
  remarkDraft={selection,atMs,id:crypto.randomUUID()};
  remarkStatus.textContent='Remark saved.';
 }catch(error){
  if(!signal.aborted)remarkStatus.textContent=error.message;
 }finally{
  saveRemark.disabled=closeRemarks.disabled=remarkNote.readOnly=false;
 }
});

function renderTime(time=Math.floor(audio.currentTime*1000)){
 if(!track)return;
 position.value=Math.min(time,track.duration);
 const current=formatTime(time),total=formatTime(track.duration);
 position.setAttribute('aria-valuetext',current+' of '+total);
 $('time').textContent=current+' / '+total;
 const index=atPassage(track,time);
 showPassage(index);
 const word=track.passages[index].words.find(word=>word.start<=time&&time<word.end);
 const node=speechNodes.get(word?.id);
 if(node===spoken)return;
 spoken?.classList.remove('spoken');
 spoken=node;
 if(!node)return;
 node.classList.add('spoken');
 if($('follow').checked){
  const bounds=node.getBoundingClientRect(),viewport=passages.getBoundingClientRect();
  if(bounds.top<viewport.top||bounds.bottom>viewport.bottom){
   passages.scrollTop+=bounds.top-viewport.top-32;
  }
 }
}

function updatePlayback(){
 cancelAnimationFrame(frame);
 play.textContent=audio.paused?'Play':'Pause';
 if(!trackUrl)return;
 renderTime();
 if(!audio.paused)frame=requestAnimationFrame(updatePlayback);
}

function playAudio(){
 void audio.play().catch(error=>{
  if(error.name!=='AbortError')$('media-status').textContent='Could not play narration. Press Play to try again.';
 });
}

audio.addEventListener('loadedmetadata',()=>{
 if(!trackUrl||audio.currentSrc!==trackUrl)return;
 audio.currentTime=restore/1000;
 audio.playbackRate=Number($('speed').value);
 play.disabled=position.disabled=openRemarks.disabled=false;
 $('media-status').textContent='';
 renderTime(restore);
 if(resume)playAudio();
});
audio.addEventListener('error',()=>{
 if(trackUrl)$('media-status').textContent='Could not load narration. Reload the reader preview to try again.';
});
for(const event of ['play','pause','ended'])audio.addEventListener(event,updatePlayback);
for(const event of ['timeupdate','seeked'])audio.addEventListener(event,()=>{if(!position.disabled)renderTime();});

play.addEventListener('click',()=>{
 if(!audio.paused){audio.pause();return;}
 $('media-status').textContent='';
 if(audio.ended)audio.currentTime=0;
 playAudio();
});
position.addEventListener('input',()=>{
 audio.currentTime=Number(position.value)/1000;
 renderTime();
});
$('speed').addEventListener('change',()=>{audio.playbackRate=Number($('speed').value);});
language.addEventListener('change',chooseLanguage);
narrator.addEventListener('change',()=>{
 const base=preview.book.editions[editionLanguage],next=selectedTrack(base);
 const current=position.disabled?restore:Math.floor(audio.currentTime*1000);
 const index=atPassage(track,current);
 const before=track.passages[index].words,after=next.passages[index].words;
 const word=before.findLastIndex(item=>item.start<=current);
 const mapped=word<0?current:after[word].start+Math.min(current-before[word].start,after[word].end-after[word].start);
 voices.set(editionLanguage,narrator.value);
 void selectTrack(base,mapped,!audio.paused&&!audio.ended,next);
});
addEventListener('pagehide',event=>{if(event.persisted)audio.pause();else clearBook();});
