import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';

export type Checkpoint = {
 status:string;
 error?:string;
 findings?:string[];
 pendingSunoDownloadIds?:string[];
 downloadApproval?:{clipId:string;reason?:string};
};
type Configuration = {
 sourceLanguage:string;
 narrations?:{language:string;persona:string}[];
};
type BundleRevision = {directory:string;artifacts:readonly {path:string}[]};
type Milestone = {state:'done'|'running'|'blocked'|'approval'|'waiting'|'queued'|'skipped';detail?:string;findings?:string[]};

const storyMap=z.object({stories:z.array(z.object({id:z.string().regex(/^[a-z0-9-]+$/)})).min(1)});
const asset=z.object({id:z.string()});
const production=z.object({sections:z.array(z.object({
 illustrations:z.array(asset).nullish(),
 cues:z.array(asset.extend({kind:z.enum(['sound','music'])})).nullish(),
}))});

async function readRecord<T>(dir:string,path:string,schema:z.ZodType<T>){
 // A checkpoint may have been replaced between reading the manifest and its output.
 const bytes=await readFile(join(dir,path),'utf8').catch(()=>undefined);
 if(!bytes)return undefined;
 try{
  const parsed=schema.safeParse(JSON.parse(bytes));
  return parsed.success?parsed.data:undefined;
 }catch{return undefined;}
}

function isBlocked(stage:Checkpoint|undefined,running:boolean){
 return !!stage&&(['blocked','failed','interrupted'].includes(stage.status)||(!running&&stage.status==='running'));
}

function planFindings(stages:Record<string,Checkpoint>,approvalKey:string){
 const approval=stages[approvalKey];
 if(approval.findings?.length)return approval.findings;
 // Older runs reported rejection on the approval checkpoint and kept findings on the reviews.
 if(!approval.error?.startsWith('metadata rejected after review of '))return [];
 const prefix=approvalKey.replace(/approval$/,'revision-');
 const reviews=Object.entries(stages).flatMap(([key,stage])=>{
  if(stage.status!=='complete'||!key.startsWith(prefix))return [];
  const match=/^(\d+)\/review-(\d+)$/.exec(key.slice(prefix.length));
  return match?[{revision:Number(match[1]),section:Number(match[2]),findings:stage.findings??[]}]:[];
 }).sort((a,b)=>b.revision-a.revision||a.section-b.section);
 return reviews.filter(review=>review.revision===reviews[0]?.revision).flatMap(review=>review.findings);
}

export function runPhase(stages:Record<string,Checkpoint>,running:boolean){
 if(running)return 'running';
 if(stages.bundle?.status==='complete')return 'review';
 if(Object.values(stages).some(stage=>stage.pendingSunoDownloadIds?.length||stage.downloadApproval))return 'awaiting-approval';
 if(Object.values(stages).some(stage=>isBlocked(stage,running)))return 'blocked';
 return 'queued';
}

export async function onboardingMilestones(dir:string,config:Configuration,stages:Record<string,Checkpoint>,
 running:boolean,revision?:BundleRevision){
 const directory=revision?.directory??join(dir,'bundle');
 const verified=revision&&Object.fromEntries(revision.artifacts.map(({path})=>[path,{status:'complete'}]));
 const manifest=stages['source-manifest'];
 const layout=manifest?.status==='complete'?await readRecord(directory,'source-manifest.json',storyMap):undefined;
 const stories=layout?.stories??[];
 const planKeys=stories.map(({id})=>`${id}/metadata/approval`);
 const plans=await Promise.all(stories.map(({id},index)=>stages[planKeys[index]]?.status==='complete'
  ?readRecord(directory,`stories/${id}/production.json`,production):undefined));
 const plansKnown=stories.length>0&&plans.every(Boolean);
 const media={art:[] as string[],effects:[] as string[],music:[] as string[]};
 const voice:string[]=[],mix:string[]=[];
 const takes=config.narrations??[];
 for(const [index,{id}] of stories.entries()){
  for(const [sectionNumber,section] of (plans[index]?.sections??[]).entries()){
   const number=String(sectionNumber+1).padStart(4,'0');
   const prefix=`${id}/media/section-${number}`;
   const story=`bundle/stories/${id}`;
   for(const image of section.illustrations??[]){
    media.art.push(revision?`${story}/illustrations/${number}-${image.id}.png`:`${prefix}/image-${image.id}`);
   }
   for(const cue of section.cues??[]){
    const key=`${cue.kind}-${cue.id}`;
    media[cue.kind==='sound'?'effects':'music'].push(revision?`${story}/assets/${number}-${key}.wav`:`${prefix}/${key}`);
   }
  }
  for(const {language,persona} of takes){
   const prefix=`${id}/narration/${language}/${persona}`;
   voice.push(`${prefix}/assembled`);
   mix.push(`${prefix}/timed-tracks`);
  }
 }
 const keys=Object.keys(stages);
 const family=(pattern:RegExp)=>keys.filter(key=>pattern.test(key));
 function status(expected:string[],observed:string[],known:boolean,completeDetail:string,
  records:Record<string,Checkpoint>=stages):Milestone{
  const details=[...new Set([...expected,...observed])].map(key=>records[key]).filter(Boolean);
  const done=expected.filter(key=>records[key]?.status==='complete').length;
  if(known&&expected.length===0)return {state:'skipped',detail:'The approved production plan requires no work here.'};
  if(known&&done===expected.length)return {state:'done',detail:completeDetail};
  const approval=details.find(stage=>stage.downloadApproval||stage.pendingSunoDownloadIds?.length);
  if(approval&&!running)return {state:'approval',detail:approval.downloadApproval?.reason??'A Suno take is ready to review before download.'};
  const issue=details.find(stage=>isBlocked(stage,running));
  if(issue)return {state:'blocked',detail:(issue.error??issue.findings?.[0]??'Resume the run to continue this checkpoint.').slice(0,420)};
  if(running&&details.some(stage=>stage.status==='running'))return {state:'running',
   detail:known&&expected.length>1?`${done} of ${expected.length} checkpoints completed.`:undefined};
  return {state:'waiting',detail:done?`${done} checkpoints completed so far.`:undefined};
 }
 function mediaStatus(expected:string[],pattern:RegExp,detail:string){
  return status(expected,revision?[]:family(pattern),plansKnown,detail,verified);
 }
 const extract=status(['extract'],[],true,'Source text extracted.');
 if(extract.state==='waiting'&&runPhase(stages,running)==='queued')extract.state='queued';
 const planStages=family(/\/metadata\/approval$/);
 const plan=status(planKeys,planStages,stories.length>0,'Production plans approved for all stories.');
 if(plan.state==='blocked'){
  const approvalKey=[...planKeys,...planStages].find(key=>isBlocked(stages[key],running));
  if(approvalKey){
   const findings=planFindings(stages,approvalKey);
   if(findings.length)plan.findings=findings;
  }
 }
 const translation=takes.length>0&&takes.every(take=>take.language===config.sourceLanguage)
  ?{state:'skipped' as const,detail:'Only source-language narration was requested.'}
  :plan.state==='done'?{state:'done' as const,detail:'Requested translations approved for all stories.'}
   :{state:'waiting' as const,detail:'Translation is checked during production plan approval.'};
 return {
  extract,sections:status(['source-manifest'],[],true,'Story boundaries and sections recorded.'),
  plan,translation,
  art:mediaStatus(media.art,/\/media\/section-\d+\/image-/,'All planned illustrations checked.'),
  voice:status(voice,family(/\/narration\/.+\/(?:assembled|section-\d+-passage-\d+)$/),stories.length>0&&takes.length>0,'All configured narrations assembled.'),
  effects:mediaStatus(media.effects,/\/media\/section-\d+\/sound-/,'All planned sound effects checked.'),
  music:mediaStatus(media.music,/\/media\/section-\d+\/music-/,'All planned background music checked.'),
  mix:status(mix,family(/\/narration\/.+\/timed-tracks$/),stories.length>0&&takes.length>0,'Audio timing and mix verified for all takes.'),
  bundle:status(['bundle'],[],true,'Bundle ready for editorial review.'),
 };
}
