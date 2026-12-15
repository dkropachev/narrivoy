import {adminSession} from '/admin/auth.js';

const $=id=>document.getElementById(id);
const query=new URLSearchParams(location.search);
const run=query.get('run')??document.body.dataset.snapshot,bookId=query.get('book');
const reader=$('reader'),audio=$('audio'),position=$('position'),passages=$('passages');
const language=$('language'),narrator=$('narrator'),play=$('play'),scene=$('scene');
const remarksDialog=$('remarks'),openRemarks=$('open-remarks'),remarkNote=$('remark-note'),remarkStatus=$('remark-status');
const saveRemark=$('save-remark'),closeRemarks=$('close-remarks');
const illustrationChoice=$('illustration-choice'),approveIllustration=$('approve-illustration'),illustrationStatus=$('illustration-status');
const moment=$('moment');
const languageNames={en:'English',es:'Español',ru:'Русский'};
const art=new Map(),bookmarks=new Map(),voices=new Map();
let preview,loading,trackRequest,track,trackUrl,frame,shown,spoken;
let speechNodes,editionLanguage,scenes,restore=0,resume=false;
let remarkRequest,remarkDraft;
let pictureRequest,pictureTimer,pictureGroup,pictureBusy=false;
let manualPicture,pictureFrame,pictureVersion=0;
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');

if(bookId)$('back').href='/admin/#book-status/'+encodeURIComponent(bookId);
if(run&&!document.body.dataset.snapshot){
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
 manualPicture=pictureFrame=undefined;
 pictureVersion++;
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
 delete scene.dataset.shot;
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
 manualPicture=undefined;
 illustrationChoice.replaceChildren(...(preview.book.visuals?.[track.audio]?[new Option('Story playback','')]:[]),
  ...choices.map(item=>new Option(item.label,item.image)));
 illustrationChoice.value=preview.book.visuals?.[track.audio]?'':group;
 illustrationChoice.hidden=illustrationChoice.options.length<2;
 const next=track.passages.slice(index+1).map(p=>scenes.get(p.sceneId).background).find(image=>image!==group);
 if(next)void illustration(next);
}

function showIllustration(path){
 if(scene.dataset.path===path)return;
 scene.dataset.path=path;
 pictureRequest?.abort();
 clearTimeout(pictureTimer);
 approveIllustration.hidden=true;
 illustrationStatus.textContent='';
 if(!document.body.dataset.snapshot&&(preview.illustrations??[]).some(item=>item.image===path))void loadIllustrationApproval(path);
}

illustrationChoice.addEventListener('change',()=>{
 audio.pause();
 manualPicture=illustrationChoice.value||undefined;
 renderTime();
});

const mix=(from,to,progress)=>from+(to-from)*progress;
function ease(at,start,end){
 const progress=Math.max(0,Math.min(1,(at-start)/(end-start)));
 return progress*progress*(3-2*progress);
}

function drawPicture(time,index){
 const timeline=preview.book.visuals?.[track.audio]??[];
 const at=timeline.findLastIndex(shot=>shot.startMs<=time);
 if(at>=0&&moment.value!==String(at))moment.value=String(at);
 const shot=manualPicture?undefined:timeline[at];
 const still=manualPicture??shot?.image??scenes.get(track.passages[index].sceneId).background;
 const layerEnd=shot?.layers?.reduce((end,layer)=>Math.max(end,layer.endMs),0);
 const finalStill=shot?.stillAfter&&(reducedMotion.matches||time>=(layerEnd??shot.endMs));
 const layers=!reducedMotion.matches&&!finalStill?shot?.layers??[]:[];
 const plate=(layers.length&&shot.background)|| (finalStill&&shot.stillAfter)||still;
 showIllustration(still);
 for(const upcoming of timeline.slice(at+1,at+3)){
  for(const path of [upcoming.image,upcoming.background,upcoming.stillAfter,...(upcoming.layers??[]).map(layer=>layer.image)]){
   if(path)void illustration(path);
  }
 }
 const paths=[plate,...layers.map(layer=>layer.image)];
 const key=paths.join('|');
 if(pictureFrame?.key!==key){
  const version=++pictureVersion;
  const composition=document.createElement('div');
  composition.className='composition';
  composition.hidden=true;
  pictureFrame={key,composition};
  void Promise.all(paths.map(path=>illustration(path))).then(async urls=>{
   if(version!==pictureVersion)return;
   if(urls.some(url=>!url))throw Error('Artwork unavailable');
   const images=urls.map((url,i)=>{
    const image=new Image();
    image.alt=i?'':(preview.illustrations??[]).find(item=>item.image===(finalStill?shot.stillAfter:still))?.label??track.passages[index].title;
    image.src=url;
    return image;
   });
   await Promise.all(images.map(image=>image.decode()));
   if(version!==pictureVersion)return;
   composition.style.setProperty('--ratio',images[0].naturalWidth/images[0].naturalHeight);
   composition.append(...images);
   pictureFrame.canvas=document.createElement('canvas');
   pictureFrame.canvas.width=640;
   pictureFrame.canvas.height=Math.round(640*images[0].naturalHeight/images[0].naturalWidth);
   pictureFrame.canvas.setAttribute('aria-hidden','true');
   composition.append(pictureFrame.canvas);
   posePicture(pictureFrame);
   composition.hidden=false;
   scene.replaceChildren(composition);
   scene.dataset.shot=pictureFrame.shotId;
   updatePictureButton();
  }).catch(()=>{
   if(version===pictureVersion)illustrationStatus.textContent='Could not load this scene. Try seeking to another scene and back.';
  });
 }
 Object.assign(pictureFrame,{time,shot,finalStill,shotId:shot?.id??'',layers});
 posePicture(pictureFrame);
 if(pictureFrame.composition.parentElement===scene)scene.dataset.shot=pictureFrame.shotId;
}

function posePicture({composition,time,shot,finalStill,layers,canvas}){
 const camera=!reducedMotion.matches&&!finalStill&&shot?.camera;
 if(camera){
  const progress=ease(time,shot.startMs,shot.endMs);
  const value=key=>mix(camera.from[key],camera.to[key],progress);
  composition.style.transformOrigin=`${value('x')*100}% ${value('y')*100}%`;
  composition.style.transform=`scale(${value('scale')})`;
 }else{
  composition.style.transform='';
  composition.style.transformOrigin='';
 }
 for(const [i,layer] of layers.entries()){
  const sprite=composition.children[i+1];
  if(!sprite)break;
  const progress=ease(time,layer.startMs,layer.endMs);
  const value=key=>mix(layer.from[key],layer.to[key],progress);
  Object.assign(sprite.style,{left:value('x')*100+'%',top:value('y')*100+'%',
   width:layer.width*100+'%',height:layer.height*100+'%',opacity:value('opacity'),
   transform:`scale(${value('scale')}) rotateY(${value('turn')}deg)`});
 }
 if(canvas)paintAtmosphere(canvas,!reducedMotion.matches&&shot?.atmosphere,(time-(shot?.startMs??0))/1000);
}

function paintAtmosphere(canvas,effect,seconds){
 canvas.hidden=!effect;
 if(!effect)return;
 const brush=canvas.getContext('2d');
 const {width,height}=canvas;
 const {kind,x,y}=effect;
 const sourceX=x*width,sourceY=y*height;
 brush.clearRect(0,0,width,height);
 if(kind==='steam'){
  brush.lineCap='round';
  for(let i=0;i<7;i++){
   const progress=(seconds*.42+i/7)%1;
   const drift=Math.sin(seconds*1.9+i*.8)*height*.025;
   const px=sourceX+drift+progress*height*.08,py=sourceY-progress*height*.23;
   brush.beginPath();
   brush.moveTo(px,py);
   brush.quadraticCurveTo(px-height*.027,py-height*.037,px+height*.014,py-height*.07);
   brush.lineWidth=2+progress*5;
   brush.strokeStyle=`rgba(242,230,197,${.42*(1-progress)})`;
   brush.stroke();
  }
  return;
 }
 if(kind==='birds'){
  brush.lineWidth=1.7;
  for(let i=0;i<5;i++){
   const flight=(seconds*.29+i*.19)%1;
   const px=width*(.06+.88*flight), py=sourceY+(i-2)*height*.045+Math.sin(seconds*2+i)*height*.03;
   const flap=Math.sin(seconds*16+i)*5;
   brush.strokeStyle=`rgba(57,43,35,${.6*Math.sin(Math.PI*flight)})`;
   brush.beginPath();
   brush.moveTo(px-7,py-2-flap);
   brush.quadraticCurveTo(px-3,py-4,px,py);
   brush.quadraticCurveTo(px+3,py-4,px+7,py-2-flap);
   brush.stroke();
  }
  return;
 }
 const count={snow:46,leaves:15,motes:19,embers:22}[kind];
 for(let i=0;i<count;i++){
  const seed=(i*0.6180339887)%1, depth=(i*0.39771)%1;
  const pace=kind==='embers'?.48:kind==='leaves'?.19:.15;
  const progress=(seed+seconds*(pace+depth*.1))%1;
  let px=seed*width+Math.sin(seconds*(.6+depth)+i)*width*.055;
  let py=progress*height;
  let radius=1+2.2*depth, color='246,222,153', alpha=.5;
  if(kind==='motes'){
   px=sourceX+(depth-.5)*width*.62+Math.sin(seconds*.55+i)*width*.08;
   py=sourceY+(progress-.5)*height*.62;
   alpha=.55*Math.sin(Math.PI*progress);
  }
  if(kind==='embers'){
   px=sourceX+(depth-.5)*height*.24+Math.sin(seconds*2.7+i)*height*.025;
   py=sourceY-progress*height*.30;
   color=depth>.45?'255,185,73':'238,116,53';
   alpha=.78*(1-progress);
  }
  if(kind==='snow'){
   color='251,246,228';
   alpha=.69;
  }
  brush.save();
  brush.translate(px,py);
  brush.beginPath();
  if(kind==='leaves'){
   color=depth>.48?'167,100,39':'213,157,58';
   alpha=.75;
   brush.rotate(seconds*1.8+i);
   radius+=1.6;
   brush.ellipse(0,0,radius*1.65,radius*.64,0,0,2*Math.PI);
  }else brush.arc(0,0,radius,0,2*Math.PI);
  brush.fillStyle=`rgba(${color},${alpha})`;
  brush.fill();
  brush.restore();
 }
}

function pictureUrl(){
 return `/admin/api/onboarding/${encodeURIComponent(run)}/reader-preview-illustration`;
}

function updatePictureButton(){
 approveIllustration.disabled=pictureBusy||!scene.querySelector('img')?.naturalWidth;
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
 if(track)bookmarks.set(editionLanguage,position.disabled?restore:playbackMs());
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
 pictureGroup=manualPicture=undefined;
 const visuals=preview.book.visuals?.[edition.audio]??[];
 moment.replaceChildren(...visuals.map((shot,index)=>{
  const name=shot.id.replace(/^\d+-/u,'').replaceAll('-',' ').replace(/^./u,letter=>letter.toUpperCase());
  return new Option(`${formatTime(shot.startMs)} · ${name}`,String(index));
 }));
 moment.hidden=visuals.length<2;
 moment.disabled=true;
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

function playbackMs(){return Math.round(audio.currentTime*1000);}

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
 const atMs=Math.min(track.duration,Math.max(0,playbackMs()));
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

function renderTime(time=playbackMs()){
 if(!track)return;
 position.value=Math.min(time,track.duration);
 const current=formatTime(time),total=formatTime(track.duration);
 position.setAttribute('aria-valuetext',current+' of '+total);
 $('time').textContent=current+' / '+total;
 const index=atPassage(track,time);
 showPassage(index);
 drawPicture(time,index);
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
 play.disabled=position.disabled=openRemarks.disabled=moment.disabled=false;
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
 if(manualPicture&&preview.book.visuals?.[track.audio]){
  manualPicture=undefined;
  illustrationChoice.value='';
  renderTime();
 }
 if(audio.ended)audio.currentTime=0;
 playAudio();
});
position.addEventListener('input',()=>{
 audio.currentTime=Number(position.value)/1000;
 renderTime();
});
moment.addEventListener('change',()=>{
 const shot=preview.book.visuals?.[track.audio]?.[Number(moment.value)];
 if(!shot)return;
 manualPicture=undefined;
 illustrationChoice.value='';
 audio.currentTime=shot.startMs/1000;
 renderTime(shot.startMs);
});
$('speed').addEventListener('change',()=>{audio.playbackRate=Number($('speed').value);});
language.addEventListener('change',chooseLanguage);
narrator.addEventListener('change',()=>{
 const base=preview.book.editions[editionLanguage],next=selectedTrack(base);
 const current=position.disabled?restore:playbackMs();
 const index=atPassage(track,current);
 const before=track.passages[index].words,after=next.passages[index].words;
 const word=before.findLastIndex(item=>item.start<=current);
 const mapped=word<0?current:after[word].start+Math.min(current-before[word].start,after[word].end-after[word].start);
 voices.set(editionLanguage,narrator.value);
 void selectTrack(base,mapped,!audio.paused&&!audio.ended,next);
});
reducedMotion.addEventListener('change',()=>{if(track&&!reader.hidden)renderTime(position.disabled?restore:undefined);});
addEventListener('pagehide',event=>{if(event.persisted)audio.pause();else clearBook();});
