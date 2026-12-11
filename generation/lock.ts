import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
const exec=promisify(execFile);
/** Linux kernel lock: a crashed worker releases ownership without deleting a file. */
export async function runLocked(path:string,command:string,args:string[],signal?:AbortSignal){
 await mkdir(dirname(path),{recursive:true});
 try{return await exec('flock',['--nonblock','--conflict-exit-code','75','--no-fork',path,command,...args],{signal,maxBuffer:16*1024*1024});}
 catch(e:any){if(e.code===75)throw new Error('Generation is already running for this book');throw e;}
}
