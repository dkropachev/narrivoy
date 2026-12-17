import {chromium,expect} from '@playwright/test';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createStudioApp} from '../generation/studio.js';
import {wav as wave} from '../generation/narration.js';

const app=createStudioApp();
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE});
const errors:string[]=[];
const screenshotDir=process.env.ADMIN_SCREENSHOT_DIR;
try {
 const address=await app.listen({host:'127.0.0.1',port:0});
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/admin/auth/config',route=>route.fulfill({json:{clientId:'example.apps.googleusercontent.com',localStudio:true}}));
 const googleScript=`
  window.google={accounts:{id:{
   initialize(options){window.testGoogleCallback=options.callback;},
   renderButton(container){const button=document.createElement('button');button.textContent='Sign in with Google';
    button.onclick=()=>window.testGoogleCallback({credential:'test-google-token'});container.append(button);}
  }}};`;
 await page.route('https://accounts.google.com/gsi/client',route=>route.fulfill({contentType:'text/javascript',body:googleScript}));
 let isAdmin=false;
 let signIns=0;
 await page.route('**/me',route=>{
  signIns++;
  assert.equal(route.request().headers().authorization,'Bearer test-google-token');
  return route.fulfill({json:{accountId:'a'.repeat(64),isAdmin}});
 });
 let refreshes=0;
 await page.route('**/admin/api/sales',route=>{
  assert.equal(route.request().headers().authorization,'Bearer test-google-token');
  refreshes++;
  return route.fulfill({json:{source:'production',books:[
   {id:'the-morning-train',title:'The Morning Train',published:true,purchases:18,redemptions:31,creditsSpent:31,revoked:2,reversed:1},
   {id:'the-little-red-hen',title:'The Little Red Hen',published:true,purchases:9,redemptions:14,creditsSpent:14,revoked:0,reversed:0},
   {id:'puddle-duck',title:'The Tale of Jemima Puddle-Duck',published:false,purchases:0,redemptions:0,creditsSpent:0,revoked:0,reversed:0},
  ]}});
 });
 await page.goto(`${address}/admin/sales/`);
 assert.ok(page.url().endsWith('/admin/#sales'));
 await page.getByRole('button',{name:'Sign in with Google'}).click();
 await page.getByText('This account needs administrator access.',{exact:false}).waitFor();
 assert.equal(refreshes,0);
 isAdmin=true;
 await page.getByRole('button',{name:'Sign in with Google'}).click();
 await page.getByRole('rowheader',{name:'The Morning Train'}).waitFor();
 assert.equal(await page.locator('#purchases').textContent(),'27');
 await page.getByRole('searchbox',{name:'Find a title'}).fill('Jemima');
 assert.equal(await page.locator('#rows tr').count(),1);
 await page.getByRole('searchbox',{name:'Find a title'}).clear();
 await page.getByRole('button',{name:'Refresh'}).click();
 await page.waitForFunction(()=>document.querySelector('#sales-status')?.textContent==='');
 assert.equal(refreshes,2);
 if(screenshotDir){
  await mkdir(screenshotDir,{recursive:true});
  await page.screenshot({path:join(screenshotDir,'sales-desktop.png'),fullPage:true});
 }
 await page.setViewportSize({width:390,height:844});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'sales-mobile.png'),fullPage:true});
 await page.route('**/admin/api/books',route=>route.fulfill({json:{books:[]}}));
 await page.route('**/admin/api/codex',route=>route.fulfill({json:route.request().method()==='POST'
  ?{status:'pending',code:'TEST-1234'}:{status:'signed-out'}}));
 await page.getByRole('link',{name:'Books',exact:true}).click();
 await page.getByRole('heading',{name:'Books',exact:true}).waitFor();
 await page.getByRole('button',{name:'Sign in to Codex'}).click();
 await page.getByText('TEST-1234').waitFor();
 assert.equal(await page.getByRole('link',{name:'Open Codex sign-in'}).getAttribute('href'),'https://auth.openai.com/codex/device');
 await page.unroute('**/admin/api/codex');
 await page.route('**/admin/api/codex',route=>route.fulfill({json:{status:'signed-in'}}));
 const runId='campana-123',clip='11111111-2222-4333-8444-555555555555',rejectedClip='22222222-2222-4333-8444-555555555555';
 const manuscript='La campana\n\nSonó una campana.';
 let uploaded=false,editorialBlocked=true,onlyRejected=true,approved=false,published=false;
 await page.route('**/admin/api/onboarding',route=>{
  assert.equal(route.request().headers().authorization,'Bearer test-google-token');
  if(route.request().method()==='GET')return route.fulfill({json:{runs:uploaded?[{id:runId,bookId:'campana',name:'campana.txt',stage:'awaiting-approval'}]:[]}});
  assert.deepEqual(route.request().postDataJSON(),{
   name:'campana.txt',bookId:'campana',sourceLanguage:'es',manuscript:Buffer.from(manuscript).toString('base64'),
   narrations:[{language:'es',persona:'darya'}],
   metadata:{title:'La campana',author:'',age:'',readers:'',subject:''},
  });
  uploaded=true;
  return route.fulfill({status:202,json:{id:runId}});
 });
 await page.route(`**/admin/api/onboarding/${runId}`,route=>route.fulfill({json:{
  id:runId,sourceName:'campana.txt',running:false,complete:approved,log:'',
  stage:approved?'review':editorialBlocked||onlyRejected?'blocked':'awaiting-approval',
  stages:approved?[{name:'bundle',status:'complete'}]:editorialBlocked
   ?[{name:'story-001/metadata/approval',status:'blocked',error:'Production plan still needs changes after 8 fix rounds.',
    findings:['Section 1 · Check the scene continuity.']}]
   :[{name:'story-001/narration/es/darya/passage-001',status:'blocked',providerIds:[rejectedClip,clip],
    findings:[rejectedClip+': Audible background music in narration.'],pendingSunoDownloadIds:onlyRejected?[]:[clip]}],
  publication:published?{id:'campana',version:1}:null,
  bundle:approved?{source:'source.txt',sourceManifest:'source-manifest.json',audioReview:'visual and signal-level inspection',incompleteStories:[],stories:[{
   title:'La campana',metadata:'story/production.json',illustrations:[],narrations:[{language:'es',persona:'darya',narration:'story/narration.wav',sound:'story/sound.wav',music:'story/music.wav',timeline:'story/timeline.json'}],
  }]}:null,
 }}));
 await page.route(`**/admin/api/onboarding/${runId}/resume`,route=>{
  assert.deepEqual(route.request().postDataJSON(),editorialBlocked||onlyRejected?{}:{clip});
  if(editorialBlocked)editorialBlocked=false;
  else if(onlyRejected)onlyRejected=false;
  else approved=true;
  return route.fulfill({status:202,json:{id:runId}});
 });
 await page.route(`**/admin/api/onboarding/${runId}/asset?path=source.txt`,route=>route.fulfill({contentType:'text/plain',body:manuscript}));
 await page.route(`**/admin/api/onboarding/${runId}/publish`,route=>{
  assert.deepEqual(route.request().postDataJSON(),{author:'Test author',title:'',version:1});
  published=true;
  return route.fulfill({status:201,json:{id:'campana',version:1}});
 });
 await page.route(`**/admin/api/onboarding/${runId}/bundle`,route=>route.fulfill({contentType:'application/zip',body:'fixture archive'}));
 await page.getByRole('link',{name:'Book list',exact:true}).click();
 assert.ok(page.url().endsWith('/admin/#onboarding'));
 await page.getByRole('button',{name:'New manuscript'}).click();
 await page.locator('#manuscript-title').fill('La campana');
 await page.getByLabel('Source language').selectOption('es');
 await page.locator('#manuscript').setInputFiles({name:'campana.txt',mimeType:'text/plain',buffer:Buffer.from(manuscript)});
 await page.getByRole('button',{name:'Continue to narration'}).click();
 await page.getByLabel('Narration language').selectOption('es');
 await page.getByLabel('Persona ID').fill('darya');
 await page.getByRole('button',{name:'Review submission'}).click();
 await page.getByRole('button',{name:'Submit manuscript'}).click();
 await page.getByText('Checkpoint details',{exact:true}).click();
 await page.getByText('Production plan still needs changes after 8 fix rounds.').waitFor();
 await page.getByText('Section 1 · Check the scene continuity.').waitFor();
 await page.getByText('Checkpoint details',{exact:true}).click();
 await page.getByRole('button',{name:'Resume run',exact:true}).click();
 await page.getByRole('button',{name:'Review Suno takes',exact:true}).click();
 await page.getByText('Review 1 rejected Suno take',{exact:true}).click();
 const rejectedReview=page.locator('#rejected-suno-review');
 await expect(rejectedReview.getByText('Audible background music in narration.')).toBeVisible();
 await expect(rejectedReview.getByRole('link',{name:/Listen to rejected take/u})).toHaveAttribute('href',`https://suno.com/song/${rejectedClip}`);
 await expect(page.getByRole('button',{name:'Approve download and resume'})).toHaveCount(0);
 await page.getByRole('button',{name:'Resume run',exact:true}).click();
 await page.getByRole('button',{name:'Review Suno take',exact:true}).click();
 await page.getByRole('button',{name:'Approve download and resume'}).click();
 await page.getByRole('dialog').getByRole('button',{name:'Approve and resume'}).click();
 await page.locator('#run-state').getByText('Ready for review',{exact:true}).waitFor();
 assert.equal(await page.locator('#resume-run').isVisible(),false);
 await page.getByRole('button',{name:'Progress',exact:true}).click();
 assert.equal(await page.locator('#recheck-bundle').isVisible(),false);
 await page.getByText('Checkpoint details',{exact:true}).click();
 await page.getByRole('button',{name:'Recheck bundle'}).waitFor();
 await page.getByRole('button',{name:'Bundle files',exact:true}).click();
 await page.getByRole('button',{name:'View extracted manuscript'}).click();
 await page.getByText(manuscript).waitFor();
 const download=page.waitForEvent('download');
 await page.getByRole('button',{name:'Download bundle'}).click();
 assert.equal((await download).suggestedFilename(),`${runId}.zip`);
 await page.getByText('Stage reader package',{exact:true}).click();
 await page.locator('#book-author').fill('Test author');
 await page.getByRole('checkbox').check();
 await page.getByRole('button',{name:'Build and stage'}).click();
 await page.getByText('Package campana v1 staged.').waitFor();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false,'Onboarding must fit on mobile');
 if(screenshotDir){
  await page.screenshot({path:join(screenshotDir,'onboarding-mobile.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:900});
  await page.screenshot({path:join(screenshotDir,'onboarding-desktop.png'),fullPage:true});
 }
 assert.equal(signIns,2,'Switching views uses the same administrator session');
 await page.getByRole('button',{name:'Sign out'}).click();
 assert.equal(await page.locator('#rows tr').count(),0);
 await page.getByRole('heading',{name:'Narrivoy back office'}).waitFor();

 await page.unroute('**/admin/auth/config');
 await page.route('**/admin/auth/config',route=>route.fulfill({json:{clientId:'example.apps.googleusercontent.com',hosted:true}}));
 const hostedProfile={accountId:'a'.repeat(64),isAdmin:true};
 const hostedCookie='__Host-narrivoy-admin=test-browser-session';
 let hostedSignIns=0;
 await page.route('**/admin/auth/profile',route=>{
  assert.equal(route.request().headers().authorization,'Bearer test-google-token');
  hostedSignIns++;
  return route.fulfill({json:hostedProfile,headers:{'set-cookie':`${hostedCookie}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`}});
 });
 await page.route('**/admin/auth/session',async route=>{
  if(route.request().method()==='DELETE'){
   assert.equal(route.request().headers()['x-narrivoy-admin'],'1');
   return route.fulfill({status:204,headers:{'set-cookie':'__Host-narrivoy-admin=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'}});
  }
  const headers=await route.request().allHeaders();
  return headers.cookie===hostedCookie?route.fulfill({json:hostedProfile}):route.fulfill({status:401});
 });
 await page.unroute('**/admin/api/onboarding');
 await page.route('**/admin/api/onboarding',route=>route.fulfill({status:503,json:{error:'The workstation is unavailable.'}}));
 await page.route('**/admin/api/onboarding/submissions',async route=>{
  const headers=await route.request().allHeaders();
  assert.equal(headers.authorization,undefined);
  assert.equal(headers.cookie,hostedCookie);
  return route.fulfill({json:{books:[
   {id:'rabbit',title:'Peter Rabbit',author:'Beatrix Potter',age:'4–7',readers:'Boys / men',subject:'Adventure',stage:'blocked',runId:'rabbit-1',editions:[],milestones:{
    extract:{state:'done'},sections:{state:'done'},plan:{state:'blocked',detail:'Production plan still needs changes.',
     findings:['Select the intended occurrence.','Restore the missing dialogue.']},
   }},
   {id:'hen',title:'The Little Red Hen',author:'Florence White Williams',age:'4–7',readers:'Girls / women',subject:'Folk tale',stage:'sourced',
    editions:[{title:'The Little Red Hen',lang:'en',url:'https://www.gutenberg.org/ebooks/18735',rights:'U.S. public domain'}]},
  ]}});
 });
 await page.goto(`${address}/admin/#onboarding`);
 await page.reload();
 await page.getByRole('button',{name:'Sign in with Google'}).click();
 await page.getByText('1–2 of 2 books',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>sessionStorage.getItem('narrivoy-admin-sign-in')),null);
 assert.equal(await page.evaluate(()=>document.cookie),'');
 const restoredPage=await browser.newPage({storageState:await page.context().storageState()});
 try{
  let googleLoads=0;
  await restoredPage.route('https://accounts.google.com/gsi/client',route=>{
   googleLoads++;
   return route.fulfill({contentType:'text/javascript',body:googleScript});
  });
  await restoredPage.route('**/admin/auth/config',route=>route.fulfill({json:{hosted:true}}));
  let allowRestore!:()=>void;
  const continueRestore=new Promise<void>(resolve=>{allowRestore=resolve;});
  const restoreStarted=restoredPage.waitForRequest('**/admin/auth/session');
  await restoredPage.route('**/admin/auth/session',async route=>{
   assert.equal((await route.request().allHeaders()).cookie,hostedCookie);
   await continueRestore;
   return route.fulfill({json:hostedProfile});
  });
  await restoredPage.route('**/admin/api/onboarding/submissions',route=>route.fulfill({json:{books:[]}}));
  await restoredPage.route('**/admin/api/onboarding',route=>route.fulfill({json:{runs:[{id:'rabbit-1',bookId:'rabbit',name:'Peter Rabbit',stage:'blocked'}]}}));
  await restoredPage.route('**/admin/api/onboarding/rabbit-1',route=>route.fulfill({json:{id:'rabbit-1',stage:'blocked',running:false,complete:false,stages:[]}}));
  await restoredPage.route('**/admin/api/codex',route=>route.fulfill({json:{status:'signed-in'}}));
  await restoredPage.goto(`${address}/admin/#runs/rabbit-1`,{waitUntil:'domcontentloaded'});
  await restoreStarted;
  assert.equal(await restoredPage.locator('#sign-in-panel').isVisible(),false);
  assert.equal(await restoredPage.locator('#session-status').textContent(),'Opening back office…');
  allowRestore();
  await restoredPage.getByRole('heading',{name:'Peter Rabbit',exact:true}).waitFor();
  assert.ok(restoredPage.url().endsWith('/admin/#runs/rabbit-1'));
  assert.equal(await restoredPage.locator('#sign-in-panel').isVisible(),false);
  assert.equal(googleLoads,0);
  await restoredPage.reload();
  await restoredPage.getByRole('heading',{name:'Peter Rabbit',exact:true}).waitFor();
  assert.equal(googleLoads,0);
 }finally{await restoredPage.close();}
 assert.equal(hostedSignIns,1);
 const catalogViewport=page.viewportSize()!;
 await page.setViewportSize({width:1440,height:900});
 const progress=page.getByRole('button',{name:/Peter Rabbit: 2 of 10/}).first();
 await progress.hover();
 await page.locator('#stage-popover').getByText('Select the intended occurrence.').waitFor();
 await page.keyboard.press('Escape');
 assert.equal(await progress.getAttribute('aria-expanded'),'false');
 if(screenshotDir){
  await page.screenshot({path:join(screenshotDir,'catalog-desktop.png'),fullPage:true});
  await page.mouse.move(0,0);
  await progress.hover();
  await page.locator('#stage-popover:popover-open').waitFor();
  await page.screenshot({path:join(screenshotDir,'progress-desktop.png'),fullPage:true});
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:join(screenshotDir,'catalog-mobile.png'),fullPage:true});
  await progress.click();
  await page.locator('#stage-popover:popover-open').waitFor();
  await page.screenshot({path:join(screenshotDir,'progress-mobile.png'),fullPage:true});
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1440,height:900});
 }
 await progress.dblclick();
 assert.ok(page.url().endsWith('/admin/#onboarding'));
 await page.keyboard.press('Escape');
 await page.getByRole('link',{name:'The Little Red Hen',exact:true}).press('Enter');
 await page.waitForURL('**/admin/#book-status/hen');
 await page.getByRole('button',{name:'Prepare manuscript'}).waitFor();
 await page.getByRole('link',{name:'Back to book list',exact:true}).click();
 await page.getByRole('link',{name:'Peter Rabbit',exact:true}).click();
 await page.waitForURL('**/admin/#book-status/rabbit');
 await page.getByRole('heading',{name:'Peter Rabbit',exact:true}).waitFor();
 const blocker=page.getByRole('region',{name:'Production plan blocked'});
 await blocker.getByText('Select the intended occurrence.').waitFor();
 const more=blocker.getByText('1 more finding');
 const nextFinding=blocker.getByText('Restore the missing dialogue.');
 assert.equal(await nextFinding.isVisible(),false);
 await more.press('Enter');
 await nextFinding.waitFor();
 for(const width of [2200,1440,390]){
  await page.setViewportSize({width,height:900});
  const panel=page.locator('.record-panel');
  const gap=await panel.evaluate(element=>{
   const main=element.closest('main')!;
   return document.documentElement.clientWidth-element.getBoundingClientRect().right-parseFloat(getComputedStyle(main).paddingRight);
  });
  assert.ok(Math.abs(gap)<1,`Book status fills the workspace at ${width}px`);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
  if(screenshotDir)await page.screenshot({path:join(screenshotDir,`book-status-${width}.png`),fullPage:true});
 }
 await page.setViewportSize({width:1440,height:900});
 assert.equal(await page.getByRole('table',{name:'Submitted books'}).count(),0);
 await page.getByRole('link',{name:'View runs'}).click();
 await page.waitForURL('**/admin/#runs/book/rabbit');
 await page.getByRole('heading',{name:'Runs for Peter Rabbit',exact:true}).waitFor();
 await page.getByRole('table',{name:'Recent runs'}).waitFor();
 assert.equal(await page.getByRole('region',{name:'Run progress and review'}).count(),0);
 await page.getByRole('link',{name:'rabbit-1',exact:true}).click();
 await page.waitForURL('**/admin/#runs/rabbit-1');
 await page.getByRole('heading',{name:'Peter Rabbit',exact:true}).waitFor();
 assert.equal(await page.getByRole('table',{name:'Recent runs'}).count(),0);
 await page.getByRole('link',{name:'Book list',exact:true}).click();
 await page.locator('.catalog-row[data-row="rabbit"] .age').dblclick();
 await page.waitForURL('**/admin/#runs/rabbit-1');
 await page.getByRole('heading',{name:'Peter Rabbit',exact:true}).waitFor();
 await page.getByRole('link',{name:'Book list',exact:true}).click();
 await page.getByRole('link',{name:'Peter Rabbit',exact:true}).dblclick();
 await page.waitForURL('**/admin/#runs/rabbit-1');
 await page.getByRole('heading',{name:'Peter Rabbit',exact:true}).waitFor();
 await page.setViewportSize(catalogViewport);
 await page.getByRole('link',{name:'Coverage',exact:true}).click();
 await page.getByText('2 titles · 1 Boys / men · 1 Girls / women').waitFor();
 await page.getByLabel('Coverage pipeline stage').selectOption('sourced');
 await page.getByText('1 title · 0 Boys / men · 1 Girls / women').waitFor();
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'coverage.png'),fullPage:true});
 await page.getByRole('link',{name:/Show 1 sourced title/}).click();
 await page.getByRole('link',{name:'The Little Red Hen',exact:true}).click();
 await page.getByRole('button',{name:'Prepare manuscript'}).click();
 assert.equal(await page.getByLabel('Book ID').inputValue(),'hen');
 assert.equal(await page.getByLabel('Source language').inputValue(),'en');
 assert.equal(await page.locator('#manuscript-readers').inputValue(),'Girls / women');
 await page.getByRole('link',{name:'Runs',exact:true}).click();
 await page.locator('#runs-status').filter({hasText:'Processing worker unavailable.'}).waitFor();
 await page.getByRole('link',{name:'Peter Rabbit',exact:true}).click();
 await page.getByRole('heading',{name:'Peter Rabbit',exact:true}).waitFor();
 assert.equal(await page.getByRole('button',{name:/Peter Rabbit: 2 of 10/}).count(),1);
 if(screenshotDir){
  await page.setViewportSize({width:1440,height:900});
  await page.screenshot({path:join(screenshotDir,'runs-desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:join(screenshotDir,'runs-mobile.png'),fullPage:true});
 }
 let voiceComplete=false,workerOnline=true,runLoading=true,detailOnline=true,reviewComplete=false;
 let animationState='waiting';
 let editorialApproved=false;
 const milestones=()=>({
  extract:{state:'done'},sections:{state:'done'},plan:{state:'done'},translation:{state:'done'},
  art:{state:'done'},voice:{state:voiceComplete?'done':'running'},effects:{state:'done'},music:{state:'running'},
  mix:{state:'waiting'},bundle:{state:'waiting'},
  ...(reviewComplete?{editorialReview:{state:editorialApproved?'done':'waiting'},animation:{state:animationState},humanReview:{state:'waiting',languages:[
   {language:'en',state:'waiting',narrations:[{persona:'cedar',state:'waiting'}]},
   {language:'es',state:'waiting',narrations:[{persona:'darya',state:'waiting'}]},
  ]}}:{}),
 });
 await page.unroute('**/admin/api/onboarding');
 await page.route('**/admin/api/onboarding',route=>workerOnline?route.fulfill({json:{runs:[
  {id:'rabbit-1',bookId:'rabbit',name:'Peter Rabbit',stage:runLoading?'running':'review',milestones:milestones()},
 ]}}):route.fulfill({status:503,json:{error:'The workstation is unavailable.'}}));
 await page.route('**/admin/api/onboarding/rabbit-1',route=>detailOnline?route.fulfill({json:{
  id:'rabbit-1',stage:reviewComplete?'review':'running',running:!reviewComplete,complete:reviewComplete,
  stages:reviewComplete?[{name:'bundle',status:'complete'}]:[],milestones:milestones(),
  bundle:reviewComplete?{source:'source.txt',sourceManifest:'source-manifest.json',incompleteStories:[],stories:[{
   title:'Peter Rabbit',metadata:'production.json',illustrations:[],narrations:[],
  }]}:null,
 }}):route.fulfill({status:503,json:{error:'The workstation is unavailable.'}}));
 await page.route('**/admin/api/onboarding/rabbit-1/animation',route=>{
  assert.equal(route.request().method(),'POST');
  animationState='running';
  return route.fulfill({status:202,json:{id:'rabbit-1'}});
 });
 await page.getByRole('button',{name:'Refresh',exact:true}).click();
 await page.locator('#run-state').getByText(/Processing/).waitFor();
 await page.setViewportSize({width:1440,height:900});
 await page.locator('#run-progress .milestone-trigger').focus();
 await page.keyboard.press('Enter');
 const panel=page.locator('#stage-popover:popover-open');
 await panel.waitFor();
 const voice=panel.locator('li').filter({hasText:'Narration'});
 const music=panel.locator('li').filter({hasText:'Background music'});
 assert.match(await voice.textContent()??'',/In progress/);
 assert.match(await music.textContent()??'',/In progress/);
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'progress-concurrent.png'),fullPage:true});
 voiceComplete=true;
 await voice.getByText('Done',{exact:true}).waitFor();
 assert.match(await music.textContent()??'',/In progress/);
 assert.equal(await page.evaluate(()=>document.activeElement?.id),'stage-popover-title');
 await page.keyboard.press('Escape');
 assert.equal(await page.locator('#run-progress .milestone-trigger').getAttribute('aria-expanded'),'false');

 const animation=()=>page.locator('#run-progress .live-stage').evaluate(node=>getComputedStyle(node,'::after').animationName);
 assert.equal(await animation(),'checkpoint-pulse');
 await page.emulateMedia({reducedMotion:'reduce'});
 assert.equal(await animation(),'none');
 await page.emulateMedia({reducedMotion:'no-preference'});
 detailOnline=false;
 await page.locator('#run-state').getByText('Was processing',{exact:true}).waitFor({timeout:12000});
 assert.equal(await page.locator('#run-detail .live-stage, #run-detail .live-segment').count(),0);

 await page.getByRole('link',{name:'Runs',exact:true}).click();
 await page.locator('#runs-connection').getByText('Live updates',{exact:true}).waitFor();
 await page.getByRole('button',{name:/^Processing 1$/}).click();
 await page.getByRole('table',{name:'Recent runs'}).getByText('Peter Rabbit').waitFor();
 const runSearch=page.getByRole('searchbox',{name:'Search book title or run ID'});
 await runSearch.fill('rabbit');
 await runSearch.focus();
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'runs-live.png')});
 runLoading=false;
 await page.getByText('No runs match that search.').waitFor({timeout:12000});
 assert.equal(await runSearch.inputValue(),'rabbit');
 assert.equal(await page.evaluate(()=>document.activeElement?.id),'run-search');

 runLoading=true;
 await page.getByRole('link',{name:'Book list',exact:true}).click();
 await page.locator('#catalog-connection').getByText('Live updates',{exact:true}).waitFor();
 await page.getByRole('button',{name:/^Processing 1$/}).click();
 await page.getByRole('link',{name:'Open run for Peter Rabbit'}).waitFor();
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'catalog-live.png')});
 workerOnline=false;
 await page.locator('#catalog-connection').getByText(/Worker offline/).waitFor({timeout:12000});
 await page.getByText('No books are processing',{exact:true}).waitFor();
 await page.getByRole('button',{name:/^All titles/}).click();
 await page.locator('#onboarding-view').getByText('Was processing',{exact:true}).waitFor();
 assert.equal(await page.locator('#onboarding-view .live-stage, #onboarding-view .live-segment').count(),0);
 workerOnline=true;
 await page.locator('#catalog-connection').getByText('Live updates',{exact:true}).waitFor({timeout:12000});
 await page.locator('#onboarding-view .live-stage').getByText('Processing',{exact:true}).waitFor();

 runLoading=false;detailOnline=true;reviewComplete=true;
 let savedNote=false;
 let startedEditorial=false;
 const takes=[{language:'en',persona:'cedar'},{language:'es',persona:'darya'}];
 await page.route(/\/admin\/api\/onboarding\/rabbit-1\/review(?:\?.*)?$/u,route=>{
  const url=new URL(route.request().url());
  const body=route.request().method()==='POST'?route.request().postDataJSON():null;
  const take=takes.find(item=>item.language===(body?.take.language??url.searchParams.get('language')))??takes[0];
  const clip={id:'passage-2',lang:take.language,voice:take.persona,label:'Section 1 · Passage 2',
   text:take.language==='en'?'Peter went into the garden.':'Pedro entró en el jardín.',narration:'narration',durationMs:1000,
   mix:'mix',sound:'sound',image:'opening.png',cues:[{id:'door-knock',startMs:200,endMs:290,gainDb:-9,speechRelative:true}],
   visuals:[{startMs:take.language==='en'?300:500,image:'door-still.png',background:'door-plate.png',stillAfter:'door-open.png',
    layers:[{image:'door.png',width:.2,height:.5,startMs:600,endMs:900,
     from:{x:.3,y:.2,scale:1,turn:0,opacity:1},to:{x:.3,y:.2,scale:1,turn:85,opacity:1}}]}]};
  const opening={...clip,id:'passage-1',label:'Section 1 · Passage 1',
   text:'Opening passage.',cues:[],visuals:[]};
  if(!editorialApproved){
   if(body?.change.action==='start-review')startedEditorial=true;
   if(body?.change.action==='accept'){editorialApproved=true;animationState='queued';}
   return route.fulfill({json:{book:{id:'rabbit',title:'Peter Rabbit',prepared:true,status:'Ready for review'},
    take,takes,binding:'b'.repeat(64),phase:'editorial',pictures:[{path:'opening.png',label:'Opening illustration'}],
    review:{narration:startedEditorial?{lang:'en',voice:'cedar'}:undefined,issues:[],
     versions:[{number:1,created:'2026-12-01T00:00:00Z',complete:true,clips:[
      {id:clip.id,lang:clip.lang,voice:clip.voice,text:clip.text,label:clip.label,image:clip.image,pictures:['opening.png']},
     ]}]}}});
  }
  if(animationState!=='done')return route.fulfill({json:{book:{id:'rabbit',title:'Peter Rabbit',prepared:true,status:'Accepted'},
   take,takes,binding:'b'.repeat(64),phase:'animation',animationState,pictures:[],
   review:{issues:[],versions:[{number:1,created:'2026-12-01T00:00:00Z',complete:true,clips:[{
    id:clip.id,lang:clip.lang,voice:clip.voice,text:clip.text,label:clip.label,
   }]}]}}});
  if(body){
   assert.equal(body.binding,'a'.repeat(64));
   assert.equal(body.change.action,'issue');
   assert.equal(body.change.kind,'Text');
   assert.equal(body.change.note,'Check this sentence.');
   assert.equal(body.change.atMs,1000);
   savedNote=true;
  }
  return route.fulfill({json:{book:{id:'rabbit',title:'Peter Rabbit',prepared:true,status:'Ready for review'},
   take,takes,binding:'a'.repeat(64),phase:'final',review:{narration:savedNote&&take.language==='en'?{lang:'en',voice:'cedar'}:undefined,
    issues:savedNote&&take.language==='en'?[{id:'issue',version:1,clipId:clip.id,lang:'en',section:clip.label,kind:'Text',
     note:'Check this sentence.',atMs:0,status:'open'}]:[],
    versions:[{number:1,created:'2026-12-01T00:00:00Z',complete:true,clips:[opening,clip]}]}}});
 });
 const wav=Buffer.alloc(44+24000*2);
 wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
 wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
 wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
 wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
 await page.route('**/admin/api/onboarding/rabbit-1/review-audio?**',route=>route.fulfill({contentType:'audio/wav',body:wav}));
 await page.route('**/admin/api/onboarding/rabbit-1/asset?**',route=>route.fulfill({contentType:'image/svg+xml',
  body:'<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"><rect width="90" height="60" fill="teal"/></svg>'}));
 await page.getByRole('button',{name:/^All titles/}).click();
 await page.getByRole('link',{name:'Peter Rabbit',exact:true}).press('Enter');
 const bookStatus=page.locator('#book-status-view');
 await bookStatus.getByRole('link',{name:'Open Review Studio'}).click();
 await page.waitForURL('**/admin/#runs/rabbit-1/review');
 const studio=page.frameLocator('#run-review-frame');
 await studio.getByRole('heading',{name:'Review Studio',exact:true}).waitFor();
 await studio.getByText('Peter went into the garden.',{exact:true}).waitFor();
 const player=studio.locator('audio#audio');
 const scene=studio.locator('#scene-image');
 const image=studio.locator('#image-wrap');
 await expect(player).toBeHidden();
 await expect(studio.getByRole('combobox',{name:'Illustration',exact:true})).toHaveValue('opening.png');
 await expect(studio.getByLabel('Narration',{exact:true})).toBeHidden();
 await studio.getByRole('button',{name:'Start review'}).click();
 await studio.getByRole('button',{name:'Approve text and illustrations'}).click();
 await expect(studio.getByText('Final approval opens when animation is complete.')).toBeVisible();
 await expect(player).toBeHidden();
 await page.getByRole('button',{name:'Progress',exact:true}).click();
 const stageList=page.locator('#run-milestones');
 const animationStage=stageList.locator('[data-stage="animation"]');
 await expect(animationStage.getByText('Queued',{exact:true})).toBeVisible();
 animationState='blocked';
 await animationStage.getByRole('button',{name:'Resume animation'}).click();
 await expect(animationStage.getByText('In progress')).toBeVisible();
 animationState='done';
 await expect(animationStage.getByText('Done',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Review Studio',exact:true}).click();
 await expect(studio.locator('#book-context')).toContainText('Final approval');
 await image.scrollIntoViewIfNeeded();
 await expect(studio.locator('#section')).toHaveValue('passage-2');
 await expect(studio.getByRole('button',{name:'Play animation'})).toHaveCount(0);
 await expect(studio.getByRole('checkbox',{name:'Animate illustrations'})).toHaveCount(0);
 await expect.poll(()=>scene.locator('img').nth(1).evaluate(sprite=>sprite.style.transform)).toBe('scale(1) rotateY(85deg)');
 assert.equal(await player.evaluate((audio:HTMLAudioElement)=>audio.paused&&audio.currentTime===0),true);
 for(const width of [1440,2200,390]){
  await page.setViewportSize({width,height:900});
  const frame=page.locator('#run-review-frame');
  assert.equal(await frame.evaluate(element=>element.getBoundingClientRect().width===element.closest('.panel')!.clientWidth),true,
   `Review Studio should fill the run panel at ${width}px`);
  assert.equal(await studio.locator('.workspace').evaluate(workspace=>workspace.clientWidth===document.documentElement.clientWidth),true,
   `Review workspace should fill the frame at ${width}px`);
  assert.equal(await studio.locator('.review-grid').evaluate(grid=>grid.scrollWidth===grid.clientWidth),true,
   `Review controls should fit at ${width}px`);
  const illustration=await image.boundingBox();
  const playback=await player.boundingBox();
  assert.ok(illustration&&playback&&illustration.y+illustration.height<=playback.y,
   `The illustration should sit above the playback controls at ${width}px`);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth===document.documentElement.clientWidth),true,
   `The admin page should fit at ${width}px`);
 }
 await page.setViewportSize({width:1440,height:900});
 assert.equal(await page.locator('#resume-run').isVisible(),false);
 const seek=async(at:number)=>{
  await expect.poll(()=>player.evaluate((audio:HTMLAudioElement)=>audio.readyState)).toBeGreaterThan(0);
  await player.evaluate((audio:HTMLAudioElement,value)=>{audio.currentTime=value;},at);
 };
 await expect(studio.getByRole('button',{name:'Music',exact:true})).toBeDisabled();
 await studio.getByText('Audio cues · 1',{exact:true}).click();
 await studio.getByText('door knock',{exact:true}).waitFor();
 await seek(.75);
 await expect(scene.locator('img')).toHaveCount(2);
 const spriteTransform=()=>scene.locator('img').nth(1).evaluate(sprite=>sprite.style.transform);
 const halfway='scale(1) rotateY(42.5deg)';
 await expect.poll(spriteTransform).toBe(halfway);
 await studio.getByRole('button',{name:'Sound effects',exact:true}).click();
 await expect.poll(()=>player.evaluate((audio:HTMLAudioElement)=>audio.currentTime)).toBe(.75);
 await expect(scene.locator('img')).toHaveCount(2);
 await expect.poll(spriteTransform).toBe(halfway);
 await seek(.15);
 await expect(scene.locator('img')).toHaveCount(1);
 await seek(.4);
 await expect(scene.locator('img')).toHaveCount(2);
 await page.emulateMedia({reducedMotion:'reduce'});
 await expect(scene.locator('img')).toHaveCount(1);
 await page.emulateMedia({reducedMotion:'no-preference'});
 await expect(scene.locator('img')).toHaveCount(2);
 await player.evaluate(audio=>Object.defineProperty(audio,'currentTime',{value:1.045,configurable:true}));
 await studio.getByLabel('Note about').selectOption('Text');
 await studio.getByLabel('What should change?').fill('Check this sentence.');
 await studio.getByRole('button',{name:'Add issue'}).click();
 await studio.getByText('Check this sentence.',{exact:true}).waitFor();
 await studio.getByLabel('Review language').selectOption('es');
 await studio.getByText('Pedro entró en el jardín.',{exact:true}).waitFor();
 await player.evaluate(audio=>{delete (audio as Partial<HTMLAudioElement>).currentTime;});
 await seek(.4);
 await expect(scene.locator('img')).toHaveCount(1);
 await seek(.55);
 await expect(scene.locator('img')).toHaveCount(2);
 assert.equal(await studio.getByText('Check this sentence.',{exact:true}).count(),0);
 await studio.getByLabel('Review language').selectOption('en');
 await studio.getByText('Check this sentence.',{exact:true}).waitFor();
 await seek(.6);
 await player.evaluate((audio:HTMLAudioElement)=>audio.play());
 await expect(scene.locator('img')).toHaveCount(2);
 await expect.poll(spriteTransform).toBe('scale(1) rotateY(85deg)');
 await studio.locator('#section').selectOption('passage-1');
 await expect(studio.getByText('Opening passage.',{exact:true})).toBeVisible();
 await expect(scene.locator('img')).toHaveCount(1);
 await page.getByRole('button',{name:'Progress',exact:true}).click();
 await expect(page.getByRole('button',{name:'Review Studio',exact:true})).toBeVisible();
 await expect(animationStage.getByText('Done',{exact:true})).toBeVisible();
 await stageList.getByText('Final approval',{exact:true}).waitFor();
 await stageList.locator('.review-substages').getByText('English',{exact:true}).waitFor();
 await stageList.locator('.review-substages').getByText('Spanish',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Bundle files',exact:true}).click();
 await page.getByRole('button',{name:'Download bundle'}).waitFor();
 assert.equal(await page.getByText('Stage reader package',{exact:true}).isVisible(),false);
 await page.reload();
 await studio.getByText('Check this sentence.',{exact:true}).waitFor();

 const readerPassages=[
  {id:'opening',sceneId:'garden',title:'The garden',words:[{id:'w1',text:'Peter.',start:0,end:650}]},
  {id:'next',sceneId:'door',title:'The door',words:[{id:'w2',text:'Knock!',start:700,end:2600}]},
 ];
 await page.route('**/admin/api/onboarding/rabbit-1/reader-preview',route=>{
  assert.equal(route.request().method(),'POST');
  assert.equal(route.request().headers()['x-narrivoy-admin'],'1');
  assert.deepEqual(route.request().postDataJSON(),{title:'Peter Rabbit',author:'Beatrix Potter'});
  return route.fulfill({json:{key:'test',illustrations:[
   {image:'art/door.png',group:'art/door.png',label:'Door'},
   {image:'art/door-closeup.png',group:'art/door.png',label:'Door close-up'},
  ],book:{author:'Beatrix Potter',sourceLanguage:'en',scenes:[
   {id:'garden',background:'art/garden.png'},{id:'door',background:'art/door.png'},
  ],editions:{en:{title:'Peter Rabbit',audio:'audio/en-default.wav',narrator:'cedar',duration:3000,passages:readerPassages,
   narrations:[{id:'voice-1',title:'robin',audio:'audio/en-voice-1.wav',duration:3000,words:[
    {id:'w1',start:100,end:800},{id:'w2',start:900,end:2800},
   ]}]},es:{title:'Pedro Conejo',audio:'audio/es-default.wav',narrator:'darya',duration:3000,
   passages:[{...readerPassages[0],words:[{id:'w1',text:'Pedro.',start:0,end:2500}]}]},
  }}}});
 });
 const readerAudio:string[]=[];
 const recording=wave(Buffer.alloc(3*24000*2),24000,1);
 await page.route('**/admin/api/onboarding/rabbit-1/reader-preview-asset?**',route=>{
  const asset=new URL(route.request().url()).searchParams.get('path')!;
  if(asset.endsWith('.wav')){
   readerAudio.push(asset);
   return route.fulfill({contentType:'audio/wav',body:recording});
  }
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=','base64');
  return route.fulfill({contentType:'image/png',body:image});
 });
 const readerRemarks:Array<{id:string;atMs:number;note:string;passageId:string}>=[];
 await page.route('**/admin/api/onboarding/rabbit-1/reader-preview-remarks**',route=>{
  if(route.request().method()==='POST'){
   const {key,language,narrator,remark}=route.request().postDataJSON();
   assert.deepEqual({key,language,narrator},{key:'test',language:'en',narrator:'voice-1'});
   assert.equal(remark.atMs,1200);
   readerRemarks.push({...remark,passageId:'next'});
  }
  return route.fulfill({json:{remarks:readerRemarks}});
 });
 let pictureApproved=false;
 await page.route('**/admin/api/onboarding/rabbit-1/reader-preview-illustration**',route=>{
  const post=route.request().method()==='POST';
  const image=post?route.request().postDataJSON().image:new URL(route.request().url()).searchParams.get('image');
  if(post){
   assert.equal(image,'art/door-closeup.png');
   pictureApproved=true;
  }
  return route.fulfill({json:{state:pictureApproved&&image==='art/door-closeup.png'?'queued':'waiting',moving:true}});
 });
 await page.goto(`${address}/admin/#book-status/rabbit`);
 const openPreview=page.getByRole('link',{name:'Open reader preview'});
 await expect(openPreview).toHaveClass(/primary/);
 await openPreview.click();
 await expect(page.getByRole('heading',{name:'Peter Rabbit'})).toBeVisible();
 await expect(page.getByRole('button',{name:'Start animation'})).toHaveCount(0);
 await expect(page.getByRole('link',{name:'Review Studio'})).toBeVisible();
 await page.getByRole('button',{name:'Play',exact:true}).click();
 await expect(page.locator('#caption')).toHaveText(/2 \/ 2.*The door/);
 await expect(page.locator('.spoken')).toHaveText('Knock!');
 await page.getByRole('button',{name:'Pause',exact:true}).click();
 await page.getByLabel('Narrator',{exact:true}).selectOption('voice-1');
 await expect.poll(()=>readerAudio.at(-1)).toEqual('audio/en-voice-1.wav');
 await expect(page.getByRole('button',{name:'Play',exact:true})).toBeEnabled();
 const playbackSlider=page.getByRole('slider',{name:'Playback position'});
 await playbackSlider.evaluate(input=>{
  (input as HTMLInputElement).value='1200';
  input.dispatchEvent(new Event('input',{bubbles:true}));
 });
 await page.getByLabel('Illustration',{exact:true}).selectOption('art/door-closeup.png');
 await expect(page.getByRole('img',{name:'Door close-up'})).toBeVisible();
 await page.getByRole('button',{name:'Approve illustration'}).click();
 await expect(page.getByText('Animation queued',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Remarks',exact:true}).click();
 const remarks=page.getByRole('dialog',{name:'Narration remarks'});
 await expect(remarks.getByText('0:01.200 · The door')).toBeVisible();
 await remarks.getByRole('textbox').fill('Check the emphasis on “Knock!”');
 await remarks.getByRole('button',{name:'Save remark'}).click();
 await expect(remarks.getByText('Remark saved.')).toBeVisible();
 await remarks.getByRole('button',{name:'Close',exact:true}).click();
 await playbackSlider.press('Home');
 await page.getByRole('button',{name:'Remarks',exact:true}).click();
 await expect(remarks.getByText('Check the emphasis on “Knock!”')).toBeVisible();
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'reader-remarks.png')});
 await remarks.getByRole('button',{name:'0:01.200 · The door'}).click();
 await expect(remarks).toBeHidden();
 await expect(playbackSlider).toHaveValue('1200');
 await page.getByRole('slider',{name:'Playback position'}).press('Home');
 await expect(page.locator('#caption')).toHaveText(/1 \/ 2.*The garden/);
 await page.getByLabel('Language',{exact:true}).selectOption('es');
 await expect(page.getByRole('heading',{name:'Pedro Conejo'})).toBeVisible();
 await expect.poll(()=>readerAudio.at(-1)).toEqual('audio/es-default.wav');
 await expect(page.locator('#passages')).toHaveText('Pedro.');
 assert.deepEqual(readerAudio,['audio/en-default.wav','audio/en-voice-1.wav','audio/es-default.wav']);
 await page.setViewportSize({width:390,height:844});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 await page.getByRole('link',{name:'Back to book status'}).click();
 await expect(openPreview).toBeVisible();

 await page.getByRole('button',{name:'Sign out'}).click();
 await page.getByText('Signed out.',{exact:true}).waitFor();
 assert.equal((await page.context().cookies()).length,0);
 await page.reload();
 await page.getByRole('button',{name:'Sign in with Google'}).waitFor();
 assert.equal(hostedSignIns,1);
 assert.deepEqual(errors,[]);
 console.log('Sales, studio sign-in and browser onboarding checks passed with simulated providers.');
} finally {
 await browser.close();
 await app.close();
}
