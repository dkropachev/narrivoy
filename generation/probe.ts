import {SpeechRpc} from './rpc.js';
import {narrate} from './narration.js';
const rpc=new SpeechRpc();
try{await rpc.start();const a=await rpc.request('account/read',{});console.log('Speech authentication:',a.account?.type||'unavailable');}finally{rpc.close();}
if(process.argv.includes('--speech')){try{console.log(await narrate('La luz del faro guía el barco.','es','.runtime/probe.wav'));}catch(e){console.error(String(e));process.exitCode=1;}}
