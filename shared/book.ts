import { z } from 'zod';

export const languages = ['es', 'en', 'ru'] as const;
export const language = z.enum(languages);
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,95}$/);
const narratorId = id.refine(value=>value!=='default');
export const assetPath = z.string().regex(/^[a-zA-Z0-9_/-]+\.(png|jpg|webp|wav|m4a|mp3|json)$/)
  .refine(p => !p.startsWith('/') && !p.split('/').some(s => !s || s === '..' || s === '.'));
export const wordSchema = z.object({ id, text: z.string().min(1), start: z.number().int().nonnegative(), end: z.number().int().positive(),
  meanings: z.object({es: z.string().min(1), en: z.string().min(1), ru: z.string().min(1)}).optional() });
export const passageSchema = z.object({ id, sceneId: id, title: z.string().min(1), text: z.string().min(1), words: z.array(wordSchema).min(1) });
export const cueSchema = z.object({ id, sceneId: id, layerId: id, wordId: id,
  action: z.enum(['drift','flicker','sweep','open']), duration: z.number().int().min(100).max(120000), repeat: z.boolean() });
export const narrationSchema = z.object({id:narratorId,title:z.string().min(1),description:z.string().optional(),audio:assetPath,
  duration:z.number().int().positive(),alignment:z.enum(['mfa','whisper']),transcriptVerified:z.literal(true),
  words:z.array(z.object({id,start:z.number().int().nonnegative(),end:z.number().int().positive()})).min(1)});
export const editionSchema = z.object({ language, title: z.string().min(1), audio: assetPath,narrator:z.string().optional(),narrations:z.array(narrationSchema).optional(),
  narratorId:narratorId.optional(),narratorDescription:z.string().optional(),
  duration: z.number().int().positive(), alignment: z.enum(['mfa','whisper']), transcriptVerified: z.literal(true),
  passages: z.array(passageSchema).min(1), cues: z.array(cueSchema) });
export const bookClassificationSchema = z.object({
  audiences: z.array(z.enum(['kids', 'teens', 'adults'])).optional(),
  type: z.enum(['short-story', 'novel', 'nonfiction']).optional(),
});
const visualPose = z.object({x:z.number().min(-1).max(1),y:z.number().min(-1).max(1),
  scale:z.number().positive().max(3),turn:z.number().min(-90).max(90),opacity:z.number().min(0).max(1)});
export const visualLayer = z.object({image:assetPath,width:z.number().positive().max(1),height:z.number().positive().max(1),
  startMs:z.number().int().nonnegative(),endMs:z.number().int().positive(),from:visualPose,to:visualPose})
  .refine(layer=>layer.endMs>layer.startMs);
const cameraPose = z.object({x:z.number().min(0).max(1),y:z.number().min(0).max(1),scale:z.number().min(1).max(2)});
export const visualCamera = z.object({from:cameraPose,to:cameraPose});
export const visualAtmosphere = z.object({
  kind:z.enum(['leaves','motes','steam','embers','snow','birds']),
  x:z.number().min(0).max(1),y:z.number().min(0).max(1),
});
const visual = z.object({id,startMs:z.number().int().nonnegative(),endMs:z.number().int().positive(),image:assetPath,
  background:assetPath.optional(),stillAfter:assetPath.optional(),layers:z.array(visualLayer).optional(),
  camera:visualCamera.optional(),atmosphere:visualAtmosphere.optional()});
export const bookSchema = z.object({ formatVersion: z.union([z.literal(1),z.literal(2)]), id, version: z.number().int().positive(),
  author: z.string().min(1), classification: bookClassificationSchema.optional(), sourceLanguage: language, cover: assetPath,
  scenes: z.array(z.object({id, title:z.string().min(1), background:assetPath,
    layers:z.array(z.object({id, asset:assetPath, x:z.number().min(0).max(1), y:z.number().min(0).max(1), width:z.number().positive().max(2)}))})).min(1),
  beats: z.array(z.object({ id, sceneId:id, action:cueSchema.shape.action, layerId:id,
    words: z.object({es:id,en:id,ru:id}) })),
  editions: z.object({es:editionSchema,en:editionSchema,ru:editionSchema}).partial(),
  visuals:z.record(assetPath,z.array(visual).min(1)).optional() });
export type Book = z.infer<typeof bookSchema>;
export type Visual = z.infer<typeof visual>;
export type Edition = z.infer<typeof editionSchema>;
export type Word = z.infer<typeof wordSchema>;
export function narrationEdition(edition:Edition,narrationId='default'):Edition {
  const narration=edition.narrations?.find(n=>n.id===narrationId);
  if(!narration)return edition;
  const timings=new Map(narration.words.map(w=>[w.id,w]));
  return {...edition,audio:narration.audio,duration:narration.duration,alignment:narration.alignment,passages:edition.passages.map(p=>({...p,words:p.words.map(w=>({...w,start:timings.get(w.id)!.start,end:timings.get(w.id)!.end}))}))};
}
export function tokenize(text: string): string[] { return text.trim().split(/\s+/u); }
export function normalized(text:string):string[] { return text.toLocaleLowerCase().normalize('NFC').replaceAll('’',"'").match(/[\p{L}\p{N}]+(?:'[\p{L}]+)*/gu) || []; }
export function validateBook(input:unknown):Book {
  const b=bookSchema.parse(input);
  const unique=(values:string[],what:string)=>{if(new Set(values).size!==values.length) throw new Error(`Duplicate ${what}`);};
  unique(b.scenes.map(s=>s.id),'scene'); unique(b.beats.map(s=>s.id),'beat');
  const scenes=new Map(b.scenes.map(s=>[s.id,s]));
  for(const scene of b.scenes) unique(scene.layers.map(l=>l.id),'layer');
  const legacy=b.formatVersion===1;
  const durations=new Map(Object.values(b.editions).flatMap(e=>[e,...(e.narrations??[])].map(n=>[n.audio,n.duration] as const)));
  for(const [audio,shots] of Object.entries(b.visuals??{})){
    const duration=durations.get(audio);
    if(duration===undefined||shots.some((shot,i)=>shot.startMs>=shot.endMs||shot.endMs>duration||
      (i>0&&shots[i-1].startMs>shot.startMs)||shot.layers?.some(layer=>layer.startMs<shot.startMs||layer.endMs>shot.endMs))){
      throw new Error('Invalid reader visual timing');
    }
  }
  if(legacy&&(b.sourceLanguage!=='es'||b.scenes.length!==6||languages.some(lang=>!b.editions[lang])))throw new Error('Incomplete format 1 book');
  if(!b.editions[b.sourceLanguage])throw new Error('Missing source edition');
  for(const lang of languages){
    const e=b.editions[lang];
    if(!e)continue;
    if(e.language!==lang) throw new Error('Edition language mismatch');
    if(e.narratorId&&!e.narrator?.trim())throw new Error('Named primary narration requires a title');
    unique([e.narratorId||'default',...(e.narrations||[]).map(n=>n.id)],'narration');
    unique([e.audio,...(e.narrations||[]).map(n=>n.audio)],'narration audio');
    const baseWords=e.passages.flatMap(p=>p.words);
    if(legacy&&(e.alignment!=='mfa'||e.narrations?.some(n=>n.alignment!=='mfa')||baseWords.some(w=>!w.meanings)))throw new Error('Incomplete format 1 edition');
    for(const n of e.narrations||[]){
      if(n.words.length!==baseWords.length||n.words.some((w,i)=>w.id!==baseWords[i].id))throw new Error('Narration word coverage mismatch');
      let previous=0;
      for(const w of n.words){if(w.start<previous||w.end<=w.start||w.end>n.duration)throw new Error('Invalid narration word timing');previous=w.end;}
    }
    unique(e.passages.map(p=>p.id),'passage'); unique(e.passages.flatMap(p=>p.words.map(w=>w.id)),'word'); unique(e.cues.map(c=>c.id),'cue');
    if(new Set(e.passages.map(p=>p.sceneId)).size!==scenes.size) throw new Error('All scenes must be covered');
    const words=new Map(e.passages.flatMap(p=>p.words.map(w=>[w.id,{...w,sceneId:p.sceneId}] as const)));
    let lastEnd=0;
    for(const p of e.passages){
      if(!scenes.has(p.sceneId)) throw new Error('Unknown passage scene');
      if(tokenize(p.text).join(' ')!==p.words.map(w=>w.text).join(' ')) throw new Error('Incomplete word coverage');
      for(const w of p.words){ if(w.start<lastEnd || w.end<=w.start || w.end>e.duration) throw new Error('Invalid word timing'); lastEnd=w.end; }
    }
    for(const cue of e.cues){
      const w=words.get(cue.wordId), scene=scenes.get(cue.sceneId);
      if(!w || w.sceneId!==cue.sceneId || !scene?.layers.some(l=>l.id===cue.layerId)) throw new Error('Broken cue reference');
    }
    for(const beat of b.beats){
      const w=words.get(beat.words[lang]);
      if(!w || w.sceneId!==beat.sceneId || !e.cues.some(c=>c.id===beat.id && c.wordId===w.id && c.action===beat.action && c.layerId===beat.layerId && c.sceneId===beat.sceneId)) throw new Error('Beat mapping mismatch');
    }
    if(e.cues.length!==b.beats.length) throw new Error('Unmapped cue');
  }
  return b;
}

/** Entire visual state is a pure function of media time; no animation callbacks. */
export function sceneState(book:Book, lang:typeof languages[number], position:number, reducedMotion=false, visiblePassage?:string,narrationId='default'){
  const base=book.editions[lang];
  if(!base)throw new Error('Edition unavailable');
  const e=narrationEdition(base,narrationId);
  const t=Math.max(0,Math.min(Number.isFinite(position)?position:0,e.duration));
  const passage=visiblePassage ? e.passages.find(p=>p.id===visiblePassage) : e.passages.findLast(p=>p.words[0].start<=t);
  const p=passage||e.passages[0], clock=visiblePassage?p.words.at(-1)!.end:t;
  const scene=book.scenes.find(s=>s.id===p.sceneId)!;
  const all=e.passages.flatMap(p=>p.words), active=visiblePassage?undefined:all.find(w=>w.start<=t&&t<w.end)?.id;
  const layers=scene.layers.map(l=>{
    const cue=e.cues.find(c=>c.sceneId===scene.id&&c.layerId===l.id);
    const start=cue?all.find(w=>w.id===cue.wordId)!.start:0;
    const elapsed=Math.max(0,clock-start);
    const progress=!cue || clock<start?0:reducedMotion?1:cue.repeat?(elapsed%cue.duration)/cue.duration:Math.min(1,elapsed/cue.duration);
    return {...l,action:cue?.action,active:!cue||clock>=start,progress};
  });
  return {sceneId:scene.id,passageId:p.id,activeWord:active,layers};
}

export class LookupSession {
  private wasPlaying=false;
  private selected?:Word;
  open(word:Word,playing:boolean){ if(!this.selected) this.wasPlaying=playing; this.selected=word; return {playing:false}; }
  close(){ const result={playing:this.wasPlaying,position:this.wasPlaying&&this.selected?Math.max(0,this.selected.start-2000):undefined}; this.selected=undefined;this.wasPlaying=false;return result; }
}
