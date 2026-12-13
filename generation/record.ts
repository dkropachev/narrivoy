import {join,resolve} from 'node:path';
import {open,rm,readFile} from 'node:fs/promises';
import {checkpoint,readJson,hash} from '../shared/io.js';
import {narrate} from './narration.js';
import {setTimeout as delay} from 'node:timers/promises';
/** Record approved, checkpointed passages independently of text generation. */
if(!process.argv[2])throw new Error('Usage: node --import tsx generation/record.ts BOOK_DIR [es|en|ru]');
const root=resolve(process.argv[2]),lang=process.argv[3]||'es';
if(!['es','en','ru'].includes(lang))throw Error('Choose es, en or ru');
const lock=await open(join(root,`work/record-${lang}.lock`),'wx');
const controller=new AbortController();process.once('SIGINT',()=>controller.abort());process.once('SIGTERM',()=>controller.abort());
try{
 const source=await readJson(join(root,'source.json'));
 for(const p of source.passages){
  controller.signal.throwIfAborted();const prefix=join(root,'work',`${lang}-${p.id}`);
  let approved:any;const deadline=Date.now()+20*60*1000;
  if(lang!=='es')while(!approved){try{approved=(await readJson(prefix+'-translation.json')).result;}catch(e:any){if(e.code!=='ENOENT'||!process.argv.includes('--wait')||Date.now()>deadline)throw e;await delay(2000,undefined,{signal:controller.signal});}}
  const text=lang==='es'?p.text:approved.text;
  let last:unknown;
  const proof=await checkpoint(prefix+'-speech.json',{revision:2,text,lang,voice:process.env.NARRATION_VOICE||'cedar'},async()=>{
   for(let i=0;i<3;i++){try{return await narrate(text,lang,prefix+'.wav',controller.signal);}catch(e){last=e;if(controller.signal.aborted||String(e).includes('API key auth'))throw e;}}
   throw last;
  });
  if(hash(await readFile(prefix+'.wav'))!==proof.sha256)throw new Error('Audio checksum mismatch');
  console.log(`${lang}/${p.id}: ${proof.duration} ms recorded; transcript verified`);
 }
}finally{await lock.close();await rm(join(root,`work/record-${lang}.lock`),{force:true});}
