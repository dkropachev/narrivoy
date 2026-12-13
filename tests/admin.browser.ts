import {chromium} from '@playwright/test';
import assert from 'node:assert/strict';
import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createStudioApp} from '../generation/studio.js';

const app=createStudioApp();
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE});
const errors:string[]=[];
const screenshotDir=process.env.ADMIN_SCREENSHOT_DIR;
try {
 const address=await app.listen({host:'127.0.0.1',port:0});
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 page.on('pageerror',error=>errors.push(error.message));
 for(const [path,file,contentType] of [
  ['/admin/sales/','index.html','text/html'],
  ['/admin/sales/style.css','style.css','text/css'],
  ['/admin/sales/app.js','app.js','text/javascript'],
  ['/admin/auth.js','auth.js','text/javascript'],
 ]){
  await page.route(`**${path}`,async route=>route.fulfill({contentType,body:await readFile(new URL(`../server/admin/${file}`,import.meta.url))}));
 }
 await page.route('**/admin/auth/config',route=>route.fulfill({json:{clientId:'example.apps.googleusercontent.com',localStudio:true}}));
 await page.route('https://accounts.google.com/gsi/client',route=>route.fulfill({contentType:'text/javascript',body:`
  window.google={accounts:{id:{
   initialize(options){window.testGoogleCallback=options.callback;},
   renderButton(container){const button=document.createElement('button');button.textContent='Sign in with Google';
    button.onclick=()=>window.testGoogleCallback({credential:'test-google-token'});container.append(button);}
  }}};`}));
 let isAdmin=false;
 await page.route('**/me',route=>{
  assert.equal(route.request().headers().authorization,'Bearer test-google-token');
  return route.fulfill({json:{accountId:'a'.repeat(64),isAdmin}});
 });
 let refreshes=0;
 await page.route('**/admin/sales/api',route=>{
  assert.equal(route.request().headers().authorization,'Bearer test-google-token');
  refreshes++;
  return route.fulfill({json:{books:[
   {id:'la-luz-del-faro',title:'The Light of the Lighthouse',published:true,purchases:18,redemptions:31,creditsSpent:31,revoked:2,reversed:1},
   {id:'the-little-red-hen',title:'The Little Red Hen',published:true,purchases:9,redemptions:14,creditsSpent:14,revoked:0,reversed:0},
   {id:'puddle-duck',title:'The Tale of Jemima Puddle-Duck',published:false,purchases:0,redemptions:0,creditsSpent:0,revoked:0,reversed:0},
  ]}});
 });
 await page.goto(`${address}/admin/sales/`);
 await page.getByRole('button',{name:'Sign in with Google'}).click();
 await page.getByText('This account needs administrator access.',{exact:false}).waitFor();
 assert.equal(refreshes,0);
 isAdmin=true;
 await page.getByRole('button',{name:'Sign in with Google'}).click();
 await page.getByRole('rowheader',{name:'The Light of the Lighthouse'}).waitFor();
 assert.equal(await page.locator('#purchases').textContent(),'27');
 await page.getByRole('searchbox',{name:'Find a title'}).fill('Jemima');
 assert.equal(await page.locator('#rows tr').count(),1);
 await page.getByRole('searchbox',{name:'Find a title'}).clear();
 await page.getByRole('button',{name:'Refresh'}).click();
 await page.waitForFunction(()=>document.querySelector('#status')?.textContent==='');
 assert.equal(refreshes,2);
 if(screenshotDir){
  await mkdir(screenshotDir,{recursive:true});
  await page.screenshot({path:join(screenshotDir,'sales-desktop.png'),fullPage:true});
 }
 await page.setViewportSize({width:390,height:844});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
 if(screenshotDir)await page.screenshot({path:join(screenshotDir,'sales-mobile.png'),fullPage:true});
 await page.getByRole('button',{name:'Sign out'}).click();
 assert.equal(await page.locator('#rows tr').count(),0);
 await page.route('**/admin/api/books',route=>route.fulfill({json:{books:[]}}));
 await page.route('**/admin/api/codex',route=>route.fulfill({json:route.request().method()==='POST'
  ?{status:'pending',code:'TEST-1234'}:{status:'signed-out'}}));
 await page.goto(`${address}/admin/`);
 await page.getByRole('button',{name:'Sign in with Google'}).click();
 await page.getByRole('button',{name:'Sign in to Codex'}).click();
 await page.getByText('TEST-1234').waitFor();
 assert.equal(await page.getByRole('link',{name:'Open Codex sign-in'}).getAttribute('href'),'https://auth.openai.com/codex/device');
 await page.unroute('**/admin/api/codex');
 await page.route('**/admin/api/codex',route=>route.fulfill({json:{status:'signed-in'}}));
 const runId='campana-123',clip='11111111-2222-4333-8444-555555555555';
 const manuscript='La campana\n\nSonó una campana.';
 let uploaded=false,approved=false,published=false;
 await page.route('**/admin/api/onboarding',route=>{
  assert.equal(route.request().headers().authorization,'Bearer test-google-token');
  if(route.request().method()==='GET')return route.fulfill({json:{runs:uploaded?[{id:runId,name:'campana.txt'}]:[]}});
  assert.deepEqual(route.request().postDataJSON(),{
   name:'campana.txt',bookId:'campana',sourceLanguage:'es',manuscript:Buffer.from(manuscript).toString('base64'),
   narrations:[{language:'es',persona:'darya',reference:`https://suno.com/song/${clip}`}],
  });
  uploaded=true;
  return route.fulfill({status:202,json:{id:runId}});
 });
 await page.route(`**/admin/api/onboarding/${runId}`,route=>route.fulfill({json:{
  id:runId,sourceName:'campana.txt',running:false,complete:approved,log:'',
  stages:approved?[{name:'bundle',status:'complete'}]:[{name:'story-001/narration/es/darya/passage-001',status:'blocked',pendingSunoDownloadIds:[clip]}],
  publication:published?{id:'campana',version:1}:null,
  bundle:approved?{source:'source.txt',sourceManifest:'source-manifest.json',audioReview:'visual and signal-level inspection',incompleteStories:[],stories:[{
   title:'La campana',metadata:'story/production.json',illustrations:[],narrations:[{language:'es',persona:'darya',narration:'story/narration.wav',sound:'story/sound.wav',music:'story/music.wav',timeline:'story/timeline.json'}],
  }]}:null,
 }}));
 await page.route(`**/admin/api/onboarding/${runId}/resume`,route=>{
  assert.deepEqual(route.request().postDataJSON(),{clip});
  approved=true;
  return route.fulfill({status:202,json:{id:runId}});
 });
 await page.route(`**/admin/api/onboarding/${runId}/asset?path=source.txt`,route=>route.fulfill({contentType:'text/plain',body:manuscript}));
 await page.route(`**/admin/api/onboarding/${runId}/publish`,route=>{
  assert.deepEqual(route.request().postDataJSON(),{author:'Test author',title:'',version:1});
  published=true;
  return route.fulfill({status:201,json:{id:'campana',version:1}});
 });
 await page.route(`**/admin/api/onboarding/${runId}/bundle`,route=>route.fulfill({contentType:'application/zip',body:'fixture archive'}));
 await page.goto(`${address}/admin/sales/`);
 await page.getByRole('link',{name:'Book onboarding'}).click();
 await page.getByLabel('Manuscript',{exact:true}).setInputFiles({name:'campana.txt',mimeType:'text/plain',buffer:Buffer.from(manuscript)});
 await page.getByLabel('Narration language').selectOption('es');
 await page.getByLabel('Persona ID').fill('darya');
 await page.getByLabel('Approved Suno reference').fill(`https://suno.com/song/${clip}`);
 await page.getByRole('button',{name:'Start onboarding'}).click();
 await page.getByRole('button',{name:'Approve download and resume'}).click();
 await page.getByText('Onboarding complete.').waitFor();
 await page.getByRole('button',{name:'View extracted manuscript'}).click();
 await page.getByText(manuscript).waitFor();
 const download=page.waitForEvent('download');
 await page.getByRole('button',{name:'Download bundle'}).click();
 assert.equal((await download).suggestedFilename(),`${runId}.zip`);
 await page.getByText('Publish to the local catalog',{exact:true}).click();
 await page.getByLabel('Author',{exact:true}).fill('Test author');
 await page.getByRole('checkbox').check();
 await page.getByRole('button',{name:'Build and publish'}).click();
 await page.getByText('Published campana v1 to the local catalog.').waitFor();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false,'Onboarding must fit on mobile');
 if(screenshotDir){
  await page.screenshot({path:join(screenshotDir,'onboarding-mobile.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:900});
  await page.screenshot({path:join(screenshotDir,'onboarding-desktop.png'),fullPage:true});
 }
 assert.deepEqual(errors,[]);
 console.log('Sales, studio sign-in and browser onboarding checks passed with simulated providers.');
} finally {
 await browser.close();
 await app.close();
}
