import {adminSession} from './auth.js';
import {codexPanel} from './codex-panel.js';
import {setupLibrary} from './library.js';
import {setupOnboarding} from './onboarding.js';
import {setupSales} from './sales.js';
import {icon} from './ui.js';
import {closeStagePopover} from './progress.js';

const $=id=>document.getElementById(id);
const pages={onboarding:'Book list','book-status':'Book status',runs:'Runs','run-page':'Run details',coverage:'Coverage',submit:'New manuscript',books:'Books',sales:'Sales'};
let activeView;
let signedIn=false;
let hosted=false;

const session=adminSession({
 signIn:$('sign-in'),signOut:$('sign-out'),status:$('notice'),loading:$('session-status'),
 onSignIn:configuration=>{
  hosted=configuration.hosted;
  signedIn=true;
  $('sign-in-panel').hidden=true;
  $('backoffice-nav').hidden=false;
  showView();
 },
 onSignOut:()=>{
  signedIn=false;
  activeView=undefined;
  closeStagePopover();
  $('scope-label').textContent='Narrivoy';
  $('breadcrumb').textContent='Sign in';
  $('sign-in-panel').hidden=false;
  $('backoffice-nav').hidden=true;
  $('codex-tools').hidden=true;
  codex.reset();
  for(const name of Object.keys(pages))$(`${name}-view`).hidden=true;
  onboarding.reset();
  library.reset();
  sales.reset();
 },
});

const onboarding=setupOnboarding(session);
const library=setupLibrary(session);
const sales=setupSales(session);
async function codexAction(operation){
 try{await operation();}
 catch(error){
  if(error.name!=='AbortError'&&signedIn){
   onboarding.setCodexStatus('unavailable');
   $('codex-sign-in').hidden=false;
   $('codex-connect').hidden=true;
   $('codex-device').hidden=true;
   $('codex-status').textContent=error.message;
  }
 }
}
const codex=codexPanel(
 async(_path,body)=>(await session.request('/admin/api/codex',body===undefined?{}:{method:'POST'})).json(),
 session.isSignedIn,codexAction,onboarding.setCodexStatus,
);

const nav=(name,symbol)=>`<a class="item" href="#${name}">${icon(symbol)}${pages[name]}</a>`;
$('backoffice-nav').innerHTML=`<span class="nav-label">Book onboarding</span>${nav('onboarding','catalog')}${nav('book-status','info')}${nav('runs','runs')}${nav('coverage','chart')}
 <span class="nav-label nav-separator">Publishing</span>${nav('books','catalog')}${nav('sales','chart')}`;
function showView(){
 if(!signedIn)return;
 const [requested,id,book]=location.hash.slice(1).split('/');
 const runDetail=requested==='runs'&&id&&!(id==='book'&&book);
 const view=runDetail?'run-page':Object.hasOwn(pages,requested)?requested:'onboarding';
 const changed=view!==activeView;
 if(!changed&&!['book-status','runs','run-page'].includes(view))return;
 closeStagePopover();
 activeView=view;
 for(const name of Object.keys(pages))$(`${name}-view`).hidden=name!==view;
 for(const link of $('backoffice-nav').querySelectorAll('a')){
  const section=view==='submit'?'onboarding':view==='run-page'?'runs':view;
  if(link.hash===`#${section}`)link.setAttribute('aria-current','page');
  else link.removeAttribute('aria-current');
 }
 const publishing=view==='books'||view==='sales';
 $('scope-label').textContent=publishing?'Publishing':'Book onboarding';
 $('breadcrumb').textContent=pages[view];
 $('codex-tools').hidden=!['run-page','submit','books'].includes(view);
 if(view!=='books')$('audio').pause();
 if(view!=='run-page')onboarding.pauseRun();
 if(view==='books')void library.load();
 else if(view==='sales')void sales.load();
 else void onboarding.load(view,hosted);
 if(changed&&!$('codex-tools').hidden)void codexAction(codex.refresh);
 if(changed)window.scrollTo(0,0);
}
window.addEventListener('hashchange',showView);
document.querySelector('.skip').addEventListener('click',event=>{
 event.preventDefault();
 $('workspace').focus();
});
