import type {Book} from '../shared/book.js';
import {wav} from '../generation/narration.js';
import {hash} from '../shared/io.js';
export function fixture():Book & {editions:Required<Book['editions']>}{
 const actions=['drift','flicker','open','flicker','sweep','drift'] as const;
 const scenes=actions.map((action,i)=>({id:`s${i}`,title:`Scene ${i}`,background:`assets/s${i}.png`,layers:[{id:'layer',asset:'assets/layer.png',x:.5,y:.5,width:.1}]}));
 const editions=Object.fromEntries(['es','en','ru'].map(language=>[language,{language,title:language,audio:`audio/${language}.wav`,duration:12000,alignment:'mfa',transcriptVerified:true,
  passages:scenes.map((s,i)=>({id:s.id,sceneId:s.id,title:`${language} scene ${i}`,text:'A light.',words:['A','light.'].map((text,j)=>({id:`${language}-${s.id}-${j}`,text,start:i*2000+j*500,end:i*2000+j*500+400,meanings:{es:'luz',en:'light',ru:'свет'}}))})),
  cues:scenes.map((s,i)=>({id:`beat${i}`,sceneId:s.id,layerId:'layer',wordId:`${language}-${s.id}-1`,action:actions[i],duration:1000,repeat:actions[i]!=='open'}))}]));
 return {formatVersion:1,id:'test-book',version:1,author:'Test',sourceLanguage:'es',cover:'assets/cover.png',scenes,editions:editions as Required<Book['editions']>,beats:scenes.map((s,i)=>({id:`beat${i}`,sceneId:s.id,layerId:'layer',action:actions[i],words:{es:`es-${s.id}-1`,en:`en-${s.id}-1`,ru:`ru-${s.id}-1`}}))};
}
export function packageFiles(){const b=fixture();const files=new Map<string,Buffer>();files.set('book.json',Buffer.from(JSON.stringify(b)));files.set('source.json',Buffer.from(JSON.stringify({language:'es',passages:b.editions.es.passages.map(p=>({id:p.id,text:p.text}))})));for(const p of [b.cover,...b.scenes.map(s=>s.background),'assets/layer.png'])files.set(p,Buffer.from('test image'));for(const e of Object.values(b.editions))files.set(e.audio,wav(Buffer.alloc(24000*2*12),24000,1));files.set('narration.json',Buffer.from(JSON.stringify({editions:Object.fromEntries(Object.entries(b.editions).map(([lang,e])=>[lang,{transcript:e.passages.map(p=>p.text).join(' '),audioSha256:hash(files.get(e.audio)!)}]))})));return files;}
export function seal(files:Map<string,Buffer>){files.delete('checksums.json');files.set('checksums.json',Buffer.from(JSON.stringify(Object.fromEntries([...files].map(([k,v])=>[k,hash(v)])))));return files;}
