import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {readPackage,validateContents} from '../shared/package.js';
import {languages,sceneState,LookupSession,narrationEdition} from '../shared/book.js';
const path=process.argv[2]||'artifacts/narrivoy-fixture-v1.bookpack';
const files=await readPackage(path),book=validateContents(files);
const results:any={book:book.id,version:book.version,editions:{},verifiedAt:new Date().toISOString()};
for(const lang of languages){const base=book.editions[lang];if(!base)continue;
for(const narrationId of [base.narratorId||'default',...(base.narrations||[]).map(n=>n.id)]){const e=narrationEdition(base,narrationId);let checked=0;
 const stateAt=(time:number,reduced=false,passage?:string)=>sceneState(book,lang,time,reduced,passage,narrationId);
 for(const p of e.passages){
  const silent=stateAt(0,true,p.id);assert.equal(silent.sceneId,p.sceneId);
  for(const w of p.words){const time=Math.floor((w.start+w.end)/2);const state=stateAt(time);assert.equal(state.activeWord,w.id);assert.equal(state.sceneId,p.sceneId);assert.deepEqual(stateAt(time),state);stateAt(e.duration);assert.deepEqual(stateAt(time),state);checked++;}
 }
 for(const cue of e.cues){const word=e.passages.flatMap(p=>p.words).find(w=>w.id===cue.wordId)!;const at=stateAt(word.start);assert.equal(at.sceneId,cue.sceneId);assert.equal(at.layers.find(l=>l.id===cue.layerId)?.active,true);const reduced=stateAt(word.start+1,true);assert.equal(reduced.layers.find(l=>l.id===cue.layerId)?.progress,1);}
 const lookup=new LookupSession();for(const word of e.passages.flatMap(p=>p.words)){lookup.open(word,true);assert.deepEqual(lookup.close(),{playing:true,position:Math.max(0,word.start-2000)});lookup.open(word,false);assert.equal(lookup.close().playing,false);}
 results.editions[`${lang}:${narrationId}`]={words:checked,cues:e.cues.length,duration:e.duration,transcriptVerified:true,alignment:e.alignment};
 console.log(`${lang}/${narrationId}: ${checked} words, ${e.cues.length} cues, ${(e.duration/1000).toFixed(2)} seconds verified`);
}}
await mkdir('artifacts/verification',{recursive:true});await writeFile('artifacts/verification/package-acceptance.json',JSON.stringify(results,null,2)+'\n');
console.log('Complete package passed word, lookup, seek, rewind, silent-reading and reduced-motion acceptance checks');
