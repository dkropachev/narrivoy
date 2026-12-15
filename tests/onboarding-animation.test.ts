import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import Fastify from 'fastify';
import {registerStudioOnboarding} from '../generation/studio-onboarding.js';
import {atomicJson,hash,readJson} from '../shared/io.js';

test('a verified run can queue animation and the next worker picks up the saved request',async()=>{
 const root=await mkdtemp(join(tmpdir(),'narrivoy-animation-'));
 const saved=process.cwd();
 const id='animated-book-123';
 const dir=join(root,'.runtime','book-onboarding','runs',id);
 const launcher=join(root,'generation','book-onboarding');
 const index={source:'source.txt',sourceManifest:'source-manifest.json',audioReview:'fixture',incompleteStories:[],
  stories:[{id:'story',title:'Story',source:'story.txt',metadata:'production.json',illustrations:[],cueAssets:[],narrations:[]}]};
 const indexJSON=JSON.stringify(index);
 const base=hash(indexJSON);
 const bundle=join(dir,'bundle-revisions',base);
 const plan=JSON.stringify({sections:[{animation:[{layers:[{}]},{},{still:true}]}]});
 const requestPath=join(dir,'studio-animation.json');
 const url='/onboarding/'+id;
 const apps:ReturnType<typeof Fastify>[]=[];
 function worker(){
  const app=Fastify();
  apps.push(app);
  registerStudioOnboarding(app,async()=>true,root);
  return app;
 }
 async function until<T>(read:()=>Promise<T>,ready:(value:T)=>boolean){
  for(let i=0;i<100;i++){
   const value=await read();
   if(ready(value))return value;
   await delay(30);
  }
  assert.fail('Worker did not reach the expected state');
 }
 try{
  await mkdir(bundle,{recursive:true});
  await mkdir(launcher,{recursive:true});
  await writeFile(join(bundle,'index.json'),indexJSON);
  await writeFile(join(bundle,'production.json'),plan);
  await atomicJson(join(dir,'manifest.json'),{
   runId:id,sourceName:'Story.txt',bundleRevision:base,config:{bookId:'animated-book',sourceLanguage:'en'},
   stages:{bundle:{status:'complete',output:{path:'bundle/index.json',sha256:base},
    artifacts:[{path:'bundle/production.json',sha256:hash(plan)}]}},
  });
  await writeFile(join(launcher,'run.sh'),`#!/bin/sh
set -eu
test "$1 $3 $4 $5" = 'animate --plain-codex --base ${base}'
printf 'started\n' >> "$2/work-starts"
while [ ! -f "$2/fail-animation" ]; do sleep 0.05; done
exit 1
`);
  process.chdir(root);
  const first=worker();
  const pending=(await first.inject(url)).json();
  assert.equal(pending.complete,true);
  assert.equal(pending.milestones.animation.state,'waiting');
  const queued=await first.inject({method:'POST',url:url+'/animation'});
  assert.equal(queued.statusCode,202,queued.body);
  assert.deepEqual(await readJson(requestPath),{state:'queued',base});
  await until(()=>readFile(join(dir,'work-starts'),'utf8').catch(()=>''),value=>value==='started\n');
  const active=(await first.inject(url)).json();
  assert.equal(active.complete,true);
  assert.equal(active.reviewBinding,pending.reviewBinding);
  assert.equal(active.milestones.animation.state,'running');
  assert.equal((await first.inject(url+'/asset?path=production.json&binding='+pending.reviewBinding)).body,plan);
  await first.close();

  const restarted=worker();
  await restarted.ready();
  await until(()=>readFile(join(dir,'work-starts'),'utf8'),value=>value==='started\nstarted\n');
  await writeFile(join(dir,'fail-animation'),'');
  await until(async()=>(await restarted.inject(url)).json().milestones.animation.state,state=>state==='blocked');
  await rm(join(dir,'fail-animation'));
  const resumed=await restarted.inject({method:'POST',url:url+'/animation'});
  assert.equal(resumed.statusCode,202,resumed.body);
  await until(()=>readFile(join(dir,'work-starts'),'utf8'),value=>value==='started\nstarted\nstarted\n');
  assert.equal((await restarted.inject(url)).json().milestones.animation.state,'running');
 }finally{
  for(const app of apps.reverse())await app.close();
  process.chdir(saved);
  await rm(root,{recursive:true,force:true});
 }
});
