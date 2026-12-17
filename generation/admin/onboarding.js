import {setupCatalog,languages,readerPreviewLink} from './catalog.js';
import {escape,icon} from './ui.js';
import {activityText,closeStagePopover,bindProgress,isProcessing,needsAttention,progressButton,progressCell,pipelineDetails,phaseView,stages as phaseLabels} from './progress.js';

export function setupOnboarding(session){
 const $=id=>document.getElementById(id);
 const limit=12*1024*1024;
 let selected='',polling,requestNumber=0,ready=false,busy=false,step=0,hosted=false;
 let submissions=[],runs=[],catalogLoaded=false,loadingCatalog,workerOnline=false,listRequest=0,listTimer;
 let runFilter='all',runScope,renderedRunList='';
 let currentBundle='',renderedStages='',renderedPending='',renderedProgress='';
 let reviewReady=false,reviewBinding,reviewPhase;
 const objectUrls=new Set();
 const catalog=setupCatalog({openRun,startDraft});

 function notice(message,error=false){
  const status=$(!$('submit-view').hidden?'submit-status':!$('runs-view').hidden?'runs-status':'onboarding-status');
  if(status.textContent!==message)status.textContent=message;
  status.classList.toggle('error',error);
 }
 function setText(id,text){if($(id).textContent!==text)$(id).textContent=text;}
 async function action(fn){try{await fn();}catch(error){if(error.name!=='AbortError')notice(error.message,true);}}
 async function api(path,body){
  const response=await session.request(`/admin/api${path}`,body===undefined?{}:{
   method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  });
  return response.json();
 }
 function bookForRun(run){
  const book=submissions.find(book=>book.id===run.bookId);
  return {...book,...run,runId:run.id,title:book?.title||run.name||run.id};
 }
 function recordedRuns(){
  return submissions.filter(book=>book.runId).map(book=>({
   id:book.runId,bookId:book.id,name:book.title,stage:book.stage,milestones:book.milestones,recorded:true,
  }));
 }
 function lastKnownRuns(){
  const observed=new Set(runs.map(run=>run.id));
  return [...runs.map(run=>({...run,recorded:true})),...recordedRuns().filter(run=>!observed.has(run.id))];
 }
 function refreshCatalog(known=runs){
  if(!catalogLoaded)return;
  const latest=new Map();
  for(const run of known)if(!latest.has(run.bookId))latest.set(run.bookId,run);
  catalog.setBooks(submissions.map(book=>{
   const run=latest.get(book.id);
   return run?{...book,runId:run.id,stage:book.stage==='published'&&!isProcessing(run)?book.stage:run.stage,
    milestones:run.milestones??(book.runId===run.id?book.milestones:undefined),recorded:!!run.recorded}:book.runId?{...book,recorded:true}:book;
  }));
 }
 async function loadCatalog(){
  if(loadingCatalog)return loadingCatalog;
  if(!catalogLoaded)catalog.setStatus('Loading submitted books…');
  const request=(async()=>{
   try{
    submissions=hosted?(await api('/onboarding/submissions')).books:[];
    if(!session.isSignedIn())return;
    catalogLoaded=true;
    const ages=[...new Set(submissions.map(book=>book.age).filter(Boolean))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
    const control=$('manuscript-age'),previous=control.value;
    control.replaceChildren(new Option('Unspecified',''),...ages.map(age=>new Option(age,age)));
    control.value=previous;
    refreshCatalog();
   }catch(error){
    if(error.name!=='AbortError')catalog.setStatus(error.message,true);
   }
  })();
  loadingCatalog=request;
  try{await request;}finally{if(loadingCatalog===request)loadingCatalog=undefined;}
 }
 $('onboarding-view').addEventListener('retry-catalog',()=>void loadCatalog());
 $('book-status-view').addEventListener('retry-catalog',()=>void loadCatalog());
 function useLiveRuns(live){
  const liveIds=new Set(live.map(run=>run.id));
  runs=[...live,...recordedRuns().filter(run=>!liveIds.has(run.id))];
  workerOnline=true;
 }
 function listVisible(view){return session.isSignedIn()&&!document.hidden&&!$(`${view}-view`).hidden;}
 async function refreshLists(view,manual=false){
  clearTimeout(listTimer);
  if(!listVisible(view))return;
  const request=++listRequest;
  const runList=view==='runs';
  if(runList&&manual){$('refresh-runs').disabled=true;notice('Refreshing runs…');}
  const current=()=>request===listRequest&&listVisible(view);
  try{
   const {runs:live}=await api('/onboarding');
   if(!current())return;
   useLiveRuns(live);
   if(runList){setText('runs-connection','Live updates');notice('');renderRunList();}
   catalog.setConnection('Live updates');
   refreshCatalog();
  }catch(error){
   if(!current()||error.name==='AbortError')return;
   runs=lastKnownRuns();workerOnline=false;
   if(runList){setText('runs-connection','');notice('Processing worker unavailable. Showing the last recorded status.',true);renderRunList();}
   catalog.setConnection('Worker offline · Last recorded status');
   refreshCatalog();
  }finally{
   if(current()){
    if(runList)$('refresh-runs').disabled=false;
    if(runList||view==='onboarding')listTimer=setTimeout(()=>void refreshLists(view),8000);
   }
  }
 }

 function startDraft(book){
  $('manuscript-form').reset();
  $('submit-status').textContent='';
  for(const [id,value] of Object.entries({
   'manuscript-title':book?.title,'book-id':book?.id,'manuscript-author':book?.author,
   'manuscript-age':book?.age,'manuscript-readers':book?.readers,'manuscript-subject':book?.subject,
   'source-language':book?.editions?.find(edition=>Object.hasOwn(languages,edition.lang))?.lang??'en',
  }))$(id).value=value??'';
  $('narrations').replaceChildren();
  addNarration();
  showStep(0,false);
  location.hash='submit';
 }
 function openRun(id){
  location.hash=`runs/${encodeURIComponent(id)}`;
 }
 function renderRunList(loading=false){
  const scope=location.hash.split('/')[2];
  if(runScope!==scope){runScope=scope;runFilter='all';$('run-search').value='';}
  const book=submissions.find(item=>encodeURIComponent(item.id)===scope);
  const books=runs.filter(run=>!scope||encodeURIComponent(run.bookId)===scope).map(bookForRun);
  const filters={all:()=>true,running:isProcessing,attention:needsAttention};
  for(const control of $('run-filters').querySelectorAll('button')){
   const id=control.dataset.runFilter;
   const count=String(books.filter(filters[id]).length);
   if(control.lastElementChild.textContent!==count)control.lastElementChild.textContent=count;
   control.setAttribute('aria-pressed',String(id===runFilter));
  }
  const query=$('run-search').value.trim().toLocaleLowerCase();
  const visible=books.filter(book=>filters[runFilter](book)&&[book.title,book.runId].some(value=>value.toLocaleLowerCase().includes(query)));
  const back=$('runs-book-link');
  back.hidden=!book;
  if(book){
   back.href=`#book-status/${encodeURIComponent(book.id)}`;
   back.textContent='Back to book status';
  }
  setText('runs-title',book?`Runs for ${book.title}`:'Runs');
  const total=`${books.length} ${books.length===1?'run':'runs'}`;
  setText('run-count',loading&&!books.length?'':visible.length===books.length?total:`${visible.length} of ${total}`);
  const signature=JSON.stringify([scope,runFilter,query,loading,visible.map(book=>[book.runId,book.title])]);
  if(signature===renderedRunList){bindProgress($('runs-view'),books);return;}
  const focused=document.activeElement;
  const focusedRow=focused?.closest('.run-row');
  const key=focusedRow?.dataset.runId;
  const focusProgress=focused?.matches('.milestone-trigger');
  closeStagePopover();renderedRunList=signature;
  $('run-results').innerHTML=visible.length?`<div class="table-scroll"><table aria-label="Recent runs">
   <thead><tr><th scope="col">${scope?'Run':'Book'}</th><th scope="col">Progress</th></tr></thead><tbody>
   ${visible.map(book=>`<tr class="run-row" data-run-id="${escape(book.runId)}">
    <td class="title-cell"><a class="title-button" href="#runs/${encodeURIComponent(book.runId)}">${escape(scope?book.runId:book.title)} ${icon('arrow')}</a>${scope?'':`<small>${escape(book.runId)}</small>`}</td>
    <td class="progress-cell">${progressCell(book)}</td></tr>`).join('')}</tbody></table></div>`
   :`<div class="empty muted"><p>${loading?'Loading runs…':query?'No runs match that search.':runFilter==='running'?'No runs are processing.':runFilter==='attention'?'No runs need attention.':'No manuscript runs yet.'}</p></div>`;
  bindProgress($('runs-view'),books);
  if(key){
   const row=$('run-results').querySelector(`[data-run-id="${CSS.escape(key)}"]`);
   (row?.querySelector(focusProgress?'.milestone-trigger':'.title-button')??$('run-search')).focus({preventScroll:true});
  }
 }
 $('run-search').insertAdjacentHTML('beforebegin',icon('search'));
 $('run-search').oninput=()=>renderRunList();
 $('run-filters').onclick=event=>{
  const control=event.target.closest('[data-run-filter]');
  if(control){runFilter=control.dataset.runFilter;renderRunList();}
 };
 function showRunTab(tab){
  for(const button of $('run-tabs').querySelectorAll('[data-run-tab]'))button.setAttribute('aria-pressed',String(button.dataset.runTab===tab));
  for(const pane of $('run-detail').querySelectorAll('[data-run-pane]'))pane.hidden=pane.dataset.runPane!==tab;
  if(tab==='review')showReviewStudio();
  else pauseReviewStudio();
 }
 function pauseReviewStudio(){
  $('run-review-frame').contentWindow?.postMessage({type:'narrivoy-review-pause'},location.origin);
 }
 function showReviewStudio(){
  const visible=reviewReady&&!$('run-detail').querySelector('[data-run-pane="review"]').hidden;
  const frame=$('run-review-frame');
  $('review-unavailable').hidden=reviewReady;
  $('run-reader-preview').hidden=!reviewReady;
  frame.hidden=!visible;
  if(visible){
   const path='/admin/review-studio/?'+new URLSearchParams({run:selected,...(reviewBinding?{bundle:reviewBinding}:{}),
    ...(reviewPhase?{phase:reviewPhase}:{})});
   if(frame.getAttribute('src')!==path)frame.src=path;
  }
 }
 window.addEventListener('message',event=>{
  const frame=$('run-review-frame');
  if(event.origin!==location.origin||event.source!==frame.contentWindow||!reviewReady||!selected)return;
  if(event.data?.type==='narrivoy-review-height'&&Number.isFinite(event.data.height)){
   frame.style.height=Math.min(12000,Math.max(520,event.data.height+2))+'px';
  }
  if(event.data?.type==='narrivoy-review-changed'&&listVisible('run-page'))void action(()=>updateRun(selected));
 });
 $('run-tabs').onclick=event=>{
  const tab=event.target.closest('[data-run-tab]');
  if(tab)showRunTab(tab.dataset.runTab);
 };
 $('approval-shortcut').onclick=()=>{
  showRunTab('approval');
  $('run-tabs').querySelector('[data-run-tab="approval"]').focus();
 };
 function showStep(next,focus=true){
  step=next;
  for(const pane of $('manuscript-form').querySelectorAll('[data-submit-step]')){
   pane.hidden=Number(pane.dataset.submitStep)!==step;
   pane.inert=pane.hidden;
   if(!pane.hidden&&focus)pane.querySelector('h2').focus();
  }
  [...$('submit-steps').children].forEach((item,index)=>{
   if(index===step)item.setAttribute('aria-current','step');else item.removeAttribute('aria-current');
  });
 }
 function configuredNarrations(){
  return [...$('narrations').children].map(row=>Object.fromEntries(
   [...row.querySelectorAll('input,select')].map(input=>[input.name,input.value.trim()])));
 }
 function validateStep(){
  for(const control of $('manuscript-form').querySelectorAll(`[data-submit-step="${step}"] input,[data-submit-step="${step}"] select`)){
   if(!control.reportValidity())return false;
  }
  if(step===0){
   const file=$('manuscript').files[0];
   if(!file?.size||file.size>limit)throw Error('Choose a manuscript up to 12 MB.');
   if(!$('manuscript-title').value.trim())throw Error('Enter a title.');
  }
  if(step===1){
   const takes=configuredNarrations();
   if(!takes.some(take=>take.language===$('source-language').value))throw Error('Add a narration in the manuscript language.');
   if(new Set(takes.map(take=>`${take.language}/${take.persona}`)).size!==takes.length)throw Error('Use a unique language and persona for each narration.');
   const facts=[['Title',$('manuscript-title').value],['File',$('manuscript').files[0].name],
    ['Source language',languages[$('source-language').value]],['Narrations',takes.map(take=>languages[take.language]).join(', ')]];
   $('submit-facts').innerHTML=facts.map(([label,value])=>`<div><dt>${label}</dt><dd>${escape(value)}</dd></div>`).join('');
  }
  return true;
 }
 $('manuscript-form').addEventListener('click',event=>{
  if(event.target.closest('[data-submit-back]')){notice('');showStep(step-1);}
  if(event.target.closest('[data-submit-next]'))void action(async()=>{
   notice('');
   if(validateStep()){
    if(step===0&&$('narrations').children.length===1&&!$('narrations').querySelector('input').value){
     $('narrations').querySelector('select').value=$('source-language').value;
    }
    showStep(step+1);
   }
  });
 });
 function addNarration(){
  const row=document.createElement('div');
  row.className='narration-pair';
  row.innerHTML=`<div class="form-grid">
   <label class="field">Narration language <select name="language" required><option value="">Choose a language</option><option value="es">Spanish</option><option value="en">English</option><option value="ru">Russian</option></select></label>
   <label class="field">Persona ID <input name="persona" required pattern="[a-z0-9]+(?:\\x2d[a-z0-9]+)*" maxlength="96" placeholder="darya"></label>
  </div>
  <button type="button" class="remove-narration">Remove narration</button>`;
  row.querySelector('button').onclick=()=>{row.remove();updateNarrationRows();};
  $('narrations').append(row);
  updateNarrationRows();
  if($('narrations').children.length===1)row.querySelector('select').value=$('source-language').value;
  return row;
 }
 function updateNarrationRows(){
  const buttons=$('narrations').querySelectorAll('.remove-narration');
  for(const button of buttons) button.hidden=buttons.length===1;
  $('add-narration').disabled=buttons.length>=12;
 }
 function updateControls(){
  $('start-onboarding').disabled=busy||!ready;
  const animation=$('start-animation');
  if(animation)animation.disabled=busy||!ready;
  for(const id of ['export-run','stop-run'])$(id).disabled=busy;
  $('publish-package').disabled=busy;
  $('submit-status').dataset.busy=String(busy);
  for(const button of $('pending-clips').querySelectorAll('button')) button.disabled=busy||!ready;
  for(const id of ['resume-run','recheck-bundle'])$(id).disabled=busy||!ready||$('run-detail').dataset.recorded==='true';
 }
 function encodeFile(file){
  return new Promise((resolve,reject)=>{
   const reader=new FileReader();
   reader.onload=()=>resolve(String(reader.result).split(',',2)[1]);
   reader.onerror=()=>reject(Error('Could not read the selected manuscript.'));
   reader.readAsDataURL(file);
  });
 }
 $('manuscript').onchange=()=>{
  const file=$('manuscript').files[0];
  if(file&&!$('book-id').value) $('book-id').value=file.name.replace(/\.[^.]+$/,'').normalize('NFKD')
   .toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,96).replace(/^-|-$/g,'');
 };
 $('add-narration').onclick=()=>addNarration().querySelector('select').focus();
 addNarration();
 updateControls();


 $('manuscript-form').onsubmit=event=>{
  event.preventDefault();
  void action(async()=>{
   if(step!==2||busy||!ready)return;
   const file=$('manuscript').files[0];
   if(!file?.size||file.size>limit)throw Error('Choose a manuscript up to 12 MB.');
   const metadata=Object.fromEntries(['title','author','age','readers','subject'].map(field=>[field,$(`manuscript-${field}`).value.trim()]));
   busy=true;updateControls();notice('Uploading the manuscript…');
   try{
    const {id}=await api('/onboarding',{bookId:$('book-id').value,sourceLanguage:$('source-language').value,
     name:file.name,manuscript:await encodeFile(file),narrations:configuredNarrations(),metadata});
    catalogLoaded=false;
    $('manuscript-form').reset();$('narrations').replaceChildren();addNarration();showStep(0,false);
    openRun(id);
   }finally{busy=false;updateControls();}
  });
 };

 async function loadRuns(){
  const requested=location.hash.split('/')[1];
  if(requested!==encodeURIComponent(selected)){
   hideRun();
   $('run-empty').textContent='Loading run…';
  }
  const request=++requestNumber;
  $('refresh-run').disabled=true;
  notice('Loading runs…');
  try{
   const {runs:live}=await api('/onboarding');
   if(request!==requestNumber)return;
   useLiveRuns(live);
   notice('');
  }catch(error){
   if(error.name==='AbortError'||request!==requestNumber)return;
   runs=lastKnownRuns();
   workerOnline=false;
   notice('Processing worker unavailable. Showing the last recorded status.',true);
  }finally{
   if(request===requestNumber){
    $('refresh-run').disabled=false;
   }
  }
  if(request!==requestNumber)return;
  await chooseRun(runs.find(run=>encodeURIComponent(run.id)===requested));
  refreshCatalog();
 }
 async function chooseRun(run){
  const id=run?.id??'';
  const changed=selected!==id;
  if(changed)hideRun();
  selected=id;
  const book=submissions.find(item=>item.id===run?.bookId);
  $('run-back-link').href=book?`#runs/book/${encodeURIComponent(book.id)}`:'#runs';
  if(!id){
   $('run-empty').textContent='This run is unavailable.';
   return;
  }
  if(location.hash.split('/')[2]==='review')showRunTab('review');
  else if(changed)showRunTab('progress');
  bindProgress($('run-page-view'),[bookForRun(run)]);
  if(!workerOnline||run?.recorded){
   showRecordedRun(run);
   queueRunRefresh(id,8000);
   return;
  }
  await updateRun(id);
 }
 $('refresh-runs').onclick=()=>action(()=>refreshLists('runs',true));
 $('refresh-run').onclick=()=>action(async()=>{
  if(hosted)await loadCatalog();
  await loadRuns();
 });

 function showRecordedRun(run){
  if(!run)return;
  showRunProgress(bookForRun({...run,recorded:true}));
  for(const id of ['resume-run','recheck-bundle','stop-run','export-run','publish-run','review-before-staging',
   'download-approval','rejected-suno-review','approval-shortcut','run-stages','log-details'])$(id).hidden=true;
  $('approval-empty').hidden=false;
  $('approval-empty').textContent='Reconnect the processing worker to review approvals.';
  reviewReady=false;
  reviewBinding=undefined;
  $('run-review-tab').hidden=true;
  pauseReviewStudio();showReviewStudio();
  $('review-unavailable').textContent='Reconnect the processing worker to open Review Studio.';
  renderBundle(null,run.id);
  $('bundle-empty').textContent='Reconnect the processing worker to access the review bundle.';
 }
 function releaseMedia(){
  for(const url of objectUrls)URL.revokeObjectURL(url);
  objectUrls.clear();
  $('bundle-stories').replaceChildren();
 }
 function hideRun(){
  if($('approval-dialog').open)$('approval-dialog').close('cancel');
  ++requestNumber;clearTimeout(polling);selected='';currentBundle='';renderedStages='';renderedPending='';renderedProgress='';
  releaseMedia();
  $('run-detail').hidden=true;
  $('resume-run').hidden=$('recheck-bundle').hidden=$('stop-run').hidden=$('approval-shortcut').hidden=true;
  $('run-stages').open=false;
  reviewReady=false;
  reviewBinding=undefined;
  $('run-review-tab').hidden=true;
  $('run-review-frame').removeAttribute('src');
  $('run-review-frame').removeAttribute('style');
  showReviewStudio();
  setText('run-title','Run details');setText('run-meta','');
  $('run-empty').hidden=false;
  $('run-progress').replaceChildren();
  $('run-milestones').replaceChildren();
  $('pending-clips').replaceChildren();
  $('rejected-suno-review').open=false;
  delete $('rejected-suno-review').dataset.signature;
  $('rejected-suno-clips').replaceChildren();
  $('stage-list').replaceChildren();
  $('run-log').textContent='';
  $('publication-state').textContent='';
  $('publish-form').reset();
  $('publish-run').open=false;
 }
 const stageLabel=name=>name.split('/').map(part=>part.replaceAll('-',' ')).join(' / ');
 function renderStages(stages){
  const signature=JSON.stringify(stages);
  if(signature===renderedStages)return;
  renderedStages=signature;
  const items=stages.map(stage=>{
   const item=document.createElement('li');
   const title=document.createElement('strong');
   title.textContent=`${stageLabel(stage.name)} · ${stage.status}`;
   item.append(title);
   for(const line of [...new Set([stage.error,...(stage.findings??[])].filter(Boolean))]){
    const note=document.createElement('div');note.textContent=line;item.append(note);
   }
   return item;
  });
  $('stage-list').replaceChildren(...items);
 }
 function renderRejectedSunoTakes(stages){
  const groups=stages.flatMap(stage=>{
   if(!/^[^/]+\/narration\/[^/]+\/[^/]+\/[^/]+$/u.test(stage.name))return [];
   const clips=(stage.providerIds??[]).flatMap(id=>{
    if(!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id))return [];
    const prefix=`${id}: `;
    const findings=(stage.findings??[]).filter(note=>note.startsWith(prefix)).map(note=>note.slice(prefix.length));
    return findings.length?[{id,findings}]:[];
   });
   return clips.length?[{name:stage.name,clips}]:[];
  });
  const count=groups.reduce((total,group)=>total+group.clips.length,0);
  const review=$('rejected-suno-review');
  review.hidden=count===0;
  const signature=JSON.stringify(groups);
  if(signature===review.dataset.signature)return count;
  review.dataset.signature=signature;
  $('rejected-suno-summary').textContent=`Review ${count} rejected Suno ${count===1?'take':'takes'}`;
  $('rejected-suno-clips').replaceChildren(...groups.map(({name,clips})=>{
   const section=document.createElement('section'),heading=document.createElement('h3'),list=document.createElement('ul');
   heading.textContent=stageLabel(name);
   for(const {id,findings} of clips){
    const item=document.createElement('li'),link=document.createElement('a');
    link.href=`https://suno.com/song/${id}`;link.target='_blank';link.rel='noopener noreferrer';
    link.textContent=`Listen to rejected take (${id.slice(0,8)})`;
    const notes=document.createElement('ul');
    for(const finding of findings){
     const note=document.createElement('li');note.textContent=finding;notes.append(note);
    }
    item.append(link,notes);list.append(item);
   }
   section.append(heading,list);return section;
  }));
  return count;
 }
 function renderApprovals(stages,running){
  const pending=new Map();
  if(!running)for(const stage of stages){
   for(const clip of stage.pendingSunoDownloadIds??[]) pending.set(clip,stage.name);
   if(stage.downloadApproval) pending.set(stage.downloadApproval.clipId,stage.name);
  }
  $('download-approval').hidden=!pending.size;
  const rejected=renderRejectedSunoTakes(stages);
  $('approval-empty').hidden=Boolean(pending.size||rejected);
  const signature=JSON.stringify([...pending]);
  if(signature===renderedPending)return rejected;
  renderedPending=signature;
  $('pending-clips').replaceChildren(...[...pending].map(([clip,stage])=>{
   const row=document.createElement('div');row.className='clip-row';
   const link=document.createElement('a');link.href=`https://suno.com/song/${clip}`;
   link.target='_blank';link.rel='noopener noreferrer';link.textContent=`Listen to ${stageLabel(stage)} (${clip.slice(0,8)})`;
   const approve=document.createElement('button');approve.textContent='Approve download and resume';
   approve.onclick=()=>{
    const dialog=$('approval-dialog');
    dialog.returnValue='';
    dialog.onclose=()=>{
     if(dialog.returnValue==='approve'&&selected===dialog.dataset.run)void action(()=>operate('/resume',{clip}));
    };
    dialog.dataset.run=selected;
    dialog.showModal();
   };
   row.append(link,approve);return row;
  }));
  return rejected;
 }

 function addMedia(container,runId,path,label,kind){
  const slot=document.createElement('div');slot.className='bundle-media';
  const button=document.createElement('button');button.textContent=label;
  slot.append(button);container.append(slot);
  button.onclick=()=>action(async()=>{
   button.disabled=true;
   try{
    const response=await session.request(`/admin/api/onboarding/${runId}/asset?path=${encodeURIComponent(path)}`);
    if(kind==='text'){
     const pre=document.createElement('pre');pre.className=path.endsWith('.txt')?'review-text':'';pre.textContent=await response.text();
     if(selected===runId)slot.append(pre);
    }else{
     const data=await response.blob();
     if(selected!==runId)return;
     const url=URL.createObjectURL(data);objectUrls.add(url);
     const media=document.createElement(kind);
     if(kind==='audio'){media.controls=true;media.preload='metadata';media.setAttribute('aria-label',label);}
     else media.alt=label;
     media.src=url;slot.append(media);
    }
    button.hidden=true;
   }finally{button.disabled=false;}
  });
 }
 function renderBundle(bundle,runId){
  $('run-bundle').hidden=!bundle;
  $('bundle-empty').hidden=!!bundle;
  const signature=JSON.stringify(bundle);
  if(signature===currentBundle)return;
  currentBundle=signature;
  releaseMedia();
  if(!bundle)return;
  $('bundle-status').textContent=bundle.incompleteStories.length
   ?`${bundle.stories.length} ready to review. Incomplete stories: ${bundle.incompleteStories.join(', ')}.`
   :`${bundle.stories.length} ${bundle.stories.length===1?'story':'stories'} ready to review. Audio review: ${bundle.audioReview}.`;
  const contents=$('bundle-stories');
  addMedia(contents,runId,bundle.source,'View extracted manuscript','text');
  addMedia(contents,runId,bundle.sourceManifest,'View source provenance','text');
  for(const story of bundle.stories){
   const details=document.createElement('details'),title=document.createElement('summary');
   details.open=bundle.stories.length===1;
   title.textContent=story.title;details.append(title);contents.append(details);
   const tabs=document.createElement('div');
   tabs.className='tabs bundle-tabs';
   tabs.setAttribute('aria-label',`Review media for ${story.title}`);
   details.append(tabs);
   const panes=['Manuscript','Illustration','Audio'].map((name,index)=>{
    const control=document.createElement('button'),pane=document.createElement('div');
    control.type='button';control.className='tab';control.textContent=name;
    control.setAttribute('aria-pressed',String(index===0));pane.hidden=index!==0;
    tabs.append(control);details.append(pane);
    control.onclick=()=>{
     [...tabs.children].forEach((button,i)=>{
      button.setAttribute('aria-pressed',String(i===index));panes[i].hidden=i!==index;
      if(i!==index)for(const audio of panes[i].querySelectorAll('audio'))audio.pause();
     });
    };
    return pane;
   });
   addMedia(panes[0],runId,story.source??bundle.source,'View story manuscript','text');
   addMedia(panes[0],runId,story.metadata,'View approved production plan','text');
   if(!story.illustrations?.length)panes[1].textContent='No illustrations in this story.';
   for(const [i,path] of (story.illustrations??[]).entries())addMedia(panes[1],runId,path,`View illustration ${i+1}`,'img');
   if(!story.narrations?.length)panes[2].textContent='No narration takes in this story.';
   for(const take of story.narrations??[]){
    const heading=document.createElement('h3');heading.textContent=`${take.language} · ${take.persona}`;panes[2].append(heading);
    for(const [key,label] of [['narration','Narration'],['sound','Sound effects'],['music','Music'],['timeline','Script and timing']]) {
     addMedia(panes[2],runId,take[key],`Load ${label.toLowerCase()}`,key==='timeline'?'text':'audio');
    }
   }
  }
 }


 function showRunProgress(book){
  $('run-detail').hidden=false;
  $('run-detail').dataset.recorded=String(!!book.recorded);
  $('run-empty').hidden=true;
  setText('run-title',book.title);
  setText('run-meta',[book.author,book.runId].filter(Boolean).join(' · '));
  const phase=phaseView(book);
  const current=activityText(book);
  setText('run-state',isProcessing(book)?`Processing · ${current}`:current&&!book.recorded?`${phaseLabels[phase]} · ${current}`:
   book.recorded&&phase==='running'?'Was processing':phaseLabels[phase]);
  setText('run-connection',book.recorded?'Last recorded status':'Live worker status');
  const signature=JSON.stringify([book.runId,book.stage,book.milestones,book.recorded]);
  if(signature===renderedProgress)return;
  renderedProgress=signature;
  const trigger=$('run-progress').querySelector('.milestone-trigger');
  if(trigger?.dataset.progress!==book.runId)$('run-progress').innerHTML=progressButton(book);
  bindProgress($('run-page-view'),[book]);
  const findingsWereOpen=$('run-milestones').querySelector('.plan-blocker details')?.open;
  const animationWasFocused=document.activeElement?.id==='start-animation';
  $('run-milestones').innerHTML=pipelineDetails(book,true);
  const findings=$('run-milestones').querySelector('.plan-blocker details');
  if(findings&&findingsWereOpen)findings.open=true;
  if(animationWasFocused){
   const target=$('start-animation')??$('run-milestones').querySelector('[data-stage="animation"]');
   if(target){target.tabIndex=target.tagName==='BUTTON'?0:-1;target.focus({preventScroll:true});}
  }
 }
 function queueRunRefresh(id,delay){
  if(listVisible('run-page'))polling=setTimeout(()=>void action(()=>updateRun(id)),delay);
 }
 async function updateRun(id){
  clearTimeout(polling);
  const request=++requestNumber;
  let run;
  try{
   run=await api(`/onboarding/${id}`);
  }catch(error){
   if(error.name==='AbortError'||selected!==id||request!==requestNumber)return;
   notice('Live run details unavailable. Showing the last recorded status.',true);
   showRecordedRun(runs.find(item=>item.id===id));
   queueRunRefresh(id,8000);
   return;
  }
  if(selected!==id||request!==requestNumber)return;
  const previous=runs.find(item=>item.id===id);
  if(/^(Live run details|Processing worker) unavailable/.test($('onboarding-status').textContent))notice('');
  workerOnline=true;
  const stage=run.stage??(run.complete?'review':run.running?'running':run.stages.some(item=>item.pendingSunoDownloadIds?.length||item.downloadApproval)?'awaiting-approval':previous.stage);
  const updated={...previous,stage,milestones:run.milestones??previous.milestones,recorded:false};
  const book=submissions.find(item=>item.id===(updated.bookId??run.bookId));
  const changed=JSON.stringify(previous)!==JSON.stringify(updated);
  if(changed){
   runs=runs.map(item=>item.id===id?updated:item);
   refreshCatalog();
  }
  showRunProgress(bookForRun(updated));
  const focused=document.activeElement;
  const awaitsApproval=stage==='awaiting-approval';
  const rejected=renderApprovals(run.stages,run.running);
  $('approval-shortcut').hidden=!awaitsApproval&&!rejected;
  setText('approval-shortcut',awaitsApproval?'Review Suno take':'Review Suno takes');
  $('resume-run').hidden=run.complete||run.running||awaitsApproval||run.revised;
  $('recheck-bundle').hidden=!run.complete||!!run.revised||['queued','running'].includes(run.milestones?.animation?.state);
  $('stop-run').hidden=!run.running;
  if(focused?.hidden&&['resume-run','recheck-bundle','stop-run','approval-shortcut'].includes(focused.id))$('run-state').focus({preventScroll:true});
  $('export-run').hidden=!run.complete;
  $('publish-run').hidden=!run.complete||!!(run.milestones?.humanReview&&run.milestones.humanReview.state!=='done');
  $('review-before-staging').hidden=!run.complete||!$('publish-run').hidden;
  reviewReady=run.complete;
  reviewBinding=run.reviewBinding;
  const animationState=run.milestones?.animation?.state;
  reviewPhase=run.milestones?.editorialReview?.state!=='done'?'editorial':
   animationState&&!['done','skipped'].includes(animationState)?'animation-'+(animationState==='blocked'?'blocked':'pending'):'final';
  $('run-review-tab').hidden=!reviewReady;
  if(reviewReady)$('run-reader-preview').href=readerPreviewLink({runId:id,id:book?.id,title:book?.title??'',author:book?.author});
  $('review-unavailable').textContent=run.bundleReviewIssue??'Review Studio opens when the bundle has been verified.';
  if(!reviewReady)pauseReviewStudio();
  showReviewStudio();
  $('run-stages').hidden=!run.stages.length;
  $('approval-empty').textContent='No Suno takes to review.';
  $('bundle-empty').textContent=run.bundleReviewIssue??'The bundle will appear after manuscript, audio, and timing checks finish.';
  $('catalog-title').required=(run.bundle?.stories.length??0)>1;
  if(!$('publish-run').open){
   if(!$('book-author').value)$('book-author').value=book?.author??'';
   if(!$('catalog-title').value)$('catalog-title').value=book?.title??'';
  }
  if(run.publication&&!$('publish-run').open)$('package-version').value=run.publication.version+1;
  $('publication-state').textContent=run.publication?`Package ${run.publication.id} v${run.publication.version} staged.`:'';
  $('log-details').hidden=!run.log;
  $('run-log').textContent=run.log??'';
  renderStages(run.stages);renderBundle(run.bundle,id);updateControls();
  if(['queued','running'].includes(run.milestones?.animation?.state))queueRunRefresh(id,2500);
  else if(!run.complete)queueRunRefresh(id,run.running?2500:8000);
 }
 async function operate(operation,body={}){
  if(busy||!selected)return;
  const id=selected;
  clearTimeout(polling);++requestNumber;busy=true;updateControls();
  try{
   notice(operation==='/animation'?'Queuing animation…':operation==='/stop'?'Stopping run…':'Resuming run…');
   await api(`/onboarding/${id}${operation}`,body);
   if(selected===id){notice('');await updateRun(id);}
  }catch(error){if(selected===id)queueRunRefresh(id,8000);throw error;}
  finally{busy=false;updateControls();}
 }
 $('resume-run').onclick=()=>action(()=>operate('/resume'));
 $('recheck-bundle').onclick=()=>action(()=>operate('/resume'));
 $('run-milestones').addEventListener('click',event=>{
  if(event.target.closest('#start-animation'))void action(()=>operate('/animation'));
 });
 $('stop-run').onclick=()=>action(()=>operate('/stop'));
 $('export-run').onclick=()=>action(async()=>{
  const id=selected;
  busy=true;updateControls();notice('Preparing the bundle download…');
  try {
   const response=await session.request(`/admin/api/onboarding/${id}/bundle`);
   const blob=await response.blob();
   if(id!==selected)return;
   const url=URL.createObjectURL(blob);
   const link=document.createElement('a');link.href=url;link.download=`${id}.zip`;link.click();
   setTimeout(()=>URL.revokeObjectURL(url),30000);
   notice('Bundle download ready.');
  } finally {busy=false;updateControls();}
 });

 $('publish-form').onsubmit=event=>{
  event.preventDefault();
  void action(async()=>{
   if(busy||!selected)return;
   const id=selected;
   const details={author:$('book-author').value,title:$('catalog-title').value,version:$('package-version').valueAsNumber};
   busy=true;updateControls();notice('Building the reader package…');
   try{
    const {version}=await api(`/onboarding/${id}/publish`,details);
    if(selected===id){
     $('confirm-publication').checked=false;
     $('package-version').value=version+1;
     await updateRun(id);
    }
    notice('Reader package staged.');
   }finally{busy=false;updateControls();}
  });
 };

 document.addEventListener('visibilitychange',()=>{
  if(document.hidden){clearTimeout(polling);clearTimeout(listTimer);return;}
  if(listVisible('runs'))void refreshLists('runs');
  else if(hosted&&listVisible('onboarding'))void refreshLists('onboarding');
  else if(!busy&&listVisible('run-page'))void action(()=>selected?updateRun(selected):loadRuns());
 });

 return {
  async load(view,isHosted){
   ++listRequest;clearTimeout(listTimer);
   hosted=isHosted;
   if(view==='onboarding')catalog.renderCatalog();
   if(view==='book-status')catalog.renderBookStatus();
   if(view==='coverage')catalog.renderCoverage();
   if(!catalogLoaded)await loadCatalog();
   if(!session.isSignedIn())return;
   if(hosted&&['onboarding','book-status','coverage'].includes(view))void refreshLists(view);
   if(view==='runs'&&!$('runs-view').hidden){
    renderRunList(!runs.length);
    await refreshLists('runs');
   }
   if(view==='run-page'&&!$('run-page-view').hidden){
    const requested=location.hash.split('/')[1];
    const run=runs.find(item=>encodeURIComponent(item.id)===requested);
    if(workerOnline&&run){
     notice('');
     await action(()=>chooseRun(run));
    }
    else await action(loadRuns);
   }
  },
  pauseRun(){
   clearTimeout(polling);clearTimeout(listTimer);++requestNumber;++listRequest;
   for(const media of $('run-detail').querySelectorAll('audio'))media.pause();
   pauseReviewStudio();
  },
  setCodexStatus(status){
   ready=status==='signed-in';
   updateControls();
  },
  reset(){
   ++listRequest;clearTimeout(listTimer);ready=false;submissions=[];runs=[];catalogLoaded=false;loadingCatalog=undefined;workerOnline=false;
   runFilter='all';renderedRunList='';$('run-search').value='';setText('runs-connection','');
   catalog.reset();
   $('manuscript-form').reset();$('narrations').replaceChildren();addNarration();showStep(0,false);
   $('run-results').replaceChildren();$('run-count').textContent='';
   $('runs-status').textContent='';
   $('onboarding-status').textContent='';$('submit-status').textContent='';
   hideRun();updateControls();
  },
 };
}
