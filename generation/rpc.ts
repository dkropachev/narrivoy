import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createInterface} from 'node:readline';
import {EventEmitter} from 'node:events';
import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';

export class SpeechDisconnectedError extends Error {
 constructor(detail?:string) {
  super('Speech App Server disconnected'+(detail?' ('+detail+')':''));
 }
}

/** Speech deliberately owns a separate App Server process and authentication. */
export class SpeechRpc extends EventEmitter {
 private child?:ChildProcessWithoutNullStreams;private seq=0;
 private disconnected?:SpeechDisconnectedError;
 private pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void}>();
 constructor(private readonly billing:'api'|'subscription'='api'){super();}
 async start(){
   const env={...process.env}; delete env.OPENAI_BASE_URL; delete env.TRANSLATION_API_KEY;
   const state=resolve('.runtime/speech-state');await mkdir(state,{recursive:true,mode:0o700});
   const args=['app-server','-c',`sqlite_home=${JSON.stringify(state)}`,'-c','mcp_servers={}','-c','features.realtime_conversation=true','-c','features.apps=false','-c','features.plugins=false','-c','features.multi_agent=false','-c','features.shell_tool=false','-c','features.apply_patch_tool=false','-c','web_search="disabled"'];
   const apiKey=this.billing==='api'?process.env.NARRATION_API_KEY:undefined;
   if(this.billing==='subscription'){
    delete env.OPENAI_API_KEY; delete env.CODEX_API_KEY; delete env.CODEX_ACCESS_TOKEN; delete env.NARRATION_API_KEY;
    args.push('-c','forced_login_method="chatgpt"');
   }else{
    env.CODEX_HOME=resolve('.runtime/speech-auth');await mkdir(env.CODEX_HOME,{recursive:true,mode:0o700});
    if(apiKey){env.OPENAI_API_KEY=apiKey;args.push('-c','forced_login_method="api"');}
   }
   const binary=this.billing==='subscription'?'codex':process.env.NARRATION_CODEX_BINARY||'codex';
   const child=spawn(binary,args,{env,stdio:'pipe'});this.child=child;
   const fail=(error:SpeechDisconnectedError)=>{
    if(this.disconnected)return;
    this.disconnected=error;
    for(const p of this.pending.values())p.reject(error);
    this.pending.clear();this.emit('disconnect',error);
   };
   child.on('error',error=>fail(new SpeechDisconnectedError((error as NodeJS.ErrnoException).code??'process error')));
   child.on('exit',(code,signal)=>fail(new SpeechDisconnectedError(signal??'exit '+code)));
   child.stdin.on('error',error=>fail(new SpeechDisconnectedError((error as NodeJS.ErrnoException).code??'input closed')));
   child.stderr.resume();
   createInterface({input:child.stdout}).on('line',line=>{
    let msg:any;try{msg=JSON.parse(line);}catch{return;}
    if(msg.method&&msg.id!==undefined){this.send({id:msg.id,error:{code:-32601,message:'Narration tools are disabled'}});return;}
    if(msg.id!==undefined){const p=this.pending.get(msg.id);this.pending.delete(msg.id);if(msg.error)p?.reject(new Error(String(msg.error.message)));else p?.resolve(msg.result);}
    else this.emit('notification',msg);
   });
   await this.request('initialize',{clientInfo:{name:'book-narration',version:'0.1.0'},capabilities:{experimentalApi:true}},180000);
   this.send({method:'initialized',params:{}});
   if(apiKey)await this.request('account/login/start',{type:'apiKey',apiKey});
 }
 private send(v:unknown){this.child!.stdin.write(JSON.stringify(v)+'\n');}
 request(method:string,params:unknown,timeout=60000):Promise<any>{return new Promise((resolve,reject)=>{
   if(this.disconnected||!this.child){reject(this.disconnected??new SpeechDisconnectedError());return;}
   const id=++this.seq;const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`${method} timed out`));},timeout);
   this.pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});this.send({id,method,params});
 });}
 close(){this.child?.kill();this.child=undefined;}
}
