import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
export const hash=(v:unknown)=>createHash('sha256').update(typeof v==='string'||Buffer.isBuffer(v)?v:JSON.stringify(v)).digest('hex');
export async function readJson(path:string){return JSON.parse(await readFile(path,'utf8'));}
export async function atomicJson(path:string,value:unknown){await mkdir(dirname(path),{recursive:true});const tmp=path+'.'+randomUUID()+'.tmp';await writeFile(tmp,JSON.stringify(value,null,2)+'\n');await rename(tmp,path);}
export async function checkpoint<T>(path:string,input:unknown,work:()=>Promise<T>):Promise<T>{
 const binding=hash(input);
 try {const old=await readJson(path);if(old.binding===binding&&old.checksum===hash(old.result))return old.result;}catch(e:any){if(e.code!=='ENOENT')throw e;}
 const result=await work();await atomicJson(path,{binding,checksum:hash(result),result});return result;
}
export async function requireCheckpoint(path:string,input:unknown){const old=await readJson(path);if(old.binding!==hash(input)||old.checksum!==hash(old.result))throw new Error('Checkpoint inputs changed or output is corrupt; regenerate text before continuing');return old.result;}
