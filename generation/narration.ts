import {writeFile} from 'node:fs/promises';
import {SpeechRpc} from './rpc.js';
import {normalized} from '../shared/book.js';
import {hash} from '../shared/io.js';

export function wav(pcm:Buffer,rate:number,channels:number){
 const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(36+pcm.length,4);h.write('WAVE',8);h.write('fmt ',12);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(channels,22);h.writeUInt32LE(rate,24);h.writeUInt32LE(rate*channels*2,28);h.writeUInt16LE(channels*2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(pcm.length,40);return Buffer.concat([h,pcm]);
}
export async function narrate(text:string,lang:string,path:string,signal?:AbortSignal,direction?:string){
 const rpc=new SpeechRpc();let threadId='';
 try{
  await rpc.start();
  const {thread}=await rpc.request('thread/start',{ephemeral:true,approvalPolicy:'never',sandbox:'read-only',baseInstructions:'You are a book narrator. Never use tools.'});threadId=thread.id;
  const chunks:Buffer[]=[];let transcript='',rate=0,channels=0;
  let finish!:()=>void,fail!:(e:Error)=>void;
  const done=new Promise<void>((r,j)=>{finish=r;fail=j;});void done.catch(()=>{});
  const onAbort=()=>fail(new Error('Narration cancelled'));
  const timer=setTimeout(()=>fail(new Error('Narration timed out')),180000);
  signal?.addEventListener('abort',onAbort,{once:true});
  rpc.on('disconnect',()=>fail(new Error('Narration disconnected before completion')));
  rpc.on('notification',(m:any)=>{
   if(m.params?.threadId!==threadId)return;
   const p=m.params;
   if(m.method==='thread/realtime/outputAudio/delta'){
    if(rate&&(rate!==p.audio.sampleRate||channels!==p.audio.numChannels))return fail(new Error('Audio format changed'));
    rate=p.audio.sampleRate;channels=p.audio.numChannels;chunks.push(Buffer.from(p.audio.data,'base64'));
   }
   if(m.method==='thread/realtime/transcript/done'&&p.role==='assistant'){transcript=p.text;finish();}
   if(m.method==='thread/realtime/itemCompleted'&&p.item?.type==='transcriptSegment'&&p.item.role==='assistant'){transcript=p.item.text;finish();}
   if(m.method==='thread/realtime/error')fail(new Error(p.message||p.error?.message||'Realtime speech error'));
  });
  try{
   await rpc.request('thread/realtime/start',{threadId,outputModality:'audio',includeStartupContext:false,version:'v2',transport:{type:'websocket'},voice:process.env.NARRATION_VOICE||'cedar',prompt:`Narrate in ${lang}. Read the supplied passage verbatim, calmly and warmly for an adult language learner. Natural pauses at punctuation; no introductions, omissions or added words. Inés is pronounced ee-NESS. Do not translate.${direction ? ` Performance direction only: ${direction}.` : ''}`,clientManagedHandoffs:true});
   signal?.throwIfAborted();await rpc.request('thread/realtime/appendSpeech',{threadId,text});await done;
   // Stop acknowledges a finished session; partial streams must never become published audio.
   await rpc.request('thread/realtime/stop',{threadId});
   if(normalized(transcript).join(' ')!==normalized(text).join(' '))throw new Error('Narrated transcript differs from requested text');
   const pcm=Buffer.concat(chunks);if(!pcm.length||rate<=0||channels<=0)throw new Error('No completed audio captured');
   const bytes=wav(pcm,rate,channels);await writeFile(path,bytes);return {transcript,duration:Math.round(pcm.length/(rate*channels*2)*1000),sampleRate:rate,channels,sha256:hash(bytes)};
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
 }finally{if(threadId)await rpc.request('thread/realtime/stop',{threadId},3000).catch(()=>{});rpc.close();}
}
