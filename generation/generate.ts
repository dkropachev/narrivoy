import {z} from 'zod';
import {resolve,join} from 'node:path';
import {mkdir,readFile,writeFile,access,open,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {CodexClient} from './codex-transport.js';
import {atomicJson,checkpoint,readJson,hash,requireCheckpoint} from '../shared/io.js';
import {languages,tokenize,normalized,bookClassificationSchema,bookSchema} from '../shared/book.js';
import {narrate} from './narration.js';
import {runLocked} from './lock.js';
import {titles} from './titles.js';

const exec=promisify(execFile);
const settings={model:'gpt-6.2-sol',reasoningEffort:'high',apiMode:'normal' as const};
const translated=z.object({title:z.string(),text:z.string(),anchorPhrase:z.string().min(1)});
const meanings=z.object({entries:z.array(z.object({index:z.number().int().nonnegative(),es:z.string().min(1),en:z.string().min(1),ru:z.string().min(1)}))});
const sourceSchema=z.object({id:z.string().regex(/^[a-z0-9-]+$/),version:z.number().int().positive(),title:z.string(),author:z.string(),classification:bookClassificationSchema.optional(),language:z.literal('es'),passages:z.array(z.object({id:z.string().regex(/^[a-z0-9-]+$/),title:z.string(),text:z.string(),beats:z.array(z.object({id:z.string(),action:z.enum(['drift','flicker','open','sweep']),layerId:z.string(),phrase:z.string()})).length(1)})).length(6)});
const defaults={drift:20000,flicker:1800,open:1800,sweep:10000};
const generationRevision=2;
async function mapBounded<T,R>(items:T[],limit:number,fn:(item:T)=>Promise<R>):Promise<R[]>{
 const results:R[]=new Array(items.length);let cursor=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(cursor<items.length){const index=cursor++;results[index]=await fn(items[index]);}}));return results;
}
export async function generate(root:string,stage:string,signal?:AbortSignal){
 const result=await runLocked(join(root,'work/generation.lock'),process.execPath,['--import','tsx',import.meta.filename,root,stage,'--lock-held'],signal);
 if(result.stdout)process.stdout.write(result.stdout);
}
async function runGeneration(root:string,stage:string,signal?:AbortSignal){
 await mkdir(join(root,'work'),{recursive:true});
 const client=new CodexClient();
 try{
 const {classification,...source}=sourceSchema.parse(await readJson(join(root,'source.json')));
 let overrides:any={};try{overrides=await readJson(join(root,'overrides.json'));}catch(e:any){if(e.code!=='ENOENT')throw e;}
 const data:any={formatVersion:1,id:source.id,version:source.version,author:source.author,classification,sourceLanguage:'es',cover:'assets/cover.png',status:'draft',scenes:[],beats:[],editions:{}};
 const tasks=new Set(stage==='all'?['text','speech','align']:stage.split(','));
 const bookTitles=await titles(client,source,root,tasks.has('text'),signal);
 for(const lang of languages){
  const edition:any={language:lang,title:lang==='es'?source.title:bookTitles[lang],passages:[],cues:[]};
  const generated=await mapBounded(source.passages,3,async p=>{
   signal?.throwIfAborted();
   const input={revision:generationRevision,settings,source,lang,passage:p};
   let text=p.text,passageTitle=p.title,anchorPhrase=p.beats[0].phrase;
   const prefix=join(root,'work',`${lang}-${p.id}`);
   if(lang!=='es'){
    const path=prefix+'-translation.json';
    const work=async()=>{
     const system=`Translate this original Spanish story passage to ${lang==='en'?'English':'Russian'}. Use the full story as context. Preserve every event, tone and detail. Return the translated passage.title as title, translated passage text, and anchorPhrase, an exact contiguous phrase within the translation corresponding to passage.beats[0].phrase. No tools.`;
     const draft=await checkpoint(prefix+'-draft.json',input,async()=>translated.parse(JSON.parse((await client.generate(system,input,z.toJSONSchema(translated),settings,signal)).text)));
     return translated.parse(JSON.parse((await client.generate('Validate and correct the draft against the full source story. Return the complete corrected result in the requested schema. Preserve the exact anchorPhrase inside text.',{...input,draft},z.toJSONSchema(translated),settings,signal)).text));
    };
    const override=overrides[lang]?.[p.id];
    const t=override?{...override,title:(await requireCheckpoint(path,input)).title}:tasks.has('text')?await checkpoint(path,input,work):await requireCheckpoint(path,input);
    text=t.text;passageTitle=t.title;anchorPhrase=t.anchorPhrase;
   }
   const words=tokenize(text).map((text,i)=>({id:`${lang}-${p.id}-w${i}`,text,start:null,end:null,meanings:{}}));
   const anchor=normalized(anchorPhrase).join(' ');
   let idx=-1;
   for(let i=0;i<words.length;i++){const tail=normalized(words.slice(i).map(w=>w.text).join(' ')).join(' ');if(tail===anchor||tail.startsWith(anchor+' ')){idx=i;break;}}
   if(idx<0)throw new Error(`Anchor not found: ${lang}/${p.id}`);
   const mInput={revision:generationRevision,settings,source,lang,text,words:words.map((w,index)=>({index,text:w.text}))};
   const mPath=prefix+'-meanings.json';
   const m=tasks.has('text')?await checkpoint(mPath,mInput,async()=>{
    const system='Give a short contextual meaning and grammatical explanation for EVERY indexed token, independently in Spanish (es), English (en) and Russian (ru). Explain what it means in this sentence, including articles, names, conjugation and punctuation-attached words. Do not explain the whole sentence for every token. Return each index exactly once. No tools.';
    const draft=meanings.parse(JSON.parse((await client.generate(system,mInput,z.toJSONSchema(meanings),settings,signal,600000)).text));
    return meanings.parse(JSON.parse((await client.generate('Check every contextual explanation against this passage. Correct mistranslations, grammar and missing entries. Return all indexed entries in all three languages.',{...mInput,draft},z.toJSONSchema(meanings),settings,signal,600000)).text));
   }):await requireCheckpoint(mPath,mInput);
   if(m.entries.length!==words.length||new Set(m.entries.map((x:any)=>x.index)).size!==words.length)throw new Error('Incomplete contextual explanations');
   for(const entry of m.entries){if(!words[entry.index])throw new Error('Unknown meaning index');const {index,...explanations}=entry;words[index].meanings=explanations;}
   // Punctuation has no acoustic interval. Keep it with the preceding displayed word,
   // preserving text and stable IDs of every spoken word.
   const spokenWords:typeof words=[];
   for(const word of words){if(!normalized(word.text).length){if(!spokenWords.length)throw new Error('Leading standalone punctuation requires editorial attachment');spokenWords.at(-1)!.text+=' '+word.text;}else spokenWords.push(word);}
   const passage={id:p.id,sceneId:p.id,title:passageTitle,text,words:spokenWords};
   const beat=p.beats[0];const cue={id:beat.id,sceneId:p.id,layerId:beat.layerId,wordId:words[idx].id,action:beat.action,duration:defaults[beat.action],repeat:beat.action!=='open'};
   const existing=data.beats.find((b:any)=>b.id===beat.id);
   if(existing)existing.words[lang]=words[idx].id;else data.beats.push({id:beat.id,sceneId:p.id,layerId:beat.layerId,action:beat.action,words:{[lang]:words[idx].id}});
   if(tasks.has('speech')){
    const audio=join(root,'work',`${lang}-${p.id}.wav`);
    await checkpoint(prefix+'-speech.json',{revision:generationRevision,text,lang,voice:process.env.NARRATION_VOICE||'cedar'},async()=>{
     let error:unknown;for(let attempt=0;attempt<3;attempt++){signal?.throwIfAborted();try{return await narrate(text,lang,audio,signal);}catch(e){error=e;if(String(e).includes('API key auth'))throw e;}}
     throw error;
    });await access(audio);
   }
   console.log(`${lang}/${p.id}: text and explanations ready`);
   return {passage,cue};
  });
  edition.passages=generated.map(g=>g.passage);edition.cues=generated.map(g=>g.cue);
  data.editions[lang]=edition;
 }
 const directionSchema=z.object({scenes:z.array(z.object({id:z.string(),title:z.string(),description:z.string()})).length(6)});
 const direction=tasks.has('text')?await checkpoint(join(root,'work/direction.json'),{revision:generationRevision,source,settings},async()=>{
  const draft=directionSchema.parse(JSON.parse((await client.generate('Give six structured illustration directions, one per scene in this original lighthouse story. IDs must be source passage IDs. Maintain the same small white lighthouse on the right at x=.73, lamp y=.3, door y=.77; winding path and sea on left. Gouache, teal, indigo, sandstone and amber. Describe the story-specific still composition, matching stage of night, weather and character action; keep animated clouds, lamp, door and beam separate.',source,z.toJSONSchema(directionSchema),settings,signal)).text));
  return directionSchema.parse(JSON.parse((await client.generate('Validate these six scene directions against the source events and continuity. Return corrected complete scene directions.',{source,draft},z.toJSONSchema(directionSchema),settings,signal)).text));
 }):await requireCheckpoint(join(root,'work/direction.json'),{revision:generationRevision,source,settings});
 for(const p of source.passages){const d=direction.scenes.find((s:any)=>s.id===p.id);if(!d)throw new Error('Scene direction missing');data.scenes.push({id:p.id,title:d.title,background:`assets/${p.id}.png`,layers:[{id:p.beats[0].layerId,asset:`assets/${p.beats[0].layerId}.png`,x:p.beats[0].layerId==='cloud'?.12:.73,y:p.beats[0].layerId==='door'?.77:p.beats[0].layerId==='cloud'?.14:.30,width:p.beats[0].layerId==='door'?.055:p.beats[0].layerId==='cloud'?.32:p.beats[0].layerId==='lamp'?.12:.62}]});}
 try{data.scenes=bookSchema.shape.scenes.parse(await readJson(join(root,'scene-overrides.json')));}catch(e:any){if(e.code!=='ENOENT')throw e;}
 await atomicJson(join(root,'reader-draft.json'),data);
 if(tasks.has('align')){
  for(const lang of languages){signal?.throwIfAborted();await exec(process.env.PYTHON||'python3',['generation/align.py',root,lang],{signal,maxBuffer:4*1024*1024});}
  const aligned=await readJson(join(root,'reader-draft.json'));delete aligned.status;await atomicJson(join(root,'book.json'),aligned);
 }
 }finally{client.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){const controller=new AbortController();process.on('SIGINT',()=>controller.abort());process.on('SIGTERM',()=>controller.abort());try{await (process.argv.includes('--lock-held')?runGeneration:generate)(resolve(process.argv[2]||'books/la-luz-del-faro'),process.argv[3]||'text',controller.signal);}catch(e:any){console.error(String(e.stderr||e).replace(/sk-[A-Za-z0-9_-]+/g,'[redacted]'));process.exitCode=1;}}
