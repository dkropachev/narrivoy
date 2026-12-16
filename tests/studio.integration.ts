import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {Client} from 'pg';
import {wav} from '../generation/narration.js';
import {sunoReviewPolicy} from '../generation/suno-narration-review.js';
import {readPackage,validateContents} from '../shared/package.js';
import {hash} from '../shared/io.js';

const exec=promisify(execFile);

test('studio sends a manuscript to the local workflow and publishes a package the Rust reader accepts',async t=>{
 const connectionString=process.env.TEST_DATABASE_URL||process.env.DATABASE_URL||'postgres://books:books@localhost:55432/books';
 const db=new Client({connectionString});
 await db.connect();
 const schema='studio_'+randomUUID().replaceAll('-','');
 await db.query(`CREATE SCHEMA ${schema}`);
 t.after(async()=>{
  try{await db.query(`DROP SCHEMA ${schema} CASCADE`);}
  finally{await db.end();}
 });
 const url=new URL(connectionString);
 url.searchParams.set('options',`-c search_path=${schema}`);
 process.env.DATABASE_URL=url.href;
 const {pool}=await import('../generation/db.js');
 const {reviewBundleBinding}=await import('../generation/onboarding-review.js');
 t.after(()=>pool.end());
 for(const file of ['../server/schema.sql','../generation/schema.sql'])await pool.query(await readFile(new URL(file,import.meta.url),'utf8'));
 const dir=await mkdtemp(join(tmpdir(),'narrivoy-onboarding-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 process.env.BOOK_ONBOARD_RUNS_DIR=join(dir,'runs');
 const reader=createServer((request,reply)=>{
  assert.equal(request.url,'/me');
  const isAdmin=request.headers.authorization==='Bearer sample-administrator';
  reply.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({isAdmin,accountId:'a'.repeat(64)}));
 });
 reader.listen(0,'127.0.0.1');
 await once(reader,'listening');
 t.after(()=>{reader.closeAllConnections();reader.close();});
 const address=reader.address();
 assert.ok(address&&typeof address==='object');
 const {createStudioApp}=await import('../generation/studio.js');
 const app=createStudioApp({readerPort:address.port,packageRoot:dir});
 t.after(()=>app.close());
 const bookId='studio-onboarding';
 const id=`${bookId}-123`;
 const folder=join(dir,'runs',id),bundle=join(folder,'bundle'),cli=join(dir,'bin');
 const oldPath=process.env.PATH;
 const headers={authorization:'Bearer sample-administrator'};
 const request=(method:'GET'|'POST',route:string,payload?:object|Buffer,contentType?:string)=>
  app.inject({method,url:'/admin/api/onboarding'+route,headers:contentType?{...headers,'content-type':contentType}:headers,payload});
 await mkdir(bundle,{recursive:true});
 await mkdir(cli);
 await writeFile(join(cli,'codex'),`#!/bin/sh\nif [ "$*" = 'login status' ]; then echo 'Logged in using ChatGPT'; else exit 1; fi\n`,{mode:0o700});
 process.env.PATH=`${cli}:${oldPath}`;
 try {
  assert.equal((await app.inject('/admin/auth/config')).json().localStudio,true);
  assert.equal((await app.inject('/admin/api/onboarding')).statusCode,401);
  assert.equal((await app.inject({url:'/admin/api/onboarding',headers:{authorization:'Bearer sample-reader'}})).statusCode,403);
  const {runs}= (await request('GET','')).json();
  assert.deepEqual(runs,[]);
  const clip='11111111-2222-4333-8444-555555555555';
  const manuscript='Campana\n\nSonó la campana.';
  const onboarding={bookId,sourceLanguage:'es',name:'campana.txt',manuscript:Buffer.from(manuscript).toString('base64')};
  const take={language:'es',persona:'codex-subscription'};
  assert.equal((await request('POST','',{...onboarding,narrations:[{...take,language:'ru'}]})).statusCode,400);
  const launched=await request('POST','',{...onboarding,narrations:[take]});
  assert.equal(launched.statusCode,202,launched.body);
  const launchedId=launched.json().id;
  let live;
  for(let attempt=0;attempt<100;attempt++) {
   const response=await request('GET',`/${launchedId}`);
   assert.equal(response.statusCode,200,response.body);
   live=response.json();
   if(!live.running)break;
   await delay(100);
  }
  assert.equal(live?.running,false);
  assert.equal(live?.stages.find((stage:{name:string})=>stage.name==='extract')?.status,'complete');
  assert.equal(await readFile(join(dir,'runs',launchedId,'input','manuscript.txt'),'utf8'),manuscript);
  const manifestPath=join(dir,'runs',launchedId,'manifest.json');
  const recorded=JSON.parse(await readFile(manifestPath,'utf8'));
  assert.equal(recorded.config.narrationProvider,'suno');
  const pendingPassage='story-001/narration/es/codex-subscription/section-0001-passage-001';
  const pending={status:'blocked',error:'Suno requires explicit approval',pendingSunoDownloadIds:[clip],downloadApproval:{clipId:clip,reason:'Suno requires a download credit for this take'}};
  recorded.stages[pendingPassage]=pending;
  await writeFile(manifestPath,JSON.stringify(recorded));
  const staleStatus=await request('GET',`/${launchedId}`);
  assert.equal(staleStatus.statusCode,200,staleStatus.body);
  const stalePassage=staleStatus.json().stages.find((stage:{name:string})=>stage.name===pendingPassage);
  assert.equal(stalePassage.pendingSunoDownloadIds,undefined);
  assert.match(stalePassage.error,/Resume onboarding/);
  assert.equal((await request('POST',`/${launchedId}/resume`,{clip})).statusCode,409);
  recorded.stages[pendingPassage]={...pending,sunoReviewPolicy};
  await writeFile(manifestPath,JSON.stringify(recorded));
  const freshStatus=await request('GET',`/${launchedId}`);
  assert.equal(freshStatus.statusCode,200,freshStatus.body);
  assert.deepEqual(freshStatus.json().stages.find((stage:{name:string})=>stage.name===pendingPassage).pendingSunoDownloadIds,[clip]);
  const wrongClip='99999999-2222-4333-8444-555555555555';
  assert.equal((await request('POST',`/${launchedId}/resume`,{clip:wrongClip})).statusCode,409);

  const artwork='0001-cover.png';
  const script=manuscript;
  const timings=[...script.matchAll(/[\p{L}]+/gu)].map((match,i)=>({
   start:Buffer.byteLength(script.slice(0,match.index)),end:Buffer.byteLength(script.slice(0,match.index)+match[0]),
   startMs:i*100,endMs:(i+1)*100,
  }));
  const audio=wav(Buffer.alloc(48000),24000,1);
  const stem=(value:number)=>{
   const samples=Buffer.alloc(48000);
   for(let offset=0;offset<samples.length;offset+=2)samples.writeInt16LE(value,offset);
   return wav(samples,24000,1);
  };
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=','base64');
  const previewFiles:Record<string,string|Buffer>={'source.txt':script,'source-manifest.json':'{}','story.txt':script,
   'production.json':JSON.stringify({sourceSections:[{source:{location:'Campana'},passages:[script]}]}),
   [artwork]:image,'narration.wav':audio,'sound.wav':stem(1000),'music.wav':stem(300),
   'timeline.json':JSON.stringify({durationMs:1000,sound:[{id:'bell',startMs:0,endMs:1000,gainDb:0}],
    music:[{id:'score',startMs:0,endMs:1000,gainDb:0}],
    passages:[{section:1,passage:1,startMs:0,endMs:1000,clipId:clip,script,timings}],
   }),
  };
  const bundleIndex=JSON.stringify({source:'source.txt',sourceManifest:'source-manifest.json',audioReview:'fixture',incompleteStories:[],
   stories:[{id:'story-001',title:'Campana',source:'story.txt',metadata:'production.json',illustrations:[artwork],cueAssets:[],
    narrations:[{language:'es',persona:'fixture-voice',narration:'narration.wav',sound:'sound.wav',music:'music.wav',timeline:'timeline.json'}],
   }],
  });
  const completedManifest={runId:id,sourceName:'campana.txt',config:{bookId,sourceLanguage:'es',
   narrations:[{language:'es',persona:'fixture-voice'}]},stages:{
   bundle:{status:'complete',output:{path:'bundle/index.json',sha256:hash(bundleIndex)},
    artifacts:Object.entries(previewFiles).map(([path,body])=>({path:`bundle/${path}`,sha256:hash(body)})),
   },
  }};
  const completedPath=join(folder,'manifest.json');
  await writeFile(completedPath,JSON.stringify(completedManifest));
  await writeFile(join(bundle,'index.json'),bundleIndex);
  await Promise.all(Object.entries(previewFiles).map(([path,body])=>writeFile(join(bundle,path),body)));
  await writeFile(completedPath,JSON.stringify({...completedManifest,stages:{}}));
  const interruptedBundle=(await request('GET',`/${id}`)).json();
  assert.equal(interruptedBundle.bundle,null);
  assert.equal((await request('GET',`/${id}/asset?path=narration.wav`)).statusCode,409);
  await writeFile(completedPath,JSON.stringify(completedManifest));
  const staleBundle=(await request('GET',`/${id}`)).json();
  assert.equal(staleBundle.complete,false);
  assert.equal(staleBundle.stage,'blocked');
  assert.equal(staleBundle.milestones.bundle.state,'blocked');
  assert.equal(staleBundle.bundle,null);
  assert.match(staleBundle.bundleReviewIssue,/Resume onboarding/);
  assert.equal((await request('GET',`/${id}/asset?path=narration.wav`)).statusCode,409);
  assert.equal((await request('GET',`/${id}/bundle`)).statusCode,409);
  assert.equal((await request('POST',`/${id}/reader-preview`,{})).statusCode,409);
  const animationPath=join(folder,'studio-animation.json');
  await writeFile(animationPath,JSON.stringify({state:'queued',base:hash(bundleIndex),
   editorial:reviewBundleBinding(completedManifest.stages),
  }));
  const resumed=await request('POST',`/${id}/resume`,{});
  assert.equal(resumed.statusCode,202,resumed.body);
  let resumedStatus;
  for(let attempt=0;attempt<100;attempt++){
   const response=await request('GET',`/${id}`);
   assert.equal(response.statusCode,200,response.body);
   resumedStatus=response.json();
   if(!resumedStatus.running)break;
   await delay(100);
  }
  assert.equal(resumedStatus?.running,false);
  await writeFile(completedPath,JSON.stringify({...completedManifest,stages:{
   bundle:{...completedManifest.stages.bundle,sunoReviewPolicy},
  }}));
  const queued=(await request('POST',`/${id}/resume`,{}));
  assert.equal(queued.statusCode,409,queued.body);
  assert.match(queued.json().error,/Animation is already queued/);
  await rm(animationPath);
  assert.equal((await request('GET',`/${id}/asset?path=source.txt`)).body,manuscript);
  assert.equal((await request('GET',`/${id}/asset?path=..%2Fmanifest.json`)).statusCode,404);
  const archive=await request('GET',`/${id}/bundle`);
  assert.equal(archive.statusCode,200);
  assert.equal(archive.rawPayload.subarray(0,2).toString(),'PK');
  await writeFile(join(bundle,'source.txt'),'changed');
  assert.equal((await request('GET',`/${id}/bundle`)).statusCode,409);
  await writeFile(join(bundle,'source.txt'),manuscript);
  const details={author:'Test author',version:1};
  assert.equal((await request('POST',`/${id}/publish`,details)).statusCode,409);
  const previewUrl=`/${id}/reader-preview`;
  assert.equal((await app.inject({method:'POST',url:'/admin/api/onboarding'+previewUrl,payload:{}})).statusCode,401);
  const previewResponse=await request('POST',previewUrl,{author:details.author});
  assert.equal(previewResponse.statusCode,200,previewResponse.body);
  const {book:previewBook,key}=previewResponse.json();
  const previewAsset=(path:string)=>request('GET',previewUrl+'-asset?'+new URLSearchParams({key,path}));
  const audioPath=previewBook.editions.es.audio;
  const mix=await previewAsset(audioPath);
  assert.equal(mix.statusCode,200);
  assert.equal(mix.rawPayload.readInt16LE(44+2*10000),1300);
  assert.deepEqual((await previewAsset(previewBook.cover)).rawPayload,image);
  assert.equal((await previewAsset('source.json')).statusCode,404);
  assert.equal((await app.inject('/admin/api/onboarding'+previewUrl+'-asset?'+new URLSearchParams({key,path:previewBook.cover}))).statusCode,401);
  const remarksUrl=previewUrl+'-remarks';
  const selected={key,language:'es',narrator:'default'};
  const noteRequest={id:randomUUID(),note:'  Check the timing of the bell.  ',atMs:375};
  const addRemark=(remark:typeof noteRequest)=>request('POST',remarksUrl,{...selected,remark});
  assert.equal((await request('GET',remarksUrl+'?'+new URLSearchParams(selected))).statusCode,200);
  assert.equal((await app.inject('/admin/api/onboarding'+remarksUrl+'?'+new URLSearchParams(selected))).statusCode,401);
  assert.equal((await addRemark({...noteRequest,atMs:1001})).statusCode,400);
  const savedRemarks={remarks:[{...noteRequest,note:noteRequest.note.trim(),passageId:'story-1-section-1-passage-1'}]};
  assert.deepEqual((await addRemark(noteRequest)).json(),savedRemarks);
  assert.deepEqual((await addRemark(noteRequest)).json(),savedRemarks);
  const renamed=await request('POST',previewUrl,{author:'Alternative credit'});
  assert.notEqual(renamed.json().key,key);
  assert.deepEqual((await request('GET',remarksUrl+'?'+new URLSearchParams({...selected,key:renamed.json().key}))).json(),savedRemarks);
  assert.equal((await request('GET',remarksUrl+'?'+new URLSearchParams({...selected,narrator:'unknown'}))).statusCode,404);
  const pictureUrl=previewUrl+'-illustration';
  const picture={key,image:previewBook.cover};
  assert.equal((await request('POST',pictureUrl,{key,image:'art/other.png'})).statusCode,404);
  const pictureApproval=await request('POST',pictureUrl,picture);
  assert.equal(pictureApproval.statusCode,202,pictureApproval.body);
  assert.deepEqual((await request('GET',pictureUrl+'?'+new URLSearchParams(picture))).json(),{state:'done',moving:false});
  const reviewUrl=`/${id}/review`;
  const editorial=(await request('GET',reviewUrl)).json();
  assert.equal(editorial.phase,'editorial');
  const editorialChange=(change:object)=>request('POST',reviewUrl,{take:editorial.take,binding:editorial.binding,change});
  const editorialClip=editorial.review.versions[0].clips[0];
  assert.equal(editorialClip.text,script);
  assert.equal(editorialClip.narration,undefined);
  const illustrationIssue=await editorialChange({action:'issue',clipId:editorialClip.id,kind:'Illustration',image:artwork,
   note:'Check the bell illustration.',atMs:null});
  assert.equal(illustrationIssue.statusCode,200,illustrationIssue.body);
  assert.equal((await editorialChange({action:'accept'})).statusCode,409);
  assert.equal((await editorialChange({action:'dismiss',issueId:illustrationIssue.json().review.issues[0].id})).statusCode,200);
  assert.equal((await editorialChange({action:'accept'})).statusCode,200);
  assert.equal((await request('POST',`/${id}/publish`,details)).statusCode,409);
  const studio=(await request('GET',reviewUrl)).json();
  assert.equal(studio.phase,'final');
  assert.notEqual(studio.binding,editorial.binding);
  const passage=studio.review.versions[0].clips[0];
  assert.equal(passage.text,script);
  assert.equal(studio.take.language,'es');
  assert.equal((await request('GET',`/${id}/review-audio?`+new URLSearchParams({
   ...studio.take,binding:studio.binding,clipId:passage.id,track:'narration',
  }))).headers['content-type'],'audio/mpeg');
  const reviewChange=(change:object,binding=studio.binding)=>request('POST',reviewUrl,{take:studio.take,binding,change});
  assert.equal((await reviewChange({action:'start-review'},'f'.repeat(64))).statusCode,409);
  assert.equal((await reviewChange({action:'start-review'})).statusCode,200);
  const noted=await reviewChange({action:'issue',clipId:passage.id,kind:'Narration',note:'Check this delivery.',atMs:275});
  assert.equal(noted.statusCode,200,noted.body);
  const note=noted.json().review.issues[0];
  assert.equal(note.atMs,275);
  assert.equal((await request('GET',reviewUrl)).json().review.issues[0].note,'Check this delivery.');
  assert.equal((await request('GET',`/${id}`)).json().milestones.humanReview.state,'blocked');
  assert.equal((await reviewChange({action:'accept'})).statusCode,409);
  assert.equal((await reviewChange({action:'dismiss',issueId:note.id})).statusCode,200);
  assert.equal((await reviewChange({action:'accept'})).statusCode,200);
  assert.equal((await request('GET',`/${id}`)).json().milestones.humanReview.state,'done');
  const published=await request('POST',`/${id}/publish`,details);
  assert.equal(published.statusCode,201,published.body);
  const publication=published.json();
  assert.equal(publication.id,bookId);
  assert.equal((await request('GET',`/${id}`)).json().publication.id,bookId);
  assert.deepEqual((await request('POST',`/${id}/publish`,details)).json(),publication);
  assert.equal((await request('POST',`/${id}/publish`,{...details,author:'Changed author'})).statusCode,409);
  const saved=(await pool.query(`SELECT b.metadata,b.package_path,p.excerpts,p.cover_type
   FROM books b JOIN book_catalog_previews p ON p.book_id=b.id WHERE b.id=$1 AND b.published`,[bookId])).rows[0];
  assert.deepEqual(Object.keys(saved.metadata.titles),['es']);
  assert.equal(saved.cover_type,'image/png');
  assert.deepEqual(saved.excerpts.es,{title:'Campana',text:script});
  const archivePath=join(dir,saved.package_path);
  assert.equal(hash(await readFile(archivePath)),publication.sha256);
  const inspected=JSON.parse((await exec('cargo',['run','--locked','--quiet','--','inspect-package',archivePath])).stdout);
  assert.equal(inspected.sha256,publication.sha256);
  const publishedFiles=await readPackage(archivePath);
  const installed=validateContents(publishedFiles);
  assert.deepEqual(previewBook,installed);
  assert.deepEqual(mix.rawPayload,publishedFiles.get(audioPath));
  assert.equal(installed.formatVersion,2);
  assert.equal(installed.editions.es?.passages[0].words[1].text,'Sonó');
  assert.equal(installed.editions.es?.passages[0].words[1].start,100);
 } finally {
  process.env.PATH=oldPath;
  await pool.query('DELETE FROM books WHERE id=$1',[bookId]);
 }
});
