import {execFile,spawn,type ChildProcess} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {access,link,mkdir,mkdtemp,open,readFile,readdir,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {basename,dirname,extname,join,resolve,relative} from 'node:path';
import {promisify} from 'node:util';
import type {FastifyInstance} from 'fastify';
import yazl from 'yazl';
import {z} from 'zod';
import {HttpError} from './db.js';
import {language as readerLanguage,narrationEdition} from '../shared/book.js';
import {atomicJson,hash,readJson} from '../shared/io.js';
import {readPackage,references,validateContents} from '../shared/package.js';
import {bundleIndex,packageOnboarding,publicationInput,sectionIllustration} from './onboarding-package.js';
import {registerPublication} from './catalog-preview.js';
import {onboardingMilestones,runPhase} from './onboarding-progress.js';
import {sunoReviewPolicy} from './suno-narration-review.js';
import {availableReviewTakes,humanReviewMilestone,lockReview,registerOnboardingReview,reviewBundleBinding} from './onboarding-review.js';

const exec=promisify(execFile);
const slug=z.string().max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const language=z.string().max(27).regex(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/);
const clipId=z.uuid();
const runId=z.string().max(112).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*-\d+$/);
const uploadLimit=12*1024*1024;
const artifact=z.object({path:z.string(),sha256:z.string().regex(/^[a-f0-9]{64}$/)});
const previewRemarkSelection=z.object({key:artifact.shape.sha256,language:readerLanguage,narrator:slug});
const previewRemark=z.object({id:clipId,atMs:z.number().int().nonnegative(),note:z.string().trim().min(1).max(1800)});
const previewRemarks=z.array(previewRemark.extend({passageId:z.string()}));
const upload=z.object({
 bookId:slug,sourceLanguage:readerLanguage,
 narrations:z.array(z.object({language:readerLanguage,persona:slug})).min(1).max(12),
 name:z.string().min(1).max(160).refine(name=>name===basename(name)&&!/[/\\\x00-\x1f\x7f]/.test(name),'Invalid manuscript filename'),
 manuscript:z.base64().max(Math.ceil(uploadLimit/3)*4),
}).superRefine(({narrations,sourceLanguage},ctx)=>{
 if(!narrations.some(pair=>pair.language===sourceLanguage)){
  ctx.addIssue({code:'custom',path:['narrations'],message:'Add a narration in the manuscript language'});
 }
 if(new Set(narrations.map(pair=>`${pair.language}/${pair.persona}`)).size!==narrations.length) {
  ctx.addIssue({code:'custom',path:['narrations'],message:'Each narration language and persona pair must be unique'});
 }
});
const recordedStage=z.object({status:z.string(),inputSha256:z.string().optional(),findings:z.array(z.string()).optional(),error:z.string().optional(),
 pendingSunoDownloadIds:z.array(clipId).optional(),providerIds:z.array(z.string()).optional(),sunoReviewPolicy:z.string().optional(),
 artifacts:z.array(artifact).optional(),output:artifact.optional(),
 downloadApproval:z.object({clipId,reason:z.string()}).optional()}).transform(stage=>{
 if(stage.sunoReviewPolicy!==sunoReviewPolicy){
  if(stage.downloadApproval||stage.pendingSunoDownloadIds?.length){
   stage.error='Resume onboarding to check Suno takes before approving downloads.';
  }
  delete stage.pendingSunoDownloadIds;
  delete stage.downloadApproval;
 }
 return stage;
});
const manifest=z.object({runId,bundleRevision:artifact.shape.sha256.optional(),sourceName:z.string(),config:z.object({
 bookId:slug,sourceLanguage:language,narrationProvider:z.string().optional(),
 narrations:z.array(z.object({language,persona:slug,reference:z.string().optional()})).optional(),
}),stages:z.record(z.string(),recordedStage)});

function bundleReviewIssue({config,stages,bundleRevision}:z.infer<typeof manifest>){
 if(stages.bundle?.sunoReviewPolicy===sunoReviewPolicy||!config.narrations?.length)return;
 // Older Codex presets were saved without a provider name or reference.
 if(config.narrationProvider==='codex'||(!config.narrationProvider&&
  config.narrations.every(pair=>pair.persona==='codex-subscription'&&!pair.reference)))return;
 return bundleRevision?'Start a new run to verify the Suno narration under the current listening checks.'
  :'Resume onboarding to verify the Suno narration under the current listening checks.';
}
function studioStages(state:z.infer<typeof manifest>){
 const bundle=state.stages.bundle;
 const issue=bundle?.status==='complete'&&bundleReviewIssue(state);
 return issue?{...state.stages,bundle:{...bundle,status:'blocked',error:issue}}:state.stages;
}

const animationRequest=z.object({base:artifact.shape.sha256,state:z.enum(['queued','failed','done']),editorial:artifact.shape.sha256.optional()});

function queuedEditorialAnimation(state:z.infer<typeof manifest>,job:z.infer<typeof animationRequest>|undefined){
 return job?.state==='queued'&&!!job.editorial&&job.base===state.stages.bundle?.output?.sha256&&
  job.editorial===reviewBundleBinding(state.stages)&&!bundleReviewIssue(state);
}

const pictureAnimations=z.object({base:artifact.shape.sha256,pictures:z.record(z.string(),animationRequest.shape.state)});
const animationPlan=z.object({sections:z.array(z.object({
 animation:z.array(z.object({illustrationId:slug.optional(),layers:z.array(z.unknown()).nullish(),still:z.boolean().optional()})).nullish(),
})).default([])});
const contentTypes:Record<string,string>={'.json':'application/json; charset=utf-8','.txt':'text/plain; charset=utf-8','.png':'image/png','.wav':'audio/wav'};

async function optionalJSON(path:string) {
 try {return await readJson(path) as unknown;}
 catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
}

async function locked(file:string) {
 try{await access(file);}
 catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
 try{await exec('flock',['-n','-E','75',file,'true']);return false;}
 catch(error){if((error as {code?:number}).code===75)return true;throw error;}
}

function bundleFiles(index:z.infer<typeof bundleIndex>) {
 return new Set(['index.json',index.source,index.sourceManifest,...index.stories.flatMap(story=>[
  story.source,story.metadata,...(story.illustrations??[]),...(story.cueAssets??[]),...(story.motionAssets??[]),
  ...(story.narrations??[]).flatMap(take=>[take.narration,take.sound,take.music,take.timeline]),
 ])]);
}

function bundleRoot(dir:string,state:z.infer<typeof manifest>){
 return state.bundleRevision?join(dir,'bundle-revisions',state.bundleRevision):join(dir,'bundle');
}

async function bundleFile(dir:string,bundle:string,path:string) {
 if (!contentTypes[extname(path)]||path.split('/').some(part=>!part||part==='.'||part==='..')||path.includes('\\')) {
  throw new HttpError(404,'This file is unavailable in the onboarding bundle');
 }
 const file=join(bundle,path);
 const actual=await realpath(file).catch((error:NodeJS.ErrnoException)=>{
  if(error.code==='ENOENT')return undefined;throw error;
 });
 if(!actual||actual!==join(await realpath(dir),relative(dir,bundle),path) || !(await stat(file)).isFile()) {
  throw new HttpError(404,'This file is unavailable in the onboarding bundle');
 }
 return file;
}

async function logTail(dir:string) {
 const file=await open(join(dir,'studio.log'),'r').catch((error:NodeJS.ErrnoException)=>{
  if(error.code==='ENOENT')return undefined;throw error;
 });
 if(!file)return '';
 try {
  const size=(await file.stat()).size;
  const data=Buffer.alloc(Math.min(size,4000));
  const {bytesRead}=await file.read(data,0,data.length,size-data.length);
  return data.subarray(0,bytesRead).toString('utf8').trim().replace(/\bsk-[A-Za-z0-9_-]+/g,'[redacted]');
 } finally {await file.close();}
}

async function fileHash(path:string) {
 const digest=createHash('sha256');
 for await(const chunk of createReadStream(path))digest.update(chunk);
 return digest.digest('hex');
}

export function registerStudioOnboarding(api:FastifyInstance,codexReady:()=>Promise<boolean>,packages:string,archivedBooks?:ReadonlySet<string>) {
 const project=process.cwd();
 const runtime=join(project,'.runtime','book-onboarding');
 const runs=resolve(process.env.BOOK_ONBOARD_RUNS_DIR||join(runtime,'runs'));
 const env={...process.env,BOOK_ONBOARD_RUNS_DIR:runs};
 const launcher=join(project,'generation','book-onboarding','run.sh');
 const workers=new Map<string,ChildProcess|null>();
 const animationWorkers=new Set<string>();
 const pictureWorkers=new Map<string,string>();
 const animationStarts=new Set<string>();
 let closing=false;
 let recovery:ReturnType<typeof setInterval>|undefined;
 let recovering=false;

 async function load(id:string) {
  const dir=join(runs,runId.parse(id));
  const data=await optionalJSON(join(dir,'manifest.json'));
  if(!data || await realpath(dir)!==join(await realpath(runs),id)) throw new HttpError(404,'Onboarding run not found');
  const state=manifest.parse(data);
  if(state.runId!==id) throw new HttpError(404,'Onboarding run not found');
  return {dir,state};
 }

 async function isRunning(id:string,dir:string) {
  return workers.has(id)||await locked(join(dir,'studio.lock'))||await locked(join(dir,'run.lock'));
 }

 async function animationJob(dir:string) {
  const record=animationRequest.safeParse(await optionalJSON(join(dir,'studio-animation.json')));
  return record.success?record.data:undefined;
 }

 async function pictureJobs(dir:string,base:string):Promise<z.infer<typeof pictureAnimations>> {
  const record=pictureAnimations.safeParse(await optionalJSON(join(dir,'studio-picture-animation.json')));
  return record.success&&record.data.base===base?record.data:{base,pictures:{}};
 }

 async function onboardingRunning(id:string,dir:string,state:z.infer<typeof manifest>) {
  const job=await animationJob(dir);
  if(animationWorkers.has(id)||queuedEditorialAnimation(state,job))return false;
  return isRunning(id,dir);
 }

 async function animationMilestone(id:string,dir:string,state:z.infer<typeof manifest>,index:z.infer<typeof bundleIndex>|undefined,
  editorial:string|undefined) {
  if(state.stages.bundle?.status!=='complete'||!index||index.incompleteStories.length)return undefined;
  let pending=0,moving=0,still=0;
  for(const story of index.stories){
   const file=await bundleFile(dir,bundleRoot(dir,state),story.metadata);
   const plan=animationPlan.safeParse(await optionalJSON(file));
   if(!plan.success)throw new HttpError(409,'The bundle has an invalid animation plan.');
   const shots=plan.data.sections.flatMap(section=>section.animation??[]);
   moving+=index.deferredAnimation?0:shots.filter(shot=>shot.layers?.length).length;
   still+=shots.filter(shot=>shot.still&&!shot.layers?.length).length;
   pending+=shots.filter(shot=>!shot.still&&(index.deferredAnimation||!shot.layers?.length)).length;
  }
  if(!pending)return moving||still?{state:'done',detail:`${moving} shots with motion · ${still} intentional stills.`}
   :{state:'skipped',detail:'The approved plan has no animation shots.'};
  const job=await animationJob(dir);
  const active=editorial&&job?.editorial===editorial&&job.base===state.stages.bundle.output?.sha256?job.state:undefined;
  const working=active==='queued'&&(animationWorkers.has(id)||await locked(join(dir,'studio.lock')));
  return {state:working?'running':active==='failed'?'blocked':active==='queued'?'queued':'waiting',
   detail:!editorial?'Starts after approval of text and illustrations.':
    `${moving} shots with motion · ${pending} shots awaiting animation.${active==='failed'?' Resume to continue from saved artwork.':''}`};
 }

 async function completedIndex(id:string,readVerifiedRevision=false) {
  const {dir,state}=await load(id);
  // Readers can serve immutable revisions during generation or backup.
  if(state.stages.bundle?.status!=='complete'||(!(readVerifiedRevision&&state.bundleRevision)&&await onboardingRunning(id,dir,state))){
   throw new HttpError(409,'Wait for all stories to finish');
  }
  const reviewIssue=bundleReviewIssue(state);
  if(reviewIssue)throw new HttpError(409,reviewIssue);
  const file=await readFile(join(bundleRoot(dir,state),'index.json'));
  const indexHash=hash(file);
  if(state.stages.bundle.output?.sha256!==indexHash||(state.bundleRevision&&state.bundleRevision!==indexHash))throw new HttpError(409,'The bundle index changed. Resume onboarding to restore the verified files.');
  const index=bundleIndex.parse(JSON.parse(file.toString('utf8')));
  if(index.incompleteStories.length||!index.stories.length)throw new HttpError(409,'The onboarding bundle has no complete set of stories');
  const recorded=new Map<string,Set<string>>();
  const recordedStages=state.bundleRevision?[state.stages.bundle]:Object.values(state.stages);
  for(const stage of recordedStages)if(stage.status==='complete'){
   for(const {path,sha256} of [...(stage.artifacts??[]),...(stage.output?[stage.output]:[])]) {
    if(!recorded.has(path))recorded.set(path,new Set());
    recorded.get(path)!.add(sha256);
   }
  }
  const files=bundleFiles(index);
  async function verifiedFile(path:string){
   if(!files.has(path))throw new HttpError(404,'This file is unavailable in the onboarding bundle');
   const file=await bundleFile(dir,bundleRoot(dir,state),path);
   const sha256=await fileHash(file);
   if(!recorded.get(`bundle/${path}`)?.has(sha256))throw new HttpError(409,`The bundle file ${path} changed after verification. Resume onboarding to restore it.`);
   return {path,file,sha256};
  }
  return {dir,state,index,verifiedFile,files};
 }

 async function completeBundle(id:string,readVerifiedRevision=false) {
  const run=await completedIndex(id,readVerifiedRevision);
  const paths=[];
  for(const path of run.files)paths.push(await run.verifiedFile(path));
  return {...run,paths,bundleHash:hash(paths.map(({path,sha256})=>[path,sha256]))};
 }

 async function reviewStages(dir:string,state:z.infer<typeof manifest>,index?:z.infer<typeof bundleIndex>){
  const takes=index?availableReviewTakes(index):[];
  let editorialBinding=index&&reviewBundleBinding(state.stages);
  const activation=state.stages.animation;
  if(editorialBinding&&activation?.status==='complete'&&activation.output?.sha256===state.stages.bundle?.output?.sha256&&
   artifact.shape.sha256.safeParse(activation.inputSha256).success){
   // Animation activates a new bundle with the exact approved text and stills.
   const prior=manifest.parse(await optionalJSON(join(dir,'bundle-revisions',`prior-${activation.inputSha256}.json`)));
   if(prior.runId!==state.runId||prior.stages.bundle?.output?.sha256!==activation.inputSha256)throw new HttpError(409,'The animation source bundle could not be verified.');
   editorialBinding=reviewBundleBinding(prior.stages);
  }
  const editorialReview=await humanReviewMilestone(dir,takes,state.stages,{binding:editorialBinding});
  const approved=editorialReview.state==='done';
  const animation=await animationMilestone(state.runId,dir,state,index,approved?editorialBinding:undefined);
  const pending=animation&&!['done','skipped'].includes(animation.state);
  const phase=!approved?'editorial':pending?'animation':'final';
  const humanReview=phase==='final'?await humanReviewMilestone(dir,state.config.narrations?.length?state.config.narrations:takes,state.stages):
   {state:'waiting',detail:approved?'Available after animation is complete.':'Available after approval of text and illustrations.'};
  return {editorialBinding,editorialReview,animation,humanReview,phase} as const;
 }

 async function readerPreviewFiles(run:Awaited<ReturnType<typeof completeBundle>>,details:z.infer<typeof publicationInput>,key:string){
  const prepared=join(run.dir,'reader-preview-packages',key+'.bookpack');
  try {
   const files=await readPackage(prepared);
   return {files,book:validateContents(files)};
  }catch(error){
   if((error as NodeJS.ErrnoException).code!=='ENOENT')api.log.warn({err:error},'Could not read prepared reader preview');
  }
  const temporary=await mkdtemp(join(run.dir,'.reader-preview-'));
  const archive=join(temporary,'preview.bookpack');
  try{
   await packageOnboarding(run.index,run.paths,run.state.config,details,temporary,archive);
   const files=await readPackage(archive);
   return {files,book:validateContents(files)};
  }catch(error){
   throw new HttpError(422,`Could not build the reader package: ${(error as Error).message.slice(0,400)}`);
  }finally{await rm(temporary,{recursive:true,force:true});}
 }

 async function buildReaderPreview(id:string,details:z.infer<typeof publicationInput>,key:string){
   const run=await completeBundle(id,true);
   const {index}=run;
   const {files,book}=await readerPreviewFiles(run,details,key);
   const assets=new Map([...references(book)].filter(path=>path.startsWith('art/')||path.startsWith('audio/'))
    .map(path=>[path,files.get(path)!]));
   const illustrations=new Map<string,{source:string;story:(typeof index.stories)[number];section:number;group:string;label:string}>();
   const backgrounds=new Set(book.scenes.map(scene=>scene.background));
   for(const [i,story] of index.stories.entries()){
    for(const source of story.illustrations??[]){
     const name=/^(\d+)-([a-z0-9-]+)\.png$/.exec(basename(source));
     if(!name)continue;
     const section=Number(name[1]),stem=`art/story-${i+1}-section-${section}`,group=stem+'.png';
     if(!backgrounds.has(group))continue;
     const image=source===sectionIllustration(story,section)?group:`${stem}-${name[2]}.png`;
     const label=name[2].replaceAll('-',' ').replace(/^./u,letter=>letter.toUpperCase());
     illustrations.set(image,{source,story,section,group,label});
    }
   }
   return {book,assets,illustrations,audioHashes:new Map([...assets].filter(([path])=>path.startsWith('audio/'))
    .map(([path,data])=>[path,hash(data)]))};
 }

 // Keep the last two validated packages warm. Coalesce simultaneous opens of the same book.
 const readerPreviews=new Map<string,{id:string;revision:string|undefined;package:ReturnType<typeof buildReaderPreview>}>();

 async function milestones(dir:string,state:z.infer<typeof manifest>,running:boolean,index?:z.infer<typeof bundleIndex>){
  const revision=state.bundleRevision?{directory:bundleRoot(dir,state),artifacts:state.stages.bundle?.artifacts??[]}:undefined;
  const checks=await onboardingMilestones(dir,state.config,studioStages(state),running,revision);
  if(!index&&!running&&!bundleReviewIssue(state)&&state.stages.bundle?.status==='complete'){
   const parsed=bundleIndex.safeParse(await optionalJSON(join(bundleRoot(dir,state),'index.json')));
   if(parsed.success)index=parsed.data;
  }
  const {editorialReview,animation,humanReview}=await reviewStages(dir,state,running?undefined:index);
  return {...checks,editorialReview,animation,humanReview};
 }

 async function start(id:string,dir:string,options:{approval?:string;animation?:string;picture?:string}={}) {
  if(closing||workers.has(id))throw new HttpError(409,'This onboarding run is already active');
  workers.set(id,null);
  if(options.animation)animationWorkers.add(id);
  if(options.picture)pictureWorkers.set(id,options.picture);
  let log;
  try {
   if(await locked(join(dir,'studio.lock'))||await locked(join(dir,'run.lock')))throw new HttpError(409,'This onboarding run is already active');
   if(closing)throw new HttpError(503,'The studio is shutting down');
   log=await open(join(dir,'studio.log'),'a',0o600);
   await log.write(`\n--- ${new Date().toISOString()} ---\n`);
   if(closing)throw new HttpError(503,'The studio is shutting down');
   const args=['-n','-E','75',join(dir,'studio.lock'),'sh',launcher,options.animation?'animate':'resume',dir,'--plain-codex'];
   if(options.animation)args.push('--base',options.animation);
   if(options.picture)args.push('--picture',options.picture);
   if(options.approval)args.push('--approve-download',options.approval);
   const child=spawn('flock',args,{cwd:project,env,detached:true,stdio:['ignore',log.fd,log.fd]});
   workers.set(id,child);
   child.once('error',error=>{void writeFile(join(dir,'studio.log'),`${error.message}\n`,{flag:'a'}).catch(console.error);});
   child.once('close',(code,signal)=>{
    void (async()=>{
     try{
      const {animation:base,picture}=options;
      if(base&&!closing&&!signal&&code!==75){
       const state=code===0?'done':'failed';
       if(picture){
        await lockReview(dir,async()=>{
         const job=await pictureJobs(dir,base);
         if(job.pictures[picture]==='queued'){
          job.pictures[picture]=state;
          await atomicJson(join(dir,'studio-picture-animation.json'),job);
         }
        });
       }else{
        const current=await animationJob(dir);
        if(current?.base===base)await atomicJson(join(dir,'studio-animation.json'),{...current,state});
       }
      }
     }catch(error){api.log.error(error);}
     finally{pictureWorkers.delete(id);animationWorkers.delete(id);workers.delete(id);}
    })();
   });
  } catch(error) {pictureWorkers.delete(id);animationWorkers.delete(id);workers.delete(id);throw error;}
  finally {await log?.close();}
 }

 async function pickUpAnimation(id:string,dir:string,base:string,picture?:string) {
  try{await start(id,dir,{animation:base,picture});}
  catch(error){if(!(error instanceof HttpError&&error.statusCode===409))throw error;}
 }

 async function queueAnimation(run:Awaited<ReturnType<typeof completedIndex>>,retry=false){
  const {dir,state,index}=run;
  const {phase,editorialBinding,animation}=await reviewStages(dir,state,index);
  if(phase!=='animation'||!editorialBinding)return;
  const base=state.stages.bundle.output!.sha256;
  if(animation?.state==='waiting'||(retry&&animation?.state==='blocked')){
   await atomicJson(join(dir,'studio-animation.json'),{state:'queued',base,editorial:editorialBinding});
  }
  return {base,editorialBinding};
 }

 async function recoverAnimation() {
  if(closing||recovering)return;
  recovering=true;
  try{
   const entries=await readdir(runs,{withFileTypes:true}).catch((error:NodeJS.ErrnoException)=>{
    if(error.code==='ENOENT')return [];throw error;
   });
   for(const entry of entries){
    if(!entry.isDirectory()||!runId.safeParse(entry.name).success||workers.has(entry.name)||animationStarts.has(entry.name))continue;
    try{
     const {dir,state}=await load(entry.name);
     if(bundleReviewIssue(state))continue;
     const binding=reviewBundleBinding(state.stages);
     if(!binding)continue;
     if(await access(join(dir,`studio-editorial-${binding}.json`)).then(()=>true,()=>false)){
      const queued=await lockReview(dir,async()=>queueAnimation(await completedIndex(entry.name)));
      const job=await animationJob(dir);
      if(queued&&job?.state==='queued'&&job.base===queued.base&&job.editorial===queued.editorialBinding){
       if(await codexReady())await pickUpAnimation(entry.name,dir,job.base);
       continue;
      }
     }
     const base=state.stages.bundle.output!.sha256;
     const picture=Object.entries((await pictureJobs(dir,base)).pictures).find(([,status])=>status==='queued')?.[0];
     if(picture&&await codexReady())await pickUpAnimation(entry.name,dir,base,picture);
    }catch(error){if(!(error instanceof HttpError&&error.statusCode===409))api.log.error(error);}
   }
  }finally{recovering=false;}
 }

 api.addHook('onReady',async()=>{
  const recover=()=>void recoverAnimation().catch(error=>api.log.error(error));
  recovery=setInterval(recover,5000).unref();
  recover();
 });
 api.addHook('preClose',async()=>{closing=true;clearInterval(recovery);});
 api.addHook('onClose',async()=>{
  const exits=[];
  for(const child of workers.values()){
   if(!child?.pid)continue;
   exits.push(new Promise<void>(done=>child.once('close',()=>done())));
   try{process.kill(-child.pid,'SIGTERM');}
   catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
  }
  await Promise.all(exits);
 });

 api.get('/onboarding',async()=>{
  const entries=await readdir(runs,{withFileTypes:true}).catch((error:NodeJS.ErrnoException)=>{
   if(error.code==='ENOENT')return [];throw error;
  });
  const options=[];
  for(const entry of entries){
   if(!entry.isDirectory()||!runId.safeParse(entry.name).success)continue;
   const file=join(runs,entry.name,'manifest.json');
   const data=manifest.safeParse(await optionalJSON(file));
   if(!data.success||data.data.runId!==entry.name)continue;
   const state=data.data;
   if(archivedBooks?.has(state.config.bookId))continue;
   const dir=join(runs,entry.name);
   const running=await onboardingRunning(entry.name,dir,state);
   options.push({id:entry.name,name:state.sourceName,bookId:state.config.bookId,
    stage:runPhase(studioStages(state),running),milestones:await milestones(dir,state,running),
    modified:(await stat(file)).mtimeMs});
  }
  return {runs:options.sort((a,b)=>b.modified-a.modified).map(({id,name,bookId,stage,milestones})=>({id,name,bookId,stage,milestones}))};
 });

 api.post('/onboarding',{bodyLimit:18*1024*1024},async(req,reply)=>{
  const data=upload.parse(req.body);
  if(archivedBooks?.has(data.bookId))throw new HttpError(409,'This book ID is archived. Choose a new book ID.');
  if(!['.txt','.md','.markdown','.epub','.pdf'].includes(extname(data.name).toLowerCase()))throw new HttpError(400,'Choose a TXT, Markdown, EPUB or searchable PDF manuscript');
  const manuscript=Buffer.from(data.manuscript,'base64');
  if(!manuscript.length||manuscript.length>uploadLimit)throw new HttpError(400,'Manuscripts must be between 1 byte and 12 MB');
  if(!await codexReady())throw new HttpError(409,'Connect Codex in the studio before starting onboarding');
  await mkdir(runtime,{recursive:true,mode:0o700});
  const temporary=await mkdtemp(join(runtime,'studio-upload-'));
  try {
   await mkdir(join(temporary,'input'),{mode:0o700});
   const source=join(temporary,'input',data.name),config=join(temporary,'config.json');
   await writeFile(source,manuscript,{mode:0o600});
   const cachedPython=join(project,'.runtime','asr','bin','python');
   const cachedModel=join(project,'.runtime','asr-model-medium');
   const exists=(file:string)=>access(file).then(()=>true,()=>false);
   await writeFile(config,JSON.stringify({bookId:data.bookId,sourceLanguage:data.sourceLanguage,narrations:data.narrations,narrationProvider:'suno',animatedScenes:true,
    asrPython:process.env.BOOK_ONBOARD_ASR_PYTHON||(await exists(cachedPython)?cachedPython:'python3'),
    asrModel:process.env.BOOK_ONBOARD_ASR_MODEL||(await exists(cachedModel)?cachedModel:'medium'),
   }),{mode:0o600});
   let output;
   try {output=await exec('sh',[launcher,'prepare',source,'--config',config,'--plain-codex'],{cwd:project,env,timeout:60_000});}
   catch {throw new HttpError(503,'Could not prepare onboarding. Verify Go and the local book onboarding runtime.');}
   const id=runId.parse(basename(output.stdout.trim()));
   const {dir}=await load(id);
   await start(id,dir);
   return reply.code(202).send({id});
  } finally {await rm(temporary,{recursive:true,force:true});}
 });

 const idParam=z.object({id:runId});
 api.get('/onboarding/:id',async req=>{
  const {id}=idParam.parse(req.params);
  const {dir,state}=await load(id);
  const running=await onboardingRunning(id,dir,state);
  const parsed=bundleIndex.safeParse(await optionalJSON(join(bundleRoot(dir,state),'index.json')));
  const reviewIssue=parsed.success?bundleReviewIssue(state):undefined;
  const index=parsed.success&&!reviewIssue?parsed.data:undefined;
  const stages=Object.entries(studioStages(state)).map(([name,stage])=>({name,...stage,status:!running&&stage.status==='running'?'interrupted':stage.status}));
  const complete=!running&&state.stages.bundle?.status==='complete'&&!!index&&index.incompleteStories.length===0;
  const publication=await optionalJSON(join(dir,'studio-publication.json'));
  return {id,sourceName:state.sourceName,bookId:state.config.bookId,sourceLanguage:state.config.sourceLanguage,running,complete,stages,
   revised:!!state.bundleRevision,
   stage:runPhase(studioStages(state),running),milestones:await milestones(dir,state,running,index),
   reviewBinding:complete?reviewBundleBinding(state.stages):undefined,bundle:index??null,bundleReviewIssue:reviewIssue,
   publication,log:running?'':await logTail(dir)};
 });

 registerOnboardingReview(api,completedIndex,runId,async({dir,state,index})=>{
  const {phase,editorialBinding,animation}=await reviewStages(dir,state,index);
  if(!editorialBinding)throw new HttpError(409,'Finish verifying the bundle before starting review.');
  return {phase,editorialBinding,animationState:animation?.state};
 },async run=>{await queueAnimation(run);});

 api.post('/onboarding/:id/animation',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  if(closing||animationStarts.has(id))throw new HttpError(409,'Animation is already being queued');
  animationStarts.add(id);
  try{
   const {dir}=await load(id);
   const queued=await lockReview(dir,async()=>queueAnimation(await completedIndex(id),true));
   if(!queued)throw new HttpError(409,'Approve the text and illustrations in Review Studio before generating animation, or check whether animation is complete.');
   if(await codexReady())await pickUpAnimation(id,dir,queued.base);
   return reply.code(202).send({id});
  }finally{animationStarts.delete(id);}
 });

 api.post('/onboarding/:id/resume',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {clip}=z.object({clip:clipId.optional()}).parse(req.body??{});
  const {dir,state}=await load(id);
  const job=await animationJob(dir);
  if(queuedEditorialAnimation(state,job))throw new HttpError(409,'Animation is already queued for this run');
  if(state.bundleRevision)throw new HttpError(409,'This run uses a verified bundle revision. Open Review Studio to review it.');
  if(clip&&!Object.values(state.stages).some(stage=>stage.pendingSunoDownloadIds?.includes(clip)||stage.downloadApproval?.clipId===clip)) {
   throw new HttpError(409,'This Suno clip is not waiting for approval');
  }
  if(!await codexReady())throw new HttpError(409,'Connect Codex in the studio before resuming onboarding');
  await start(id,dir,{approval:clip});
  return reply.code(202).send({id});
 });

 api.post('/onboarding/:id/stop',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const child=workers.get(id);
  if(!child?.pid)throw new HttpError(409,'This run has no active worker owned by the studio');
  try{process.kill(-child.pid,'SIGTERM');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')throw new HttpError(409,'The worker has already stopped');throw error;}
  return reply.code(202).send({id});
 });

 api.get('/onboarding/:id/asset',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {path,binding}=z.object({path:z.string().max(768),binding:artifact.shape.sha256.optional()}).parse(req.query);
  if(binding){
   const run=await completedIndex(id);
   if(reviewBundleBinding(run.state.stages)!==binding)throw new HttpError(409,'The verified bundle changed. Reload Review Studio.');
   return reply.type(contentTypes[extname(path)]).send(createReadStream((await run.verifiedFile(path)).file));
  }
  const {dir,state}=await load(id);
  const root=bundleRoot(dir,state);
  if(state.bundleRevision){
   const run=await completedIndex(id);
   return reply.type(contentTypes[extname(path)]).send(createReadStream((await run.verifiedFile(path)).file));
  }
  const index=bundleIndex.safeParse(await optionalJSON(join(root,'index.json')));
  if(!index.success||!bundleFiles(index.data).has(path))throw new HttpError(404,'This file is unavailable in the onboarding bundle');
  const reviewIssue=bundleReviewIssue(state);
  if(reviewIssue)throw new HttpError(409,reviewIssue);
  return reply.type(contentTypes[extname(path)]??'application/octet-stream').send(createReadStream(await bundleFile(dir,root,path)));
 });

 api.get('/onboarding/:id/bundle',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {paths}=await completeBundle(id);
  const zip=new yazl.ZipFile();
  for(const {path,file} of paths)zip.addFile(file,path,{compress:!['.png','.wav'].includes(extname(path))});
  zip.end();
  return reply.type('application/zip').header('Content-Disposition',`attachment; filename="${id}.zip"`).send(zip.outputStream);
 });

 api.post('/onboarding/:id/reader-preview',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {state,index}=await completedIndex(id,true);
  const input=publicationInput.omit({version:true}).partial().parse(req.body);
  const details={author:input.author??'Unknown author',version:1,title:input.title||
   (index.stories.length>1?basename(state.sourceName,extname(state.sourceName)).slice(0,160):undefined)};
  const revision=reviewBundleBinding(state.stages);
  const key=hash([id,revision,details]);
  const preview=readerPreviews.get(key)??{id,revision,package:buildReaderPreview(id,details,key)};
  readerPreviews.delete(key);
  readerPreviews.set(key,preview);
  while(readerPreviews.size>2)readerPreviews.delete(readerPreviews.keys().next().value!);
  try {
   const {book,illustrations}=await preview.package;
   if(reviewBundleBinding((await completedIndex(id,true)).state.stages)!==revision){
    throw new HttpError(409,'The verified bundle changed. Reload the reader preview.');
   }
   return reply.header('Cache-Control','no-store').send({book,key,
    illustrations:[...illustrations].map(([image,{group,label}])=>({image,group,label}))});
  } catch(error){
   if(readerPreviews.get(key)===preview)readerPreviews.delete(key);
   throw error;
  }
 });

 async function currentReaderPreview(id:string,key:string){
  const run=await completedIndex(id,true);
  const preview=readerPreviews.get(key);
  if(!preview||preview.id!==id||preview.revision!==reviewBundleBinding(run.state.stages)){
   throw new HttpError(409,'Reload the reader preview to load this book.');
  }
  return {...run,package:await preview.package};
 }

 api.get('/onboarding/:id/reader-preview-asset',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {key,path}=z.object({key:artifact.shape.sha256,path:z.string().max(768)}).parse(req.query);
  const run=await currentReaderPreview(id,key);
  const data=run.package.assets.get(path);
  const picture=run.package.illustrations.get(path);
  if(!data&&picture){
   const {file}=await run.verifiedFile(picture.source);
   return reply.header('Cache-Control','no-store').type(contentTypes['.png']).send(createReadStream(file));
  }
  if(!data)throw new HttpError(404,'This file is unavailable in the reader package.');
  return reply.header('Cache-Control','no-store').type(contentTypes[extname(path)]).send(data);
 });

 async function readerRemarkContext(id:string,selection:z.infer<typeof previewRemarkSelection>){
  const {dir,package:{book,audioHashes}}=await currentReaderPreview(id,selection.key);
  const base=book.editions[selection.language];
  if(!base||(selection.narrator!=='default'&&!base.narrations?.some(voice=>voice.id===selection.narrator))){
   throw new HttpError(404,'The selected narration is unavailable.');
  }
  const edition=narrationEdition(base,selection.narrator);
  // A new illustration or animation keeps the same recording and speech timings.
  const binding=hash([selection.language,selection.narrator,audioHashes.get(edition.audio),edition.duration,
   edition.passages.map(({id,words})=>[id,words])]);
  const path=join(dir,`studio-reader-remarks-${binding}.json`);
  return {dir,path,edition};
 }

 api.get('/onboarding/:id/reader-preview-remarks',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {path}=await readerRemarkContext(id,previewRemarkSelection.parse(req.query));
  return reply.header('Cache-Control','no-store').send({remarks:previewRemarks.parse(await optionalJSON(path)??[])});
 });

 api.post('/onboarding/:id/reader-preview-remarks',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {remark,...selection}=previewRemarkSelection.extend({remark:previewRemark}).parse(req.body);
  const {dir}=await load(id);
  return lockReview(dir,async()=>{
   const {path,edition}=await readerRemarkContext(id,selection);
   if(remark.atMs>edition.duration)throw new HttpError(400,'The playback position is outside this narration.');
   const remarks=previewRemarks.parse(await optionalJSON(path)??[]);
   if(!remarks.some(saved=>saved.id===remark.id)){
    const passage=edition.passages.findLast(item=>item.words[0].start<=remark.atMs)??edition.passages[0];
    remarks.push({...remark,passageId:passage.id});
    remarks.sort((a,b)=>a.atMs-b.atMs);
    await atomicJson(path,remarks);
   }
   return reply.header('Cache-Control','no-store').send({remarks});
  });
 });

 const readerPictureSelection=z.object({key:artifact.shape.sha256,image:z.string().max(768)});
 async function readerPicture(id:string,{key,image}:z.infer<typeof readerPictureSelection>){
  const run=await currentReaderPreview(id,key);
  const shown=run.package.illustrations.get(image);
  if(!shown)throw new HttpError(404,'This illustration is unavailable in the reader preview.');
  const {source:picture,story,section}=shown;
  const base=run.state.stages.bundle.output!.sha256;
  const plan=animationPlan.parse(await readJson((await run.verifiedFile(story.metadata)).file));
  const illustrationId=basename(picture,'.png').replace(/^\d+-/u,'');
  const moving=plan.sections[section-1]?.animation?.some(shot=>shot.illustrationId===illustrationId&&!shot.still&&
   (run.index.deferredAnimation||!shot.layers?.length))??false;
  const job=await pictureJobs(run.dir,base);
  return {run,job,picture,moving};
 }

 api.get('/onboarding/:id/reader-preview-illustration',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const {run,job,picture,moving}=await readerPicture(id,readerPictureSelection.parse(req.query));
  const completed=run.state.stages.animation?.output?.sha256===job.base;
  const state=completed?'done':pictureWorkers.get(id)===picture?'running':job.pictures[picture]??'waiting';
  return reply.header('Cache-Control','no-store').send({state,moving});
 });

 api.post('/onboarding/:id/reader-preview-illustration',async(req,reply)=>{
  const {id}=idParam.parse(req.params);
  const selection=readerPictureSelection.parse(req.body);
  const {dir}=await load(id);
  const result=await lockReview(dir,async()=>{
   const {run,job,picture,moving}=await readerPicture(id,selection);
   await run.verifiedFile(picture);
   const previous=job.pictures[picture];
   if(previous!=='queued'&&previous!=='done'){
    job.pictures[picture]=moving?'queued':'done';
    await atomicJson(join(dir,'studio-picture-animation.json'),job);
   }
   return {state:job.pictures[picture],moving};
  });
  if(result.state==='queued')void recoverAnimation().catch(error=>api.log.error(error));
  return reply.code(202).header('Cache-Control','no-store').send(result);
 });

 api.post('/onboarding/:id/publish',async(req,reply)=>{
  const details=publicationInput.parse(req.body);
  const {id}=idParam.parse(req.params);
  const {dir,state,index,paths,bundleHash}=await completeBundle(id);
  const {humanReview}=await reviewStages(dir,state,index);
  if(humanReview.state!=='done')throw new HttpError(409,'Complete final approval in Review Studio before staging this book.');
  if(process.env.PACKAGE_BUCKET)throw new HttpError(409,'This studio publishes to a local catalog. Use the deployment publication job for cloud storage.');
  await mkdir(packages,{recursive:true});
  const temporary=await mkdtemp(join(packages,'.onboarding-publication-'));
  try {
   const input=join(temporary,'book.bookpack');
   try{await packageOnboarding(index,paths,state.config,details,temporary,input);}
   catch(error){throw new HttpError(422,`Could not build the reader package: ${(error as Error).message.slice(0,400)}`);}
   const files=await readPackage(input);
   const book=validateContents(files);
   const result=await lockReview(dir,async()=>{
    const current=await completeBundle(id);
    if(current.bundleHash!==bundleHash||(await reviewStages(dir,current.state,current.index)).humanReview.state!=='done'){
     throw new HttpError(409,'The run or its human review changed during publication. Review the current bundle before publishing.');
    }
    const sha256=await fileHash(input),size=(await stat(input)).size;
    const object=`packages/${book.id}/v${book.version}/${sha256}.bookpack`;
    const output=join(packages,object);
    await mkdir(dirname(output),{recursive:true});
    try{await link(input,output);}
    catch(error){
     if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
     if(await fileHash(output)!==sha256)throw new HttpError(409,'A stored package failed its checksum. Restore it before publishing.');
    }
    const saved=await registerPublication(book,{object,sha256,size},files);
    await atomicJson(join(dir,'studio-publication.json'),{...saved,bundleHash});
    return saved;
   });
   return reply.code(201).send(result);
  } finally {await rm(temporary,{recursive:true,force:true});}
 });
}
