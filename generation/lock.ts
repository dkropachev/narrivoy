import {execFile} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
/** Linux kernel lock: a crashed worker releases ownership without deleting a file. */
export async function runLocked(path:string,command:string,args:string[],signal?:AbortSignal){
 await mkdir(dirname(path),{recursive:true});
 signal?.throwIfAborted();
 // execFile's AbortSignal promise rejects before the child closes. Wait for
 // its callback instead, so a rejected cancellation has released the lock.
 return new Promise<{stdout:string;stderr:string}>((resolve,reject)=>{
  let killTimer:ReturnType<typeof setTimeout>|undefined;
  const child=execFile('flock',['--nonblock','--conflict-exit-code','75','--no-fork',path,command,...args],{maxBuffer:16*1024*1024},(error,stdout,stderr)=>{
   signal?.removeEventListener('abort',abort);
   if(killTimer)clearTimeout(killTimer);
   if(signal?.aborted)reject(signal.reason??new Error('Generation interrupted'));
   else if(error?.code===75)reject(new Error('Generation is already running for this book'));
   else if(error)reject(Object.assign(error,{stdout,stderr}));
   else resolve({stdout,stderr});
  });
  function abort(){
   child.kill('SIGTERM');
   killTimer=setTimeout(()=>child.kill('SIGKILL'),5000);
   killTimer.unref();
  }
  signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)abort();
 });
}
