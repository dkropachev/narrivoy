import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import Fastify from 'fastify';
import {registerStudioOnboarding} from '../generation/studio-onboarding.js';
import {atomicJson,hash,readJson} from '../shared/io.js';
import {wav} from '../generation/narration.js';

test('editorial approval queues animation, survives worker restarts, and unlocks final approval after activation',async()=>{
 const root=await mkdtemp(join(tmpdir(),'narrivoy-animation-'));
 const saved=process.cwd();
 const id='animated-book-123';
 const dir=join(root,'.runtime','book-onboarding','runs',id);
 const launcher=join(root,'generation','book-onboarding');
 const narration={language:'en',persona:'fixture-voice',narration:'narration.wav',sound:'sound.wav',music:'music.wav',timeline:'timeline.json'};
 const image='0001-door.png';
 const firstImage='0001-garden.png';
 const index={source:'source.txt',sourceManifest:'source-manifest.json',audioReview:'fixture',incompleteStories:[],deferredAnimation:true,
  stories:[{id:'story',title:'Story',source:'story.txt',metadata:'production.json',illustrations:[firstImage,image],cueAssets:[],narrations:[narration]}]};
 const indexJSON=JSON.stringify(index);
 const base=hash(indexJSON);
 const bundle=join(dir,'bundle-revisions',base);
 const script='The door opens.';
 const plan=JSON.stringify({sourceSections:[{source:{location:'Opening'},passages:[script]}],
  sections:[{animation:[{illustrationId:'door',layers:[{}]},{still:true}]}]});
 const timeline=JSON.stringify({durationMs:1000,sound:[],music:[],passages:[{
  section:1,passage:1,startMs:0,endMs:1000,clipId:'11111111-2222-4333-8444-555555555555',script,
  timings:[{start:0,end:3,startMs:0,endMs:250},{start:4,end:8,startMs:250,endMs:550},
   {start:9,end:14,startMs:550,endMs:1000}],
 }],scenes:[{id:'intro',startMs:0,endMs:200,illustration:firstImage,silence:false,
  atmosphere:{kind:'leaves',x:.5,y:.5}}],
 animation:[{id:'door-opens',section:1,passage:1,startMs:200,endMs:1000,illustration:image,
  clipId:'11111111-2222-4333-8444-555555555555',background:firstImage,stillAfter:image,
  layers:[{image,width:.5,height:.5,startMs:200,endMs:900,
   from:{x:0,y:0,scale:1,turn:0,opacity:1},to:{x:.1,y:0,scale:1,turn:75,opacity:1}}]}]});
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
  for(let i=0;i<300;i++){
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
  const files:Record<string,string|Buffer>={
   'source.txt':script,'source-manifest.json':'{}','story.txt':script,'production.json':plan,'timeline.json':timeline,
   [image]:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=','base64'),
   ...Object.fromEntries(['narration.wav','sound.wav','music.wav'].map(path=>[path,wav(Buffer.alloc(48000),24000,1)])),
  };
  files[firstImage]=files[image];
  await Promise.all(Object.entries(files).map(([path,data])=>writeFile(join(bundle,path),data)));
  const receipts=Object.entries(files).map(([path,data])=>({path:'bundle/'+path,sha256:hash(data)}));
  const manifest={
   runId:id,sourceName:'Story.txt',bundleRevision:base,config:{bookId:'animated-book',sourceLanguage:'en'},
   stages:{bundle:{status:'complete',output:{path:'bundle/index.json',sha256:base},artifacts:receipts}},
  };
  await atomicJson(join(dir,'manifest.json'),manifest);
  await atomicJson(requestPath,{state:'queued',base});
  await writeFile(join(launcher,'run.sh'),`#!/bin/sh
set -eu
test "$1 $3 $4 $5" = 'animate --plain-codex --base ${base}'
if [ "$#" -eq 7 ]; then
 test "$6 $7" = '--picture ${image}'
 printf 'picture started\n' > "$2/picture-start"
 exit 0
fi
printf 'started\n' >> "$2/work-starts"
while [ ! -f "$2/fail-animation" ]; do sleep 0.05; done
exit 1
`);
  process.chdir(root);
  const first=worker();
  const pending=(await first.inject(url)).json();
  assert.equal(pending.complete,true);
  assert.equal(pending.milestones.animation.state,'waiting');
  assert.equal((await first.inject({method:'POST',url:url+'/animation'})).statusCode,409);
  const backup=spawn('flock',['-n',join(dir,'run.lock'),'sh','-c','printf ready; cat >/dev/null']);
  const released=once(backup,'close');
  const preview=await (async()=>{
   try{
    await Promise.race([once(backup.stdout,'data'),released]);
    assert.equal(backup.exitCode,null);
    return await first.inject({method:'POST',url:url+'/reader-preview',payload:{}});
   }finally{
    backup.stdin.end();
    await released;
   }
  })();
  assert.equal(preview.statusCode,200,preview.body);
  const {key,book,illustrations}=preview.json();
  const alternative=illustrations.find((item:{image:string})=>item.image!==book.cover);
  assert.equal(alternative.label,'Door');
  const shots=book.visuals[book.editions.en.audio];
  assert.deepEqual(shots.map(({id,startMs}:{id:string,startMs:number})=>[id,startMs]),[['intro',0],['door-opens',200]]);
  assert.deepEqual(shots[0].atmosphere,{kind:'leaves',x:.5,y:.5});
  assert.equal(shots[1].image,alternative.image);
  assert.equal(shots[1].layers[0].image,alternative.image);
  assert.equal(shots[1].stillAfter,alternative.image);
  assert.equal((await first.inject(url+'/reader-preview-asset?'+new URLSearchParams({key,path:alternative.image}))).statusCode,200);
  const selection={key,image:alternative.image};
  const pictureUrl=url+'/reader-preview-illustration';
  const pictureResult=await first.inject({method:'POST',url:pictureUrl,payload:selection});
  assert.equal(pictureResult.statusCode,202,pictureResult.body);
  assert.deepEqual(pictureResult.json(),{state:'queued',moving:true});
  const pictureStatus=async()=>(await first.inject(pictureUrl+'?'+new URLSearchParams(selection))).json().state;
  await until(pictureStatus,state=>state==='done');
  assert.equal(await readFile(join(dir,'picture-start'),'utf8'),'picture started\n');
  assert.deepEqual(await readJson(requestPath),{state:'queued',base});
  const review=(await first.inject(url+'/review')).json();
  assert.equal(review.phase,'editorial');
  assert.deepEqual(review.pictures.map((item:{path:string})=>item.path),[firstImage,image]);
  assert.equal(review.review.versions[0].clips[0].narration,undefined);
  const change=(action:string)=>first.inject({method:'POST',url:url+'/review',payload:{take:review.take,binding:review.binding,change:{action}}});
  assert.equal((await change('start-review')).statusCode,200);
  const approved=await change('accept');
  assert.equal(approved.statusCode,200,approved.body);
  assert.deepEqual(await readJson(requestPath),{state:'queued',base,editorial:pending.reviewBinding});
  await until(()=>readFile(join(dir,'work-starts'),'utf8').catch(()=>''),value=>value==='started\n');
  const active=(await first.inject(url)).json();
  assert.equal(active.complete,true);
  assert.equal(active.reviewBinding,pending.reviewBinding);
  assert.equal(active.milestones.animation.state,'running');
  assert.equal((await first.inject(url+'/review')).json().phase,'animation');
  assert.equal((await change('accept')).statusCode,409);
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
  await restarted.close();

  const activeIndex={...index,deferredAnimation:false};
  const revision=hash(JSON.stringify(activeIndex));
  const revisionDir=join(dir,'bundle-revisions',revision);
  await mkdir(revisionDir);
  await writeFile(join(revisionDir,'index.json'),JSON.stringify(activeIndex));
  await Promise.all(Object.entries(files).map(([path,data])=>writeFile(join(revisionDir,path),data)));
  await atomicJson(join(dir,'bundle-revisions',`prior-${base}.json`),manifest);
  const output={path:'bundle/index.json',sha256:revision};
  await atomicJson(join(dir,'manifest.json'),{...manifest,bundleRevision:revision,stages:{
   bundle:{...manifest.stages.bundle,output},animation:{status:'complete',inputSha256:base,output},
  }});
  const finished=worker();
  const final=(await finished.inject(url+'/review')).json();
  assert.equal(final.phase,'final');
  assert.notEqual(final.binding,review.binding);
  assert.equal(final.review.accepted,undefined);
  assert.equal(final.review.versions[0].clips[0].narration,'narration');
  const stale=await finished.inject({method:'POST',url:url+'/review',payload:{take:review.take,binding:review.binding,change:{action:'accept'}}});
  assert.equal(stale.statusCode,409);
 }finally{
  for(const app of apps.reverse())await app.close();
  process.chdir(saved);
  await rm(root,{recursive:true,force:true});
 }
});
