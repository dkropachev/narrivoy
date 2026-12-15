import {icon,escape,button,select,header} from './ui.js';
import {stages,phaseView,badge,isProcessing,progressCell,pipelineDetails,bindProgress,closeStagePopover} from './progress.js';

export const languages={en:'English',es:'Spanish',ru:'Russian'};
export function readerPreviewLink(book){
 const query=new URLSearchParams({run:book.runId,book:book.id??'',title:book.title,author:book.author??''});
 return '/admin/reader-preview.html?'+query;
}
const audienceOptions=['Boys / men','Girls / women','All readers','Unspecified'].map(value=>[value,value]);
const stageOptions=Object.entries(stages);
const emptyFilters=()=>({search:'',age:'',reader:'',stage:''});

export function setupCatalog({openRun,startDraft}){
 const $=selector=>document.querySelector(selector);
 const root=$('#onboarding-view'), bookStatus=$('#book-status-view'), coverage=$('#coverage-view');
 const state={selected:'',filters:emptyFilters(),coverage:{age:'',stage:''},sort:'priority',page:0};
 let rowClick;
 let titles=[],status='Loading submitted books…',error=false,connection='',renderedResults='';
 const books=()=>titles;
 const find=id=>titles.find(book=>book.id===id);
 const ageOptions=()=>[...new Set(titles.map(book=>book.age||'Unspecified'))]
  .sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).map(age=>[age,age]);
const size=8;
const matchesStage=(book,stage)=>!stage||(stage==='running'?isProcessing(book):phaseView(book)===stage);
function catalogTabs(){
 return [['','All titles'],['running','Processing'],['blocked','Blocked'],['sourced','Sourced']]
  .map(([id,label])=>[id,label,titles.filter(book=>matchesStage(book,id)).length]);
}
function filtered(){
 const {search,age,reader,stage}=state.filters;
 const query=search.trim().toLocaleLowerCase();
 return books().filter(b=>(!age||(b.age||'Unspecified')===age)&&(!reader||(b.readers||'Unspecified')===reader)&&matchesStage(b,stage)&&
  (!query||[b.title,b.author,b.subject,b.id].some(value=>value?.toLocaleLowerCase().includes(query))))
 .sort((a,b)=>{
   if(state.sort==='az')return a.title.localeCompare(b.title);
   if(state.sort==='za')return b.title.localeCompare(a.title);
   const priority=book=>isProcessing(book)?0:book.runId?1:2;
   return priority(a)-priority(b)||a.title.localeCompare(b.title);
 });
}
function catalogView(){
 return header('Book list','Find a title, start a manuscript, or follow its latest run.',button('New manuscript','new',{kind:'primary',icon:'plus'}))+
 `<section class="panel catalog-list" aria-label="Submitted books">
 <div class="list-heading"><div class="tabs" id="catalog-tabs" role="group" aria-label="Filter books by status">${catalogTabs().map(([id,label,count])=>`<button type="button" class="tab" aria-pressed="${id===state.filters.stage}" data-action="stage" data-id="${id}">${label}<span class="tag-count num">${count}</span></button>`).join('')}</div>
 <p class="connection-status" id="catalog-connection" role="status">${escape(connection)}</p></div>
 <div class="toolbar">
  <label class="search">${icon('search')}<input id="search" type="search" placeholder="Search title or author" aria-label="Search title or author" value="${escape(state.filters.search)}"></label>
  ${select('filter-age','Age range','All ages',ageOptions(),state.filters.age)}
  ${select('filter-reader','Intended readers','All audiences',audienceOptions,state.filters.reader)}
  ${select('filter-stage','Pipeline stage','All stages',stageOptions,state.filters.stage)}
 </div>
 <div id="catalog-results"></div>
 </section>`;
}
function renderCatalogResults(){
 const titles=filtered();
  state.page=Math.min(state.page,Math.max(0,Math.ceil(titles.length/size)-1));
 const first=state.page*size;
 const visible=titles.slice(first,first+size);
 for(const [id,,count] of catalogTabs()){
  const control=$(`#catalog-tabs [data-id="${id}"]`);
  control.setAttribute('aria-pressed',String(id===state.filters.stage));
  if(control.lastElementChild.textContent!==String(count))control.lastElementChild.textContent=count;
 }
 if($('#filter-stage'))$('#filter-stage').value=state.filters.stage;
 const identified=JSON.stringify([state.page,state.sort,titles.length,state.selected,visible.map(book=>[book.id,book.title,book.author,book.age,book.readers,book.runId])]);
 if(identified===renderedResults){bindProgress(root,books());return;}
 const focused=document.activeElement;
 const target=focused?.closest('.catalog-row');
 const focusKey=target&&root.contains(target)?{row:target.dataset.row,kind:focused.dataset.action||'stage-popover'}:null;
 closeStagePopover();
 renderedResults=identified;
 $('#catalog-results').innerHTML=visible.length?`<div class="table-scroll"><table aria-label="Submitted books">
 <thead><tr><th scope="col" aria-sort="${state.sort==='az'?'ascending':state.sort==='za'?'descending':'none'}"><button type="button" data-action="sort">Title ${icon('sort')}</button></th><th scope="col" class="hide-sm">Age</th><th scope="col" class="hide-sm">Intended readers</th><th scope="col">Progress</th></tr></thead>
 <tbody>${visible.map(book=>`<tr class="catalog-row" data-row="${escape(book.id)}" ${book.id===state.selected?'data-chosen':''}>
  <td class="title-cell"><a class="title-button" href="#book-status/${encodeURIComponent(book.id)}" data-action="select">${escape(book.title)}</a><small>${escape(book.author)}</small></td>
  <td class="age hide-sm">${escape(book.age||"Unspecified")}</td><td class="hide-sm">${escape(book.readers)}</td><td class="progress-cell"><div class="row-progress"><div>${progressCell(book)}</div>
   ${book.runId?`<a class="run-jump" data-action="open-run" href="#runs/${encodeURIComponent(book.runId)}" aria-label="Open run for ${escape(book.title)}">Open run ${icon('arrow')}</a>`:''}</div></td></tr>`).join('')}</tbody>
 </table></div><div class="table-foot"><span class="num" role="status">${first+1}–${Math.min(first+size,titles.length)} of ${titles.length} books</span><div>
 ${button('','prev',{icon:'left',kind:'icon',label:'Previous page',disabled:state.page===0})}
 ${button('','next',{icon:'right',kind:'icon',label:'Next page',disabled:first+size>=titles.length})}</div></div>`
 :`<div class="empty"><h3>${state.filters.stage==='running'?'No books are processing':'No books match these filters'}</h3><p>Try another title or clear the filters.</p><div class="actions" style="justify-content:center">${button('Clear filters','reset')}</div></div>`;
 bindProgress(root,books());
 if(focusKey){
  const restored=$(`.catalog-row[data-row="${CSS.escape(focusKey.row)}"] [data-action="${focusKey.kind}"]`);
  (restored??$('#search'))?.focus({preventScroll:true});
 }
}
function renderBookStatus(){
 const id=location.hash.split('/')[1]??encodeURIComponent(state.selected);
 const book=titles.find(entry=>encodeURIComponent(entry.id)===id);
 if(book){
  state.selected=book.id;
  bookStatus.innerHTML=detailView(book);
  return;
 }
 bookStatus.innerHTML=header('Book status','Select a title from the book list.', '<a class="button" href="#onboarding">Back to book list</a>')+
  `<p class="panel empty" role="status">${escape(status||(id?'This title is unavailable.':'Choose a book to see its status.'))}
  ${error?button('Retry','retry'):''}</p>`;
}
function detailView(book){
 const observed=book.observedAt?new Date(book.observedAt).toLocaleString():'';
 const editions=(book.editions??[]).filter(edition=>/^https?:\/\//i.test(edition.url));
 const review=book.runId&&(book.stage==='review'||book.milestones?.bundle?.state==='done');
 const action=book.runId?`<div class="run-actions">
  ${review?`<a class="button primary" href="${escape(readerPreviewLink(book))}">Open reader preview ${icon('arrow')}</a>
  <a class="button" href="#runs/${encodeURIComponent(book.runId)}/review">Open Review Studio ${icon('arrow')}</a>`:''}
  <a class="button${review?'':' primary'}" href="#runs/book/${encodeURIComponent(book.id)}">View runs ${icon('arrow')}</a>
 </div>`:button('Prepare manuscript','new',{id:book.id,kind:'primary',icon:'arrow'});
 return `<a href="#onboarding" class="back-link">Back to book list</a>
 ${header(escape(book.title),escape(book.author),action)}
 <section class="panel record-panel" aria-label="Book status">
 <div class="detail-top">${badge(phaseView(book))}${observed?`<p class="small muted">Recorded ${escape(observed)}</p>`:''}</div>
 ${book.runId?`<div class="run-stage-list">${pipelineDetails(book,true)}</div>`:'<p class="muted">No manuscript run yet.</p>'}
 <section class="detail-section"><h3>Book details</h3>
 <dl class="facts"><div><dt>Age range</dt><dd>${escape(book.age||'Unspecified')}</dd></div><div><dt>Audience</dt><dd>${escape(book.readers||'Unspecified')}</dd></div><div><dt>Subject</dt><dd>${escape(book.subject||'Unspecified')}</dd></div></dl>
 </section>
 <section class="detail-section"><h3>Source editions</h3>${editions.length?editions.map(edition=>`<div class="edition">
 <div><a href="${escape(edition.url)}" target="_blank" rel="noreferrer">${escape(languages[edition.lang]??edition.lang.toUpperCase())}</a><small>${escape(edition.rights)}${edition.translator?` · ${escape(edition.translator)}`:''}</small></div>${icon('external')}</div>`).join(''):`<p class="small muted">No external source edition recorded.</p>`}</section>
 ${book.note?`<div class="detail-section"><h3>Editorial note</h3><p class="small muted">${escape(book.note)}</p></div>`:''}
 </section>`;
}
function coverageView(){
 const all=books();
 const matches=all.filter(b=>(!state.coverage.age||(b.age||'Unspecified')===state.coverage.age)&&(!state.coverage.stage||phaseView(b)===state.coverage.stage));
 const groupAges=ageOptions().map(([age])=>age);
 const groups=groupAges.filter(age=>!state.coverage.age||age===state.coverage.age).map(age=>({age,books:matches.filter(b=>(b.age||'Unspecified')===age)}));
 const counts=list=>[
  list.filter(b=>b.readers==='Boys / men').length,list.filter(b=>b.readers==='Girls / women').length,
  list.filter(b=>!['Boys / men','Girls / women'].includes(b.readers)).length
 ];
 const total=counts(matches);
 const max=Math.max(1,...groups.map(group=>all.filter(b=>(b.age||'Unspecified')===group.age).length));
 const rows=groups.flatMap(group=>stageOptions.map(([id,label])=>{
  const list=group.books.filter(b=>phaseView(b)===id);
  return list.length?{age:group.age,id,label,list}:null;
 }).filter(Boolean));
 return header('Catalog coverage','Compare intended audiences across age ranges and onboarding stages.',button('Browse titles','browse',{icon:'arrow'}))+
 `<section class="panel analytics">
 <h2>Titles by age and audience</h2><p class="muted num">${matches.length} ${matches.length===1?'title':'titles'} · ${total[0]} Boys / men · ${total[1]} Girls / women${total[2]?` · ${total[2]} other`:''}</p>
 <div class="toolbar">${select('coverage-age','Coverage age range','All ages',ageOptions(),state.coverage.age)}
 ${select('coverage-stage','Coverage pipeline stage','All stages',stageOptions,state.coverage.stage)}</div>
 <div class="legend"><span><i class="swatch boys"></i>Boys / men</span><span><i class="swatch girls"></i>Girls / women</span>${total[2]?'<span><i class="swatch other"></i>Other</span>':''}</div>
 <div class="chart" aria-label="Book counts by age range">${groups.map(({age,books:list})=>`<div class="chart-line"><button type="button" data-action="drill" data-id="${escape(age)}" aria-label="Browse titles for age ${escape(age)}">${escape(age)}</button><div class="bar" aria-hidden="true">${counts(list).map((n,i)=>`<span class="${['boys','girls','other'][i]}" style="width:${n/max*100}%"></span>`).join('')}</div><span class="num" aria-label="${counts(list)[0]} boys or men, ${counts(list)[1]} girls or women, ${counts(list)[2]} other, ${list.length} total">${list.length}</span></div>`).join('')}</div>
 </section>
 <section class="panel coverage-table" style="margin-top:16px"><div class="table-scroll" tabindex="0" role="region" aria-label="Breakdown by pipeline stage"><table>
 <caption>Breakdown by pipeline stage</caption><thead><tr><th scope="col">Age</th><th scope="col">Stage</th><th scope="col">Boys / men</th><th scope="col">Girls / women</th><th scope="col">Other</th><th scope="col">Total</th></tr></thead><tbody>
 ${rows.map(({age,id,list})=>`<tr><td>${escape(age)}</td><td>${badge(id)}</td>${counts(list).map(count=>`<td>${count}</td>`).join('')}<td><a href="#onboarding" data-action="drill" data-id="${escape(age)}" data-stage="${id}" aria-label="Show ${list.length} ${stages[id].toLowerCase()} ${list.length===1?'title':'titles'} for age ${escape(age)}">${list.length}</a></td></tr>`).join('')||'<tr><td colspan="6">No titles match these filters.</td></tr>'}</tbody></table></div><p class="table-scroll-note small muted">Scroll across to see every audience count.</p></section>`;
}

 function renderCatalog(){
  renderedResults='';
  root.innerHTML=catalogView();
  if(status){
   $('#catalog-results').innerHTML=`<div class="empty" role="status">${escape(status)}
    ${error?'<div class="actions"><a class="button" href="#onboarding" data-action="retry">Retry</a></div>':''}</div>`;
   return;
  }
  renderCatalogResults();
 }
 function renderCoverage(){
  coverage.innerHTML=status?header('Catalog coverage','Compare intended audiences across age ranges and onboarding stages.')+
   `<p class="panel empty" role="status">${escape(status)} ${error?button('Retry','retry'):''}</p>`:coverageView();
 }
 function selectBook(event,row){
  const {row:id}=row.dataset;
  const openStatus=()=>{if(!root.hidden)location.hash=`book-status/${encodeURIComponent(id)}`;};
  if(event.detail===0||event.pointerType==='touch'||!find(id)?.runId)openStatus();
  // Give a second mouse click a chance to open the run before leaving the list.
  else rowClick=setTimeout(openStatus,500);
 }
 function activate(event){
  clearTimeout(rowClick);
  const control=event.target.closest('[data-action]');
  if(!control){
   const row=event.target.closest('.catalog-row');
   if(row)selectBook(event,row);
   return;
  }
  const {action,id,stage}=control.dataset;
  if(action==='stage-popover'||action==='open-run')return;
  if(action==='select'&&(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey))return;
  event.preventDefault();
  if(action==='new')startDraft(find(id));
  if(action==='select')selectBook(event,control.closest('.catalog-row'));
  if(action==='stage'){
   state.filters.stage=id;state.page=0;renderCatalogResults();
  }
  if(action==='prev'||action==='next'){
   state.page+=action==='prev'?-1:1;renderCatalogResults();
   $(`[data-action=${action}]:enabled`)?.focus();
  }
  if(action==='sort'){
   state.sort=state.sort==='az'?'za':'az';state.page=0;renderCatalogResults();$('[data-action=sort]').focus();
  }
  if(action==='reset'){
   state.filters=emptyFilters();state.page=0;renderCatalog();$('#search').focus();
  }
  if(action==='browse')location.hash='onboarding';
  if(action==='retry')root.dispatchEvent(new Event('retry-catalog'));
  if(action==='drill'){
   state.filters={...emptyFilters(),age:id,stage:stage??state.coverage.stage};
   state.page=0;location.hash='onboarding';
  }
 }
 root.addEventListener('click',activate);
 root.addEventListener('dblclick',event=>{
  clearTimeout(rowClick);
  if(event.target.closest('[data-action="stage-popover"],[data-action="open-run"]'))return;
  const row=event.target.closest('.catalog-row');
  const runId=row&&find(row.dataset.row)?.runId;
  if(runId)openRun(runId);
 });
 bookStatus.addEventListener('click',activate);
 coverage.addEventListener('click',activate);
 root.addEventListener('input',event=>{
  if(event.target.id!=='search')return;
  state.filters.search=event.target.value;state.page=0;renderCatalogResults();
 });
 root.addEventListener('change',event=>{
  const {id,value}=event.target;
  if(!id.startsWith('filter-'))return;
  state.filters[id.slice(7)]=value;state.page=0;renderCatalogResults();
 });
 coverage.addEventListener('change',event=>{
  const {id,value}=event.target;
  if(!id.startsWith('coverage-'))return;
  state.coverage[id.slice(9)]=value;renderCoverage();$(`#${id}`).focus({preventScroll:true});
 });
 return {
  renderCatalog,renderCoverage,renderBookStatus,
  setConnection(message){
   connection=message;
   const node=$('#catalog-connection');
   if(node&&node.textContent!==message)node.textContent=message;
  },
  setBooks(books){
   if(!status&&JSON.stringify(titles)===JSON.stringify(books))return;
   titles=books; status=''; error=false;
   if(!root.hidden){
    if(!renderedResults)renderCatalog();else renderCatalogResults();
   }
   if(!bookStatus.hidden)renderBookStatus();
   if(!coverage.hidden)renderCoverage();
  },
  setStatus(message,failed=false){
   status=message;error=failed;
   if(!root.hidden)renderCatalog();
   if(!bookStatus.hidden)renderBookStatus();
   if(!coverage.hidden)renderCoverage();
  },
  reset(){
   clearTimeout(rowClick);
   titles=[];state.selected='';state.filters=emptyFilters();
   state.coverage={age:'',stage:''};state.sort='priority';state.page=0;
   status='Loading submitted books…';error=false;connection='';renderedResults='';root.replaceChildren();bookStatus.replaceChildren();coverage.replaceChildren();
  },
 };
}
