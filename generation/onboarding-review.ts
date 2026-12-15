import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {promisify} from 'node:util';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {atomicJson,hash,readJson} from '../shared/io.js';
import {HttpError} from './db.js';
import {bundleIndex,timeline} from './onboarding-package.js';

const exec=promisify(execFile);
const digest=z.string().regex(/^[a-f0-9]{64}$/u);
const takeSelection=z.object({language:z.string().regex(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u),persona:z.string().regex(/^[a-z0-9-]{1,96}$/u)});
const track=z.enum(['narration','sound','music','mix']);
const noteKind=z.enum(['Text','Illustration','Narration','Sound','Music','Mix']);
const timestamp=z.string().datetime();
const issue=z.object({id:z.uuid(),version:z.literal(1),clipId:digest,lang:z.string(),section:z.string(),kind:noteKind,
 note:z.string(),image:z.string().optional(),atMs:z.number().int().nonnegative().nullable(),status:z.enum(['open','dismissed']),created:timestamp});
const review=z.object({started:timestamp,accepted:timestamp.optional(),issues:z.array(issue)});
const reviews=z.record(z.string(),review);
type Reviews=z.infer<typeof reviews>;
const command=z.discriminatedUnion('action',[
 z.object({action:z.literal('start-review')}),
 z.object({action:z.literal('issue'),clipId:digest,kind:noteKind,note:z.string().trim().min(3).max(1800),
  image:z.string().max(768).optional(),atMs:z.number().int().nonnegative().nullable()}),
 z.object({action:z.enum(['accept','reopen-book'])}),
 z.object({action:z.literal('dismiss'),issueId:z.uuid()}),
]);
const takeKey=({language,persona}:z.infer<typeof takeSelection>)=>`${language}/${persona}`;
type Index=z.infer<typeof bundleIndex>;
type Stage={status:string;artifacts?:{path:string;sha256:string}[];output?:{path:string;sha256:string}};
type Completed={
 dir:string;index:Index;
 state:{sourceName:string;config:{bookId:string;sourceLanguage:string};stages:Record<string,Stage>};
 verifiedFile:(path:string)=>Promise<{file:string;sha256:string}>;
};
type ReviewPhase='editorial'|'animation'|'final';

export function reviewBundleBinding(stages:Record<string,Stage>){
 if(stages.bundle?.status!=='complete'||!stages.bundle.output?.sha256)return;
 const artefacts=Object.values(stages).filter(stage=>stage.status==='complete').flatMap(stage=>
  [...(stage.artifacts??[]),...(stage.output?[stage.output]:[])])
  .filter(({path})=>path.startsWith('bundle/')).map(({path,sha256})=>`${path}\0${sha256}`);
 return hash([...new Set(artefacts)].sort());
}

async function readReviews(dir:string,binding:string,editorial=false){
 const path=join(dir,`studio-${editorial?'editorial':'review'}-${binding}.json`);
 const entries:Reviews=await readJson(path).then(data=>reviews.parse(data)).catch(error=>{
  if((error as NodeJS.ErrnoException).code==='ENOENT')return {};
  throw error;
 });
 return {path,entries};
}

export async function lockReview<T>(dir:string,operation:()=>Promise<T>){
 const holder=spawn('flock',['-n','-E','75',join(dir,'studio-review.lock'),'sh','-c','printf ready; cat >/dev/null'],
  {stdio:['pipe','pipe','ignore']});
 holder.stdin.on('error',()=>{});
 const closed=new Promise<void>(resolve=>holder.once('close',()=>resolve()));
 const acquired=new Promise<void>((resolve,reject)=>{
  holder.stdout.once('data',()=>resolve());
  holder.once('error',reject);
  holder.once('close',code=>reject(code===75
   ?new HttpError(409,'Another review change is being saved. Try again.')
   :new Error('Could not lock the review record.')));
 });
 try{await acquired;return await operation();}
 finally{holder.stdin.end();await closed;}
}

export async function humanReviewMilestone(dir:string,takes:z.infer<typeof takeSelection>[],stages:Record<string,Stage>,editorial?:{binding?:string}){
 const binding=editorial?editorial.binding:reviewBundleBinding(stages);
 const entries:Reviews=binding?(await readReviews(dir,binding,!!editorial)).entries:{};
 const languages=[...new Set(takes.map(take=>take.language))].map(language=>{
  const reviewState=(record:Reviews[string]|undefined)=>record?.accepted?'done':record?.issues.some(issue=>issue.status==='open')
    ?'blocked':record?'running':'waiting';
  const narrations=editorial?[]:takes.filter(take=>take.language===language).map(take=>
   ({persona:take.persona,state:reviewState(entries[takeKey(take)])}));
  const state=editorial?reviewState(entries[language]):narrations.every(take=>take.state==='done')?'done':narrations.some(take=>take.state==='blocked')?'blocked':
   narrations.some(take=>take.state!=='waiting')?'running':'waiting';
  return {language,state,narrations};
 });
 const done=languages.filter(item=>item.state==='done').length;
 const state=languages.length&&done===languages.length?'done':languages.some(item=>item.state==='blocked')?'blocked':
  languages.some(item=>item.state==='running'||item.state==='done')?'running':'waiting';
 return {state,languages,detail:!binding?'Available after the bundle is verified.':languages.length
  ?`${done} of ${languages.length} languages approved${editorial?' for text and illustrations':''} in Review Studio.`:'This bundle has no verified text to review.'};
}

export function availableReviewTakes(index:Index){
 const first=index.stories[0]?.narrations??[];
 return first.map(take=>takeSelection.parse(take)).filter(take=>index.stories.every(story=>
  story.narrations?.some(item=>takeKey(item)===takeKey(take))));
}

async function reviewClips(run:Completed,take:z.infer<typeof takeSelection>){
 const clips=[];
 for(const [storyNumber,story] of run.index.stories.entries()){
  const media=story.narrations?.find(item=>takeKey(item)===takeKey(take));
  if(!media)throw new HttpError(409,'This narration is missing from a story in the bundle.');
  const times=timeline.parse(JSON.parse(await readFile((await run.verifiedFile(media.timeline)).file,'utf8')));
  const pictures=new Set([...(story.illustrations??[]),...(story.motionAssets??[])]);
  const scenes=(times.scenes??[]).map(scene=>({...scene,layers:undefined,background:undefined,stillAfter:undefined,section:undefined}));
  const shots=times.animation??[];
  for(const scene of [...scenes,...shots]){
   if(scene.endMs<=scene.startMs||scene.endMs>times.durationMs||!pictures.has(scene.illustration)||
      (scene.background&&!pictures.has(scene.background))||(scene.stillAfter&&!pictures.has(scene.stillAfter))||scene.layers?.some(layer=>
       !scene.background||!pictures.has(layer.image)||layer.startMs<scene.startMs||layer.endMs>scene.endMs)){
    throw new HttpError(409,'The bundle has an invalid verified visual cue.');
   }
  }
  for(const passage of times.passages){
   if(passage.startMs>=passage.endMs||passage.endMs>times.durationMs)throw new HttpError(409,'This passage has invalid verified timings.');
   const id=hash([story.id,passage.section,passage.passage,passage.clipId]);
   const label=`${run.index.stories.length>1?`Story ${storyNumber+1} · `:''}Section ${passage.section} · Passage ${passage.passage}`;
   const image=story.illustrations?.find(path=>basename(path).startsWith(String(passage.section).padStart(4,'0')+'-'));
   const durationMs=passage.endMs-passage.startMs;
   const cuesFor=(kind:'sound'|'music')=>times[kind]
    .filter(cue=>cue.startMs<passage.endMs&&cue.endMs>passage.startMs)
    .map(cue=>({...cue,kind,startMs:Math.max(cue.startMs-passage.startMs,0),
     endMs:Math.min(cue.endMs,passage.endMs)-passage.startMs}));
   const soundCues=cuesFor('sound'),musicCues=cuesFor('music');
   const sound=soundCues.length>0,music=musicCues.length>0;
   const cues=[...soundCues,...musicCues].sort((a,b)=>a.startMs-b.startMs);
   const visuals=[...scenes,...shots.filter(shot=>shot.section===passage.section)]
    .filter(scene=>scene.startMs<passage.endMs)
    .sort((a,b)=>a.startMs-b.startMs);
   // A shot holds its last state until the next spoken visual change.
   const first=visuals.findLastIndex(scene=>scene.startMs<=passage.startMs);
   const visible=visuals.slice(Math.max(0,first)).map(scene=>({
    startMs:scene.startMs-passage.startMs,image:scene.illustration,background:scene.background,stillAfter:scene.stillAfter,
    layers:scene.layers?.map(layer=>({...layer,startMs:layer.startMs-passage.startMs,endMs:layer.endMs-passage.startMs})),
   }));
   clips.push({startMs:passage.startMs,media,story:story.id,section:passage.section,
    clip:{id,label,lang:take.language,voice:take.persona,text:passage.script,durationMs,cues,visuals:visible,
     narration:'narration',...(sound?{sound:'sound'}:{}),...(music?{music:'music'}:{}),
     ...(sound||music?{mix:'mix'}:{}),...(image?{image}:{}),}});
  }
 }
 return clips;
}

export function registerOnboardingReview<T extends Completed>(api:FastifyInstance,load:(id:string)=>Promise<T>,runId:z.ZodType<string>,
 reviewPhase:(run:T)=>Promise<{phase:ReviewPhase;editorialBinding:string;animationState?:string}>,
 onEditorialApproved:(run:T)=>Promise<void>){
 const params=z.object({id:runId});
 async function context(id:string,requested?:z.infer<typeof takeSelection>){
  const run=await load(id);
  const {phase,editorialBinding,animationState}=await reviewPhase(run);
  const editorial=phase!=='final';
  const binding=editorial?hash(['editorial',editorialBinding]):reviewBundleBinding(run.state.stages);
  if(!binding)throw new HttpError(409,'Finish verifying the bundle before starting human review.');
  const available=availableReviewTakes(run.index);
  const takes=editorial?available.filter((take,i)=>available.findIndex(item=>item.language===take.language)===i):available;
  const take=requested??takes.find(item=>item.language===run.state.config.sourceLanguage)??takes[0];
  if(!take||!takes.some(item=>takeKey(item)===takeKey(take)))throw new HttpError(404,'This edition is unavailable for review.');
  const pictures=editorial?run.index.stories.flatMap(story=>(story.illustrations??[]).map(path=>({
   path,story:story.id,section:Number.parseInt(basename(path),10),
   label:[story.title,basename(path,'.png').replace(/^\d+-/u,'').replaceAll('-',' ')].join(' · '),
  }))):[];
  return {run,binding,takes,take,phase,editorial,animationState,pictures,key:editorial?take.language:takeKey(take),
   clips:await reviewClips(run,take),...await readReviews(run.dir,editorial?editorialBinding:binding,editorial)};
 }
 function view(data:Awaited<ReturnType<typeof context>>){
  const {run,clips,take,takes,binding,entries,phase,editorial,animationState,pictures}=data;
  const entry=entries[data.key];
  const narration={lang:take.language,voice:take.persona};
  const book={id:run.state.config.bookId,title:run.index.stories[0].title,prepared:true,status:entry?.accepted?'Accepted':entry?'In review':'Ready for review'};
  const created=entry?.started??'1970-01-01T00:00:00.000Z';
  return {book,take,takes,binding,assetBinding:reviewBundleBinding(run.state.stages),phase,animationState,pictures,speech:false,review:{issues:entry?.issues??[],
   narration:entry?narration:undefined,accepted:entry?.accepted?{version:1,at:entry.accepted,narration}:undefined,
   versions:[{number:1,created,summary:'Verified onboarding bundle',generator:'Book onboarding',complete:true,
    clips:clips.map(({clip,story,section})=>editorial?{id:clip.id,label:clip.label,lang:clip.lang,voice:clip.voice,text:clip.text,
     image:clip.image,pictures:pictures.filter(picture=>picture.story===story&&picture.section===section).map(picture=>picture.path)}
     :clip)}]}};
 }
 api.get('/onboarding/:id/review',async req=>{
  const {id}=params.parse(req.params);
  const query=Object.keys(req.query as object).length?takeSelection.parse(req.query):undefined;
  return view(await context(id,query));
 });
 api.post('/onboarding/:id/review',async req=>{
  const {id}=params.parse(req.params);
  const {take,binding,change}=z.object({take:takeSelection,binding:digest,change:command}).parse(req.body);
  const {dir}=await load(id);
  return lockReview(dir,async()=>{
   const data=await context(id,take);
   if(data.binding!==binding)throw new HttpError(409,'The verified bundle changed. Reload Review Studio to review the latest bundle.');
   if(data.phase==='animation')throw new HttpError(409,'Text and illustrations are approved. Final approval opens after animation.');
   const {key,editorial}=data,now=new Date().toISOString();
   const entry:z.infer<typeof review>=data.entries[key]??{started:now,issues:[]};
   if(entry.accepted&&change.action!=='reopen-book'&&change.action!=='accept')throw new HttpError(409,'Reopen this review before making changes.');
   switch(change.action){
    case 'issue': {
     const clip=data.clips.find(item=>item.clip.id===change.clipId)?.clip;
     if(!clip)throw new HttpError(404,'Select a passage from the current narration.');
     if(editorial&&(change.atMs!==null||!['Text','Illustration'].includes(change.kind)))throw new HttpError(409,'Review only text and illustrations at this stage.');
     const picture=change.kind==='Illustration'?data.pictures.find(item=>item.path===change.image):undefined;
     if((change.kind==='Illustration'&&!picture)||(change.image&&!picture))throw new HttpError(400,'Select an illustration from this bundle.');
     if(change.atMs!==null&&change.atMs>clip.durationMs)throw new HttpError(400,'The playback point is outside this passage.');
     entry.issues.push({id:randomUUID(),version:1,clipId:clip.id,lang:clip.lang,section:clip.label,
      kind:change.kind,note:change.note,image:picture?.path,atMs:change.atMs,status:'open',created:now});
     break;
    }
    case 'dismiss': {
     const note=entry.issues.find(note=>note.id===change.issueId);
     if(!note)throw new HttpError(404,'Review issue not found.');
     note.status='dismissed';
     break;
    }
    case 'accept':
     if(!data.entries[key]||entry.issues.some(note=>note.status==='open')){
      throw new HttpError(409,editorial?'Start the review and clear open text and illustration issues before approving.':
       'Start the review and clear open issues before accepting this narration.');
     }
     if(editorial)await Promise.all(data.pictures.map(picture=>data.run.verifiedFile(picture.path)));
     entry.accepted??=now;
     break;
    case 'reopen-book':
     if(!entry.accepted)throw new HttpError(409,'This narration is already open for review.');
     delete entry.accepted;
     break;
   }
   data.entries[key]=entry;
   if(reviewBundleBinding((await load(id)).state.stages)!==reviewBundleBinding(data.run.state.stages))throw new HttpError(409,'The verified bundle changed. Reload Review Studio.');
   await atomicJson(data.path,data.entries);
   if(editorial&&change.action==='accept')await onEditorialApproved(data.run);
   return view(data);
  });
 });
 api.get('/onboarding/:id/review-audio',async(req,reply)=>{
  const {id}=params.parse(req.params);
  const query=takeSelection.extend({binding:digest,clipId:digest,track}).parse(req.query);
  const data=await context(id,query);
  if(data.editorial)throw new HttpError(409,'Audio is available during final approval.');
  if(data.binding!==query.binding)throw new HttpError(409,'The verified bundle changed. Reload Review Studio.');
  const item=data.clips.find(item=>item.clip.id===query.clipId);
  if(!item||!item.clip[query.track])throw new HttpError(404,'This track is unavailable for the selected passage.');
  const keys=query.track==='mix'?(['narration','sound','music'] as const).filter(key=>item.clip[key]):[query.track];
  const files=await Promise.all(keys.map(key=>data.run.verifiedFile(item.media[key])));
  const range=['-ss',(item.startMs/1000).toFixed(3)];
  // A streamed MP3 has no seek table. A constant bitrate keeps the browser's
  // duration and seek positions close to the verified passage, even on sparse stems.
  const {stdout}=await exec('ffmpeg',['-nostdin','-v','error',...files.flatMap(({file})=>[...range,'-i',file]),
   ...(files.length>1?['-filter_complex',`amix=inputs=${files.length}:duration=first:normalize=0,alimiter=limit=0.95:level=false:latency=true`]:[]),
   '-t',(item.clip.durationMs/1000).toFixed(3),'-c:a','libmp3lame','-b:a','96k','-f','mp3','pipe:1'],
   {encoding:'buffer',maxBuffer:16*1024*1024,timeout:90_000});
  return reply.type('audio/mpeg').send(stdout);
 });
}
