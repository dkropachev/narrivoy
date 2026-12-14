export function setupOnboarding(session) {
 const $=id=>document.getElementById(id);
 const limit=12*1024*1024;
 let selected='',polling,requestNumber=0,ready=false,busy=false;
 let submissions=[],runs=[];
 const stageLabels={
  sourced:'Sourced',queued:'Queued',running:'Processing','awaiting-approval':'Awaiting approval',
  blocked:'Blocked',review:'Ready for review',published:'Published',
 };
 let currentBundle='',renderedStages='',renderedPending='';
 const objectUrls=new Set();

 function notice(message,error=false){$('onboarding-status').textContent=message;$('onboarding-status').classList.toggle('error',error);}
 async function action(fn){try{await fn();}catch(error){if(error.name!=='AbortError')notice(error.message,true);}}
 async function api(path,body){
  const response=await session.request(`/admin/api${path}`,body===undefined?{}:{
   method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  });
  return response.json();
 }
 function selectedSubmission(){
  return submissions.find(book=>book.id===$('submission-book').value);
 }
 function matchingRun(book){
  return runs.find(run=>(run.bookId??run.id.replace(/-\d+$/u,''))===book.id);
 }
 function submissionStage(book){
  return book.stage==='published'?book.stage:matchingRun(book)?.stage??book.stage??'sourced';
 }
 function refreshAgeOptions(){
  const ageFilter=$('submissions-age');
  const previous=ageFilter.value;
  const ages=[...new Set(submissions.map(book=>book.age).filter(Boolean))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
  ageFilter.replaceChildren(new Option('All ages',''),...ages.map(age=>new Option(age,age)));
  ageFilter.value=ages.includes(previous)?previous:'';
 }
 for(const [stage,label] of Object.entries(stageLabels))$('submissions-stage').add(new Option(label,stage));
 function showBreakdown(books){
  const groups=new Map();
  for(const book of books){
   const age=book.age||'Unspecified';
   const stage=submissionStage(book);
   const key=`${age}/${stage}`;
   if(!groups.has(key))groups.set(key,{age,stage,boys:0,girls:0,other:0});
   const group=groups.get(key);
   if(book.readers==='Boys / men')++group.boys;
   else if(book.readers==='Girls / women')++group.girls;
   else ++group.other;
  }
  const rows=[...groups.values()].sort((a,b)=>a.age.localeCompare(b.age,undefined,{numeric:true})||
   stageLabels[a.stage].localeCompare(stageLabels[b.stage]));
  const total=rows.reduce((sum,row)=>[sum[0]+row.boys,sum[1]+row.girls,sum[2]+row.other],[0,0,0]);
  $('submissions-totals').querySelectorAll('td').forEach((cell,index)=>{cell.textContent=[...total,books.length][index];});
  $('submissions-breakdown').replaceChildren(...rows.map(({age,stage,boys,girls,other})=>{
   const row=document.createElement('tr');
   for(const value of [age,stageLabels[stage],boys,girls,other,boys+girls+other]){
    const cell=document.createElement('td');
    cell.textContent=value;
    row.append(cell);
   }
   return row;
  }));
 }
 function showSubmission(){
  const book=selectedSubmission();
  $('submission-detail').hidden=!book;
  if(!book)return;
  $('submission-summary').textContent=[book.author,book.age,book.readers,book.subject].filter(Boolean).join(' · ');
  $('submission-stage').textContent=stageLabels[submissionStage(book)];
  $('submission-note').textContent=book.note??'';
  $('submission-sources').replaceChildren(...book.editions.filter(edition=>/^https?:\/\//u.test(edition.url)).map(edition=>{
   const row=document.createElement('li');
   const link=document.createElement('a');
   link.href=edition.url;
   link.target='_blank';
   link.rel='noopener noreferrer';
   link.textContent=[edition.title,edition.lang.toUpperCase(),edition.translator,edition.rights].filter(Boolean).join(' · ');
   row.append(link);
   return row;
  }));
  const run=matchingRun(book);
  $('submission-open').disabled=!!book.runId&&!run;
  $('submission-open').textContent=run?'Open onboarding run':book.runId?'Run details unavailable':'Prepare manuscript upload';
 }
 function showSubmissions(){
  const list=$('submission-book');
  const previous=list.value;
  const query=$('submissions-search').value.trim().toLowerCase();
  const age=$('submissions-age').value;
  const stage=$('submissions-stage').value;
  const matches=submissions.filter(book=>(!age||book.age===age)&&(!stage||submissionStage(book)===stage)&&
   [book.title,book.author,book.id].some(value=>value.toLowerCase().includes(query)));
  list.replaceChildren(...matches.map(book=>new Option(book.title,book.id)));
  list.value=matches.some(book=>book.id===previous)?previous:matches[0]?.id??'';
  $('submissions-status').textContent=(query||age||stage)?`${matches.length} of ${submissions.length} books`:`${submissions.length} submitted books`;
  showBreakdown(matches);
  showSubmission();
 }
 async function loadSubmissions(){
  $('onboarding-submissions').hidden=false;
  try{
   const {books}=await api('/onboarding/submissions');
   submissions=books;
   refreshAgeOptions();
   showSubmissions();
  }catch(error){
   if(error.name!=='AbortError')$('submissions-status').textContent=error.message;
  }
 }
 $('submissions-search').oninput=showSubmissions;
 $('submissions-age').onchange=showSubmissions;
 $('submissions-stage').onchange=showSubmissions;
 $('submission-book').onchange=showSubmission;
 $('submission-open').onclick=()=>action(async()=>{
  const book=selectedSubmission();
  if(!book)return;
  const run=matchingRun(book);
  if(run){
   $('run-select').value=run.id;
   await chooseRun(run.id);
   $('run-select').focus();
   return;
  }
  $('book-id').value=book.id;
  const source=book.editions.find(edition=>['en','es','ru'].includes(edition.lang));
  if(source)$('source-language').value=source.lang;
  $('manuscript').focus();
 });
 function addNarration(){
  const row=document.createElement('div');
  row.className='narration-pair';
  row.innerHTML=`<div class="form-pair">
   <label>Narration language <select name="language" required><option value="">Choose a language</option><option value="es">Spanish</option><option value="en">English</option><option value="ru">Russian</option></select></label>
   <label>Persona ID <input name="persona" required pattern="[a-z0-9]+(?:\\x2d[a-z0-9]+)*" maxlength="96" placeholder="darya"></label>
  </div><label>Approved Suno reference <input name="reference" type="url" required maxlength="120" placeholder="https://suno.com/song/…"></label>
  <button type="button" class="remove-narration">Remove narration</button>`;
  row.querySelector('button').onclick=()=>{row.remove();updateNarrationRows();};
  $('narrations').append(row);
  updateNarrationRows();
  return row;
 }
 function updateNarrationRows(){
  const buttons=$('narrations').querySelectorAll('.remove-narration');
  for(const button of buttons) button.hidden=buttons.length===1;
  $('add-narration').disabled=buttons.length>=12;
 }
 function updateControls(){
  $('start-onboarding').disabled=busy||!ready;
  for(const id of ['resume-run','export-run','stop-run']) $(id).disabled=busy;
  $('publish-package').disabled=busy;
  for(const button of $('pending-clips').querySelectorAll('button')) button.disabled=busy||!ready;
  if($('run-detail').hidden===false) $('resume-run').disabled=busy||!ready;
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
   if(busy||!ready)return;
   const file=$('manuscript').files[0];
   if(!file||!file.size||file.size>limit)throw Error('Choose a manuscript no larger than 12 MB.');
   const narrations=[...$('narrations').children].map(row=>Object.fromEntries(
    [...row.querySelectorAll('input,select')].map(input=>[input.name,input.value.trim()])));
   const sourceLanguage=$('source-language').value;
   if(!narrations.some(take=>take.language===sourceLanguage))throw Error('Add a narration in the manuscript language.');
   busy=true;updateControls();notice('Uploading the manuscript…');
   try {
    const {id}=await api('/onboarding',{bookId:$('book-id').value,sourceLanguage,
     name:file.name,manuscript:await encodeFile(file),narrations});
    notice('Onboarding started. You can leave this page and return to the run.');
    await loadRuns(id);
   } finally {busy=false;updateControls();}
  });
 };

 async function loadRuns(id=selected){
  ({runs}=await api('/onboarding'));
  if(submissions.length)showSubmissions();
  $('run-select').replaceChildren(new Option('Choose a run',''),...runs.map(run=>new Option(`${run.name} (${run.id})`,run.id)));
  $('run-select').value=id||runs[0]?.id||'';
  await chooseRun($('run-select').value);
 }
 function releaseMedia(){
  for(const url of objectUrls)URL.revokeObjectURL(url);
  objectUrls.clear();
  $('bundle-stories').replaceChildren();
 }
 function hideRun(){
  ++requestNumber;clearTimeout(polling);selected='';currentBundle='';renderedStages='';renderedPending='';
  releaseMedia();
  $('run-detail').hidden=true;
  $('pending-clips').replaceChildren();
  $('stage-list').replaceChildren();
  $('run-log').textContent='';
  $('publication-state').textContent='';
  $('publish-form').reset();
  $('publish-run').open=false;
 }
 async function chooseRun(id){
  if(selected!==id) hideRun();
  selected=id;
  if(id) await updateRun(id);
 }
 $('run-select').onchange=()=>action(()=>chooseRun($('run-select').value));
 $('refresh-runs').onclick=()=>action(()=>loadRuns());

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
 function renderApprovals(stages,running){
  const pending=new Map();
  if(!running)for(const stage of stages){
   for(const clip of stage.pendingSunoDownloadIds??[]) pending.set(clip,stage.name);
   if(stage.downloadApproval) pending.set(stage.downloadApproval.clipId,stage.name);
  }
  $('download-approval').hidden=!pending.size;
  const signature=JSON.stringify([...pending]);
  if(signature===renderedPending)return;
  renderedPending=signature;
  $('pending-clips').replaceChildren(...[...pending].map(([clip,stage])=>{
   const row=document.createElement('div');row.className='clip-row';
   const link=document.createElement('a');link.href=`https://suno.com/song/${clip}`;
   link.target='_blank';link.rel='noopener noreferrer';link.textContent=`Listen to ${stageLabel(stage)} (${clip.slice(0,8)})`;
   const approve=document.createElement('button');approve.textContent='Approve download and resume';
   approve.onclick=()=>action(()=>operate('/resume',{clip}));
   row.append(link,approve);return row;
  }));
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
     const pre=document.createElement('pre');pre.textContent=await response.text();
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
   title.textContent=story.title;details.append(title);contents.append(details);
   addMedia(details,runId,story.metadata,'View approved production plan','text');
   for(const [i,path] of (story.illustrations??[]).entries())addMedia(details,runId,path,`View illustration ${i+1}`,'img');
   for(const take of story.narrations??[]){
    const heading=document.createElement('h5');heading.textContent=`${take.language} · ${take.persona}`;details.append(heading);
    for(const [key,label] of [['narration','Narration'],['sound','Sound effects'],['music','Music'],['timeline','Script and timing']]) {
     addMedia(details,runId,take[key],`Load ${label.toLowerCase()}`,key==='timeline'?'text':'audio');
    }
   }
  }
 }

 async function updateRun(id){
  clearTimeout(polling);
  const request=++requestNumber;
  const run=await api(`/onboarding/${id}`);
  if(selected!==id||request!==requestNumber)return;
  $('run-detail').hidden=false;
  $('run-title').textContent=run.sourceName;
  const completed=run.stages.filter(stage=>stage.status==='complete').length;
  $('run-state').textContent=run.complete?'Onboarding complete.':run.running
   ?`Running. ${completed} stages completed.`:run.stages.length?'Run paused. Review the stage details to continue.':'Ready to resume.';
  $('resume-run').hidden=run.running;
  $('resume-run').textContent=run.complete?'Verify or repair run':'Resume run';
  $('stop-run').hidden=!run.running;
  $('export-run').hidden=!run.complete;
  $('publish-run').hidden=!run.complete;
  $('catalog-title').required=(run.bundle?.stories.length??0)>1;
  if(run.publication&&!$('publish-run').open) $('package-version').value=run.publication.version+1;
  $('publication-state').textContent=run.publication?`Published ${run.publication.id} v${run.publication.version} to the local catalog.`:'';
  $('log-details').hidden=!run.log;
  $('run-log').textContent=run.log;
  renderStages(run.stages);
  renderApprovals(run.stages,run.running);
  renderBundle(run.bundle,id);
  updateControls();
  if(run.running)polling=setTimeout(()=>action(()=>updateRun(id)),2000);
 }
 async function operate(operation,body={}){
  if(busy||!selected)return;
  const id=selected;
  busy=true;updateControls();
  try{await api(`/onboarding/${id}${operation}`,body);if(selected===id)await updateRun(id);}
  finally{busy=false;updateControls();}
 }
 $('resume-run').onclick=()=>action(()=>operate('/resume'));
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
    notice('Reader package published to the local catalog.');
   }finally{busy=false;updateControls();}
  });
 };

 return {
  load:hosted=>Promise.all([hosted?loadSubmissions():undefined,action(loadRuns)]),
  setCodexStatus(status){
   ready=status==='signed-in';
   updateControls();
  },
  reset(){
   ready=false;
   submissions=[];
   runs=[];
   $('onboarding-submissions').hidden=true;
   $('submissions-search').value='';
   $('submissions-stage').value='';
   refreshAgeOptions();
   showSubmissions();
   $('manuscript-form').reset();
   $('narrations').replaceChildren();
   addNarration();
   $('run-select').replaceChildren(new Option('Choose a run',''));
   $('onboarding-status').textContent='';
   hideRun();
  },
 };
}
