export function setupLibrary(session) {
 const $=id=>document.getElementById(id);
 $('language').value='en';
 let selected='',book,position=0,objectUrls=[],books=[],opening=0;
 function notice(message,error=false){$('library-status').textContent=message;$('library-status').classList.toggle('error',error);}
 async function api(path,body,method){const r=await session.request('/admin/api'+path,{method:method||(body?'POST':'GET'),headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});return r.json();}
 async function action(fn){try{await fn();}catch(e){if(e.name!=='AbortError')notice(e.message,true);}}
 function bookTitle(book){return book.metadata.titles?.en||book.metadata.titles?.es||book.metadata.titles?.ru||book.id;}
 function renderLibrary(){
  const query=$('library-filter').value.trim().toLocaleLowerCase();
  const visible=books.filter(book=>[bookTitle(book),book.id].some(field=>field.toLocaleLowerCase().includes(query)));
  $('books').replaceChildren(...visible.map(book=>{
   const button=document.createElement('button');
   button.className='book';
   button.setAttribute('aria-pressed',String(selected===book.id));
   button.append(document.createTextNode(bookTitle(book)));
   const label=document.createElement('small');
   label.textContent=book.published?`Published · v${book.version}`:'Draft';
   button.append(label);
   button.onclick=()=>action(()=>openBook(book.id));
   return button;
  }));
  if(!visible.length)$('books').textContent=query?'No stories match your search.':'No titles in the editorial library.';
 }
 async function library(){
  const data=await api('/books');
  books=data.books;
  renderLibrary();
  if(!selected&&books.length)await openBook(books[0].id);
 }
 function showTab(name){
  for(const button of $('editor-tabs').querySelectorAll('[data-editor]'))button.setAttribute('aria-pressed',String(button.dataset.editor===name));
  for(const pane of $('editor').querySelectorAll('[data-editor-pane]'))pane.hidden=pane.dataset.editorPane!==name;
  if(name!=='preview')$('audio').pause();
 }
 $('editor-tabs').onclick=event=>{
  const tab=event.target.closest('[data-editor]');
  if(tab)showTab(tab.dataset.editor);
 };
 $('edit-passage').onclick=()=>{
  showTab('text');
  $('translation').closest('details').open=true;
  $('translation').focus();
 };
 $('library-filter').oninput=renderLibrary;
 $('open-import').onclick=()=>{
  $('library-import').open=true;
  $('source').focus();
 };

 async function asset(path){const r=await session.request(`/admin/api/books/${selected}/asset?path=${encodeURIComponent(path)}`);const url=URL.createObjectURL(await r.blob());objectUrls.push(url);return url;}
 async function openBook(id){$('audio').pause();objectUrls.forEach(URL.revokeObjectURL);objectUrls=[];const request=++opening;const next=await api(`/books/${id}/document`);if(request!==opening)return;selected=id;book=next;renderLibrary();$('editor').hidden=false;if(!book.editions?.[$('language').value]&&book.editions){$('language').value=Object.keys(book.editions)[0];}$('title').textContent=book.editions?.[$('language').value]?.title||book.source?.title||id;$('status').textContent=book.status==='draft'?'Draft · narration and alignment must pass before publication':'Publication requires a complete validated book package';$('scenes-json').value=JSON.stringify(book.scenes||[],null,2);$('scene').replaceChildren();for(const s of book.scenes||[]){const o=document.createElement('option');o.value=s.id;o.textContent=s.title;$('scene').append(o);}await edition();await jobs();}
 async function edition(){const language=$('language').value,e=book.editions?.[language];$('audio').pause();$('audio').removeAttribute('src');$('audio').load();$('translation-editor').hidden=!e||language==='es';$('edit-passage').hidden=!e||language==='es';if(!e){notice('This edition has not been generated yet.');$('scene-layers').replaceChildren();$('scene-caption').textContent='';$('passage').textContent=book.source?.passages?.[0]?.text||'';$('preview-passage').textContent=$('passage').textContent;$('preview-title').textContent='Source text';return;}notice('');$('title').textContent=e.title;for(const option of $('scene').options)option.textContent=e.passages.find(p=>p.sceneId===option.value)?.title||option.textContent;$('scene').value=e.passages[0].sceneId;position=0;$('timeline').max=e.duration||10000;$('timeline').value=0;if(e.audio)$('audio').src=await asset(e.audio);await scene();}
 async function scene(){const e=book.editions?.[$('language').value],s=book.scenes?.find(s=>s.id===$('scene').value);if(!s)return;const p=e?.passages.find(p=>p.sceneId===s.id);$('passage').textContent=p?.text||'';$('preview-passage').textContent=p?.text||'';$('preview-title').textContent=p?.title||s.title;$('translation').value=p?.text||'';const cue=e?.cues.find(c=>c.sceneId===s.id);$('anchor').value=p?.words.find(w=>w.id===cue?.wordId)?.text||'';$('scene-caption').textContent=p?.title||s.title;const background=document.createElement('img');background.className='background';background.alt=p?.title||s.title;background.src=await asset(s.background);$('scene-layers').replaceChildren(background);for(const l of s.layers){const img=document.createElement('img');img.alt='';img.className='layer';img.dataset.id=l.id;img.style.left=(l.x*100)+'%';img.style.top=(l.y*100)+'%';img.style.width=(l.width*100)+'%';img.src=await asset(l.asset);$('scene-layers').append(img);}render();}
 function render(){const e=book?.editions?.[$('language').value],s=book?.scenes?.find(s=>s.id===$('scene').value);if(!e||!s)return;const words=e.passages.flatMap(p=>p.words);for(const img of $('scene-layers').querySelectorAll('.layer')){const cue=e.cues.find(c=>c.sceneId===s.id&&c.layerId===img.dataset.id);const w=words.find(w=>w.id===cue?.wordId);const t=w?.start,elapsed=t==null?-1:position-t;const active=!cue||elapsed>=0;const progress=$('reduced').checked?1:!cue?0:cue.repeat?(Math.max(0,elapsed)%cue.duration)/cue.duration:Math.min(1,Math.max(0,elapsed)/cue.duration);img.style.opacity=active?1:0;img.style.transform='translate(-50%,-50%)';if(cue?.action==='drift')img.style.transform+=` translateX(${progress*$('scene-layers').clientWidth*.35}px)`;if(cue?.action==='flicker')img.style.opacity=active?($('reduced').checked?1:.78+Math.sin(progress*Math.PI*2)*.22):0;if(cue?.action==='sweep'){img.style.transformOrigin='left center';img.style.transform=`translateY(-50%) rotate(${150+progress*65}deg)`;}if(cue?.action==='open'){img.style.opacity=1;img.style.transform+=` scaleX(${1-progress*.9})`;}}}
 $('reload').onclick=()=>action(library);$('language').onchange=()=>action(edition);$('scene').onchange=()=>action(async()=>{const p=book.editions?.[$('language').value]?.passages.find(p=>p.sceneId===$('scene').value);position=p?.words[0]?.start||0;$('audio').currentTime=position/1000;$('timeline').value=position;await scene();});$('reduced').onchange=render;
 $('timeline').oninput=()=>{position=Number($('timeline').value);if($('audio').src)$('audio').currentTime=position/1000;render();};$('audio').ontimeupdate=()=>action(async()=>{position=$('audio').currentTime*1000;$('timeline').value=position;const e=book?.editions?.[$('language').value],p=e?.passages.findLast(p=>p.words[0]?.start<=position);if(p&&p.sceneId!==$('scene').value){$('scene').value=p.sceneId;await scene();}render();});
 $('import').onclick=()=>action(async()=>{const b=await api('/books/import',JSON.parse($('source').value));await library();await openBook(b.id);notice('Source imported. Generate text to prepare editions.');});
 for(const b of document.querySelectorAll('[data-stage]'))b.onclick=()=>action(async()=>{await api(`/books/${selected}/generate`,{stage:b.dataset.stage});notice('Generation queued. Run the backend worker to process it.');await jobs();});
 $('save-scenes').onclick=()=>action(async()=>{const scenes=JSON.parse($('scenes-json').value);await api(`/books/${selected}/scenes`,scenes,'PUT');book.scenes=scenes;await scene();notice('Scene directions saved.');});
 $('save-translation').onclick=()=>action(async()=>{await api(`/books/${selected}/translations/${$('language').value}`,{passageId:$('scene').value,text:$('translation').value,anchorPhrase:$('anchor').value},'PUT');notice('Translation override saved. Generate text, then narration and alignment to rebuild this edition.');});
 $('publish').onclick=()=>action(async()=>{await api(`/books/${selected}/publish`,{});notice('Validated package published. The package is available for production publication.');await library();});
 async function jobs(){const data=await api('/jobs');$('jobs').replaceChildren();for(const j of data.jobs.filter(j=>j.book_id===selected)){const d=document.createElement('div');d.className='job';d.textContent=`${j.stage} · ${j.status} · attempt ${j.attempts}`;if(j.error){const error=document.createElement('div');error.className='error';error.textContent=j.error;d.append(error);}if(['queued','running','failed','cancelled'].includes(j.status)){const b=document.createElement('button');const operation=['failed','cancelled'].includes(j.status)?'retry':'cancel';b.textContent=operation;b.onclick=()=>action(async()=>{await api(`/jobs/${j.id}/${operation}`,{});await jobs();});d.append(b);}$('jobs').append(d);}}
 setInterval(()=>{if(selected&&session.isSignedIn()&&!$('books-view').hidden)action(jobs);},5000);

 return {
  load:()=>action(library),
  reset:()=>{
   opening++;books=[];showTab('preview');$('library-filter').value='';
   $('editor').hidden=true;
   $('audio').pause();
   $('audio').removeAttribute('src');
   objectUrls.forEach(URL.revokeObjectURL);
   objectUrls=[];
   selected='';
   book=undefined;
   for(const id of ['books','jobs','scene-layers','passage','title','status','scene-caption','library-status']) $(id).replaceChildren();
  },
 };
}
