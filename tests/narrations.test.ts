import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture,packageFiles,seal} from './fixture.js';
import {validateBook,narrationEdition,sceneState,type Book} from '../shared/book.js';
import {validateContents} from '../shared/package.js';
import {hash} from '../shared/io.js';
import {wav} from '../generation/narration.js';
function variant(book:Book){const base=book.editions.ru!;return {id:'another',title:'Another narrator',audio:'audio/ru-another.wav',duration:base.duration*2,alignment:'mfa' as const,transcriptVerified:true as const,words:base.passages.flatMap(p=>p.words.map(w=>({id:w.id,start:w.start*2,end:w.end*2})))}}
test('each narration uses its own word clock with identical text and scene cues',()=>{
 const book=fixture();book.editions.ru.narrations=[variant(book)];validateBook(book);
 const selected=narrationEdition(book.editions.ru,'another');
 assert.equal(selected.audio,'audio/ru-another.wav');assert.equal(selected.duration,24000);
 assert.deepEqual(selected.passages.map(p=>p.text),book.editions.ru.passages.map(p=>p.text));
 assert.equal(sceneState(book,'ru',9600,false,undefined,'another').activeWord,'ru-s2-1');
 assert.equal(sceneState(book,'ru',9600,false,undefined,'another').sceneId,'s2');
 assert.equal(narrationEdition(book.editions.ru,'removed'),book.editions.ru);
});
test('rejects duplicate narrators, missing words, reordered IDs and bad clocks',()=>{
 for(const corrupt of [(n:any)=>n.words.pop(),(n:any)=>n.words.reverse(),(n:any)=>n.words[1].start=0,(n:any)=>n.duration=1,(n:any)=>n.id='default',(n:any)=>n.audio='audio/ru.wav']){
  const book=fixture(),n=variant(book);corrupt(n);book.editions.ru.narrations=[n];assert.throws(()=>validateBook(book));
 }
 const book=fixture(),n=variant(book);book.editions.ru.narrations=[n,{...n,audio:'audio/other.wav'}];assert.throws(()=>validateBook(book),/Duplicate narration/);
});
test('every alternative requires its audio and matching transcript evidence',()=>{
 const files=packageFiles(),book=JSON.parse(files.get('book.json')!.toString());
 book.editions.ru.narrations=[variant(book)];files.set('book.json',Buffer.from(JSON.stringify(book)));
 assert.throws(()=>validateContents(seal(files)),/Missing required/);
 const audio=wav(Buffer.alloc(24000*2*24),24000,1);files.set('audio/ru-another.wav',audio);
 assert.throws(()=>validateContents(seal(files)),/Narration evidence/);
 const proof=JSON.parse(files.get('narration.json')!.toString());proof.editions.ru.narrations={another:{transcript:book.editions.ru.passages.map((p:any)=>p.text).join(' '),audioSha256:hash(audio)}};
 files.set('narration.json',Buffer.from(JSON.stringify(proof)));assert.equal(validateContents(seal(files)).id,'test-book');
 proof.editions.ru.narrations.another.transcript='Wrong words';files.set('narration.json',Buffer.from(JSON.stringify(proof)));assert.throws(()=>validateContents(seal(files)),/Narration evidence/);
});
test('an edition can give its primary recording a choice ID distinct from its other voices',()=>{
 const book=fixture();
 const edition=book.editions.ru;
 edition.narrator='Primary voice';
 edition.narratorId='primary';
 edition.narrations=[variant(book)];
 assert.equal(validateBook(book).editions.ru?.narratorId,'primary');
 assert.equal(narrationEdition(edition,'primary'),edition);
 edition.narratorId='another';
 assert.throws(()=>validateBook(book),/Duplicate narration/);
});
