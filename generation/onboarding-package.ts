import {execFile} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';
import {language,normalized,visualAtmosphere,visualCamera,visualLayer,type Book,type Edition,type Visual,type Word} from '../shared/book.js';
import {hash} from '../shared/io.js';
import {pack} from './pack.js';
import {wav} from './narration.js';

const exec=promisify(execFile);
const rate=24000;
const pcmLimit=200*1024*1024;
const positive=z.number().int().positive();
const nonnegative=z.number().int().nonnegative();
const timing=z.object({start:nonnegative,end:positive,startMs:nonnegative,endMs:nonnegative})
 .refine(point=>point.end>point.start&&point.endMs>=point.startMs);
const renderCue=z.object({id:z.string(),startMs:nonnegative,endMs:positive,gainDb:z.number(),speechRelative:z.boolean().optional()})
 .refine(cue=>cue.endMs>cue.startMs);
export const timeline=z.object({durationMs:positive,sound:z.array(renderCue),music:z.array(renderCue),
 narrationSha256:z.string().regex(/^[a-f0-9]{64}$/u).optional(),
 scenes:z.array(z.object({id:z.string(),startMs:nonnegative,endMs:positive,illustration:z.string(),silence:z.boolean(),
  camera:visualCamera.optional(),atmosphere:visualAtmosphere.optional()})).optional(),
 animation:z.array(z.object({id:z.string(),section:positive,passage:positive,startMs:nonnegative,endMs:positive,
  illustration:z.string(),clipId:z.uuid(),background:z.string().optional(),stillAfter:z.string().optional(),
  layers:z.array(visualLayer).optional(),camera:visualCamera.optional(),atmosphere:visualAtmosphere.optional(),
 })).optional(),
 passages:z.array(z.object({section:positive,passage:positive,startMs:nonnegative,endMs:positive,
  clipId:z.uuid(),script:z.string().min(1),timings:z.array(timing).min(1),
 })).min(1),
});
const production=z.object({sourceSections:z.array(z.object({
 source:z.object({location:z.string()}),passages:z.array(z.string().min(1)).min(1),
})).min(1)});
export const bundleIndex=z.object({source:z.string(),sourceManifest:z.string(),audioReview:z.string(),
 deferredAnimation:z.boolean().optional(),
 incompleteStories:z.array(z.string()),stories:z.array(z.object({id:z.string(),title:z.string(),source:z.string(),metadata:z.string(),
  illustrations:z.array(z.string()).nullable(),motionAssets:z.array(z.string()).optional(),cueAssets:z.array(z.string()).nullable(),narrations:z.array(z.object({
   language:z.string(),persona:z.string(),narration:z.string(),sound:z.string(),music:z.string(),timeline:z.string(),
  })).nullable(),
 }))});
export const publicationInput=z.object({
 author:z.string().trim().min(1).max(160),version:positive.max(2147483647),
 title:z.string().trim().max(160).optional(),
});
type Index=z.infer<typeof bundleIndex>;
type Take=NonNullable<Index['stories'][number]['narrations']>[number];
type Timeline=z.infer<typeof timeline>;
type TimelinePassage=Timeline['passages'][number];
type Asset={path:string;file:string;sha256:string};
type Language=z.infer<typeof language>;

export function sectionIllustration(story:Index['stories'][number],section:number){
 return story.illustrations?.find(path=>basename(path).startsWith(String(section).padStart(4,'0')+'-'));
}

function timedWords(passage:TimelinePassage,id:string,offset:number):Word[]{
 const tokens:{text:string;start:number;end:number}[]=[];
 let pending='',byteIndex=0,characterIndex=0;
 // Alignment offsets count UTF-8 bytes. Reader highlights use whitespace-delimited
 // words, with standalone punctuation displayed alongside the closest spoken word.
 for(const match of passage.script.matchAll(/\S+/gu)){
  const text=match[0];
  byteIndex+=Buffer.byteLength(passage.script.slice(characterIndex,match.index));
  const end=byteIndex+Buffer.byteLength(text);
  if(normalized(text).length===0){
   const previous=tokens.at(-1);
   if(previous)previous.text+=' '+text;
   else pending+=text+' ';
  }else{
   tokens.push({text:pending+text,start:byteIndex,end});
   pending='';
  }
  byteIndex=end;characterIndex=match.index+text.length;
 }
 if(!tokens.length)throw new Error('A passage has no timed words');
 let index=0,previousEnd=0;
 return tokens.map((token,i)=>{
  while(index<passage.timings.length&&passage.timings[index].end<=token.start)index++;
  let first=Infinity,last=0;
  for(let point=index;point<passage.timings.length&&passage.timings[point].start<token.end;point++){
   const {startMs,endMs}=passage.timings[point];
   first=Math.min(first,startMs);last=Math.max(last,endMs);
  }
  // The aligner can mark a very short word as a point. Give that point one
  // millisecond of the reader clock while preserving the verified boundary.
  const start=Math.max(first,previousEnd),end=Math.max(last,start+1);
  if(!Number.isFinite(first)||end>passage.endMs-passage.startMs)throw new Error('Verified speech timings do not cover every reader word');
  previousEnd=end;
  return {id:`${id}-w${i+1}`,text:token.text,start:offset+passage.startMs+start,end:offset+passage.startMs+end};
 });
}

function heading(story:Index['stories'][number],original:string,translated:string){
 const paragraph=original.split(/\n\s*\n/u)[0].trim();
 const translatedHeading=translated.split(/\n\s*\n/u);
 return normalized(paragraph).join(' ')===normalized(story.title).join(' ')&&translatedHeading.length>1
  ?translatedHeading[0].trim():story.title;
}

export async function packageOnboarding(index:Index,assets:Asset[],config:{bookId:string;sourceLanguage:string},
 input:z.infer<typeof publicationInput>,temporary:string,out:string){
 const sourceLanguage=language.parse(config.sourceLanguage);
 const folder=join(temporary,'reader');
 const plan=new Map(assets.map(asset=>[asset.path,asset]));
 const asset=(path:string)=>{
  const result=plan.get(path);
  if(!result)throw new Error('Missing verified bundle asset: '+path);
  return result;
 };
 const bytes=async(path:string)=>{
  const verified=asset(path),data=await readFile(verified.file);
  if(hash(data)!==verified.sha256)throw new Error('Bundle changed during packaging');
  return data;
 };
 const json=async(path:string)=>JSON.parse((await bytes(path)).toString('utf8')) as unknown;
 const write=async(path:string,data:Buffer|string)=>{
  const file=join(folder,path);
  await mkdir(dirname(file),{recursive:true});
  await writeFile(file,data);
 };
 if(!index.stories.length||index.incompleteStories.length)throw new Error('All stories must finish before publication');
 if(index.stories.length>1&&!input.title)throw new Error('Enter a title for the collection');
 const collections=await Promise.all(index.stories.map(async(story,i)=>{
  const metadata=production.parse(await json(story.metadata));
  const passages=metadata.sourceSections.flatMap((section,s)=>section.passages.map((text,p)=>({
   id:`story-${i+1}-section-${s+1}-passage-${p+1}`,
   section:s+1,passage:p+1,text,title:section.source.location,
  })));
  const takes=story.narrations??[];
  return {story,passages,takes};
 }));
 const combinations=collections[0].takes.map(take=>({lang:language.parse(take.language),persona:take.persona}));
 if(!combinations.some(take=>take.lang===sourceLanguage))throw new Error('Add a verified narration in the manuscript language to publish');
 const scenes:Book['scenes']=[];
 const illustrations=new Map<string,string>();
 for(const [storyIndex,{story,passages}] of collections.entries()){
  for(const image of story.illustrations??[]){
   const match=/^(\d+)-([a-z0-9-]+)\.png$/u.exec(basename(image));
   if(!match)continue;
   const section=Number(match[1]),stem=`art/story-${storyIndex+1}-section-${section}`;
   illustrations.set(image,image===sectionIllustration(story,section)?stem+'.png':`${stem}-${match[2]}.png`);
  }
  const artwork=new Map<number,string>();
  for(const passage of passages){
   const {section,id}=passage;
   if(!artwork.has(section)){
    const image=sectionIllustration(story,section);
    if(!image)throw new Error(`Missing illustration for ${story.title}, section ${section}`);
    const target=illustrations.get(image)??`art/story-${storyIndex+1}-section-${section}.png`;
    await write(target,await bytes(image));
    artwork.set(section,target);
   }
   scenes.push({id,title:passage.title||story.title,background:artwork.get(section)!,layers:[]});
  }
 }
 const visualAssets=new Map<string,string>();
 async function visualAsset(path:string){
  let target=visualAssets.get(path);
  if(!target){
   target=illustrations.get(path)??`art/motion-${visualAssets.size+1}.png`;
   await write(target,await bytes(path));
   visualAssets.set(path,target);
  }
  return target;
 }
 const book:Book={formatVersion:2,id:config.bookId,version:input.version,author:input.author,sourceLanguage,
  cover:scenes[0].background,scenes,beats:[],editions:{}};
 const evidence:Partial<Record<Language,Proof&{narrations:Record<string,Proof>}>>={};
 let budget=pcmLimit;
 for(const {lang,persona} of combinations){
  const edition=book.editions[lang];
  const id='voice-'+(edition?.narrations?.length??0);
  const audio=`audio/${lang}-${edition?id:'default'}.wav`;
  const passages:Edition['passages']=[];
  const chunks:Buffer[]=[];
  const visuals:Visual[]=[];
  const clips:string[]=[];
  let offset=0,title=input.title||'';
  for(const {story,passages:original,takes} of collections){
   const take=takes.find(take=>take.language===lang&&take.persona===persona);
   if(!take)throw new Error(`Missing ${lang} / ${persona} for ${story.title}`);
   const times=timeline.parse(await json(take.timeline));
   for(const shot of [...(times.scenes??[]),...(times.animation??[])].sort((a,b)=>a.startMs-b.startMs)){
    const endMs=Math.min(shot.endMs,times.durationMs);
    if(endMs<=shot.startMs)throw new Error('A reader visual falls outside its narration');
    const visual:Visual={id:shot.id,startMs:offset+shot.startMs,endMs:offset+endMs,image:await visualAsset(shot.illustration)};
    if(shot.camera)visual.camera=shot.camera;
    if(shot.atmosphere)visual.atmosphere=shot.atmosphere;
    if('clipId' in shot){
     if(shot.background)visual.background=await visualAsset(shot.background);
     if(shot.stillAfter)visual.stillAfter=await visualAsset(shot.stillAfter);
     if(shot.layers?.length){
      visual.layers=[];
      for(const layer of shot.layers)visual.layers.push({...layer,image:await visualAsset(layer.image),
       startMs:offset+layer.startMs,endMs:offset+layer.endMs});
     }
    }
    // A motion shot supersedes the establishing composition at the same cue.
    if(visuals.at(-1)?.startMs===visual.startMs)visuals.pop();
    visuals.push(visual);
   }
   const first=times.passages[0];
   const storyHeading=heading(story,original[0].text,first.script);
   title ||= storyHeading;
   if(times.passages.length!==original.length)throw new Error('Narration passage layout differs from the manuscript');
   let previous=0;
   for(const [i,passage] of times.passages.entries()){
    const source=original[i];
    if(source.section!==passage.section||source.passage!==passage.passage||
     passage.startMs<previous||passage.endMs>times.durationMs||passage.endMs<=passage.startMs){
     throw new Error('Narration passage layout differs from the manuscript');
    }
    if(lang===sourceLanguage&&normalized(source.text).join(' ')!==normalized(passage.script).join(' ')){
     throw new Error('Source narration differs from the manuscript');
    }
    passages.push({id:source.id,sceneId:source.id,title:source.title===story.title?storyHeading:source.title||storyHeading,
     text:passage.script,words:timedWords(passage,source.id,offset)});
    clips.push(passage.clipId);previous=passage.endMs;
   }
   const expected=times.durationMs*rate*2/1000;
   if(expected>budget)throw new Error('Reader audio exceeds the 200 MB reader package limit');
   const tracks=[take.narration];
   if(times.sound.length)tracks.push(take.sound);
   if(times.music.length)tracks.push(take.music);
   const {stdout}=await exec('ffmpeg',['-nostdin','-v','error',...tracks.flatMap(path=>['-i',asset(path).file]),
    ...(tracks.length>1?['-filter_complex',`amix=inputs=${tracks.length}:duration=first:normalize=0,alimiter=limit=0.95:level=false:latency=true`]:[]),
    '-ar',String(rate),'-ac','1','-f','s16le','pipe:1'],
    {encoding:'buffer',maxBuffer:expected+rate*2,timeout:120000});
   if(Math.abs(stdout.length-expected)>rate*2/1000*20)throw new Error('Rendered audio differs from the verified duration');
   const chunk=Buffer.alloc(expected);stdout.copy(chunk);
   chunks.push(chunk);budget-=chunk.length;offset+=times.durationMs;
  }
  const mixed=wav(Buffer.concat(chunks),rate,1);
  await write(audio,mixed);
  if(visuals.length)(book.visuals??={})[audio]=visuals;
  const speech={audio,duration:offset,alignment:'whisper',transcriptVerified:true} as const;
  const proof={transcript:passages.map(p=>p.text).join(' '),audioSha256:hash(mixed),clips};
  if(edition){
   if(edition.passages.some((passage,i)=>passage.text!==passages[i].text)){
    throw new Error(`Narrators for ${lang} must use the same script`);
   }
   (edition.narrations??=[]).push({...speech,id,title:persona,words:passages.flatMap(p=>p.words.map(({id,start,end})=>({id,start,end})))});
   evidence[lang]!.narrations[id]=proof;
  }else{
   book.editions[lang]={language:lang,title,narrator:persona,...speech,passages,cues:[]};
   evidence[lang]={...proof,narrations:{}};
  }
 }
 await write('book.json',JSON.stringify(book));
 await write('source.json',JSON.stringify({language:sourceLanguage,passages:collections.flatMap(story=>story.passages),
  manuscript:(await bytes(index.source)).toString('utf8'),provenance:await json(index.sourceManifest)}));
 await write('narration.json',JSON.stringify({editions:evidence}));
 return pack(folder,out);
}
type Proof={transcript:string;audioSha256:string;clips:string[]};
