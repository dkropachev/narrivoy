import {icon,escape} from './ui.js';

export const stages={sourced:'Sourced',queued:'Queued',running:'Processing','awaiting-approval':'Awaiting approval',blocked:'Blocked',review:'Ready for review',published:'Published'};
export const phaseView=book=>Object.hasOwn(stages,book.stage)?book.stage:'sourced';
export const badge=stage=>`<span class="stage ${stage}">${stages[stage]}</span>`;

const milestoneNames=[
 ['extract','Manuscript extraction'],
 ['sections','Story sections'],
 ['plan','Production plan'],
 ['translation','Translation'],
 ['art','Illustrations'],
 ['voice','Narration'],
 ['effects','Sound effects'],
 ['music','Background music'],
 ['mix','Audio timing and mix'],
 ['bundle','Review bundle'],
];
const milestoneText={done:'Done',running:'In progress',blocked:'Blocked',approval:'Needs approval',waiting:'Waiting',queued:'Queued',skipped:'Not needed',unknown:'Unrecorded'};
function blockedPlan(book){
 const plan=book.milestones?.plan;
 return book.stage==='blocked'&&plan?.state==='blocked'?plan:undefined;
}
function stageItems(book){
 return milestoneNames.map(([id,name])=>{
  const item=book.milestones?.[id];
  const state=Object.hasOwn(milestoneText,item?.state)?item.state:book.runId?'unknown':'waiting';
  return {id,name,state,detail:item?.findings?.[0]??item?.detail??''};
 });
}

function planBlocker(plan){
 const [first,...more]=plan?.findings??[];
 const reason=first??plan?.detail;
 if(!reason)return '';
 return `<section class="note warning plan-blocker" aria-label="Production plan blocked">
  <h3>Production plan blocked</h3><p>${escape(reason)}</p>
  ${more.length?`<details><summary>${more.length} more ${more.length===1?'finding':'findings'}</summary>
   <ul>${more.map(finding=>`<li>${escape(finding)}</li>`).join('')}</ul></details>`:''}
 </section>`;
}

function segmentBar(items){
 return `<span class="milestone-track" aria-hidden="true">${items.map(item=>`<span class="${item.state}"></span>`).join('')}</span>`;
}
function doneCount(items){
 return items.filter(item=>item.state==='done'||item.state==='skipped').length;
}
const summaries=new WeakMap();
function buttonLabel(book,items){
 const status=phaseView(book);
 const summary=items.every(item=>item.state==='unknown')?'Checkpoints unrecorded':
  `${doneCount(items)} of ${items.length} stages complete${items.some(item=>item.state==='skipped')?' or not needed':''}`;
 return `${book.title}: ${summary}, ${stages[status]}. Show stage details`;
}
function buttonContent(book,items){
 return `<span class="milestone-label">${badge(phaseView(book))}<span class="milestone-count num">${items.every(item=>item.state==='unknown')?'–':doneCount(items)}/${items.length}</span></span>
 ${segmentBar(items)}`;
}
export function progressButton(book){
 const items=stageItems(book);
 return `<button type="button" class="milestone-trigger" data-action="stage-popover" data-progress="${escape(book.runId??book.id)}"
 aria-label="${escape(buttonLabel(book,items))}" aria-expanded="false" aria-controls="stage-popover">
 ${buttonContent(book,items)}</button>`;
}
export function pipelineDetails(book,detailed=false){
 const items=stageItems(book), done=doneCount(items);
 const stateLabel=phaseView(book)==='sourced'?' · No manuscript run':book.recorded?' · Last recorded':'';
 const blocker=detailed?planBlocker(blockedPlan(book)):'';
 return `${blocker}
 <div class="milestone-heading">
  <div><h3 ${detailed?'':'id="stage-popover-title" tabindex="-1"'}>${detailed?'Pipeline stages':escape(book.title)}</h3>
   <p class="small muted num">${items.every(item=>item.state==='unknown')?'Checkpoints unrecorded':`${done} of ${items.length} stages complete${items.some(item=>item.state==='skipped')?' or not needed':''}`}${stateLabel}</p></div>
  ${detailed?'':`<button type="button" class="button quiet icon stage-close" data-action="close-stage-popover" aria-label="Close stage details">${icon('close')}</button>`}
 </div>
 ${detailed?segmentBar(items):''}
 <ul class="milestone-list ${detailed?'milestone-full':''}">${items.map(item=>`
  <li>
   <span class="milestone-dot ${item.state}" aria-hidden="true">${item.state==='done'?icon('check'):''}</span>
   <div class="milestone-description"><strong>${item.name}</strong>
    ${item.detail&&!(blocker&&item.id==='plan')&&(detailed||['running','blocked','approval'].includes(item.state))?`<p>${escape(item.detail)}</p>`:''}</div>
   <span class="milestone-state ${item.state}">${milestoneText[item.state]}</span>
  </li>`).join('')}</ul>`;
}

let stageTrigger=null;
let stagePinned=false;
let stageTimer;
let restoringStageFocus=false;

function positionStagePopover(){
 const box=document.getElementById('stage-popover');
 if(!stageTrigger?.isConnected||!box.matches(':popover-open'))return;
 if(matchMedia('(max-width:600px)').matches){
  box.style.removeProperty('top');box.style.removeProperty('left');
  return;
 }
 const anchor=stageTrigger.getBoundingClientRect();
 const margin=12;
 const left=Math.max(margin,Math.min(anchor.right-box.offsetWidth,innerWidth-box.offsetWidth-margin));
 const below=anchor.bottom+6, above=anchor.top-box.offsetHeight-6;
 const top=below+box.offsetHeight<=innerHeight-margin?below:above>=margin?above:
  Math.max(margin,innerHeight-box.offsetHeight-margin);
 box.style.left=left+'px';box.style.top=top+'px';
}

export function closeStagePopover(restoreFocus=false){
 clearTimeout(stageTimer);
 if(!stageTrigger)return;
 const previous=stageTrigger;
 stageTrigger=null;stagePinned=false;
 previous.setAttribute('aria-expanded','false');
 const box=document.getElementById('stage-popover');
 if(box.matches(':popover-open'))box.hidePopover();
 if(restoreFocus&&previous.isConnected){
  restoringStageFocus=true;previous.focus({preventScroll:true});restoringStageFocus=false;
 }
}
function showStagePopover(trigger,pinned=false){
 clearTimeout(stageTimer);
 if(stageTrigger===trigger){
  stagePinned||=pinned;
  if(pinned)document.getElementById('stage-popover-title').focus({preventScroll:true});
  return;
 }
 closeStagePopover();
 const book=summaries.get(trigger.closest('[data-progress-root]'))?.get(trigger.dataset.progress);
 if(!book)return;
 const box=document.getElementById('stage-popover');
 stageTrigger=trigger;stagePinned=pinned;
 box.innerHTML=pipelineDetails(book);
 trigger.setAttribute('aria-expanded','true');
 box.showPopover();
 positionStagePopover();
 if(pinned)document.getElementById('stage-popover-title').focus({preventScroll:true});
}
function handleProgressAction(action,control){
 if(action==='stage-popover'){
  if(stageTrigger===control&&stagePinned)closeStagePopover(true);
  else showStagePopover(control,true);
  return true;
 }
 if(action==='close-stage-popover'){closeStagePopover(true);return true;}
 return false;
}
function scheduleStageClose(){
 if(!stagePinned){
  clearTimeout(stageTimer);
  stageTimer=setTimeout(()=>{
   const focused=document.activeElement;
   if(focused!==stageTrigger&&!focused?.closest('#stage-popover'))closeStagePopover();
  },165);
 }
}

document.addEventListener('pointerover',event=>{
 if(event.pointerType!=='mouse'||matchMedia('(max-width:600px)').matches)return;
 if(event.target.closest('#stage-popover')){clearTimeout(stageTimer);return;}
 const trigger=event.target.closest('.milestone-trigger');
 if(trigger&&!stagePinned)showStagePopover(trigger);
});
document.addEventListener('pointerout',event=>{
 if(event.pointerType!=='mouse'||matchMedia('(max-width:600px)').matches)return;
 if(event.target.closest('.milestone-trigger,#stage-popover')&&!event.relatedTarget?.closest?.('#stage-popover,.milestone-trigger'))scheduleStageClose();
});
document.addEventListener('focusin',event=>{
 const trigger=event.target.closest('.milestone-trigger');
 if(trigger?.matches(':focus-visible')&&!restoringStageFocus)showStagePopover(trigger);
 else if(!event.target.closest('#stage-popover')&&!stagePinned)closeStagePopover();
});
document.addEventListener('pointerdown',event=>{
 if(stageTrigger&&!event.target.closest('#stage-popover,.milestone-trigger'))closeStagePopover();
});
document.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&stageTrigger){event.preventDefault();closeStagePopover(true);}
});
window.addEventListener('resize',positionStagePopover);
document.addEventListener('scroll',event=>{
 if(!event.target.closest?.('#stage-popover'))positionStagePopover();
},true);

export function bindProgress(root,books){
 const records=new Map(books.map(book=>[book.runId??book.id,book]));
 summaries.set(root,records);
 for(const trigger of root.querySelectorAll('.milestone-trigger')){
  const book=records.get(trigger.dataset.progress);
  if(!book)continue;
  const items=stageItems(book);
  const label=buttonLabel(book,items);
  const content=buttonContent(book,items);
  if(label!==trigger.getAttribute('aria-label'))trigger.setAttribute('aria-label',label);
  if(trigger.innerHTML.trim()!==content.trim())trigger.innerHTML=content;
  if(stageTrigger!==trigger)continue;
  const popover=document.getElementById('stage-popover');
  const details=document.createElement('template');
  details.innerHTML=pipelineDetails(book);
  const heading=popover.querySelector('.milestone-heading div');
  heading.querySelector('h3').textContent=book.title;
  heading.querySelector('p').textContent=details.content.querySelector('.milestone-heading p').textContent;
  popover.querySelector('.milestone-list').replaceWith(details.content.querySelector('.milestone-list'));
  positionStagePopover();
 }
}

document.addEventListener('click',event=>{
 const control=event.target.closest('[data-action="stage-popover"],[data-action="close-stage-popover"]');
 if(control)handleProgressAction(control.dataset.action,control);
});
