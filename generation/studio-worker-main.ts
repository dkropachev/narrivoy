import {readFile} from 'node:fs/promises';
import {pool} from './db.js';
import {createStudioApp} from './studio.js';
import {studioWorkerServer} from './studio-worker.js';

const tokenFile=process.env.NARRIVOY_STUDIO_WORKER_TOKEN_FILE;
if(!tokenFile)throw new Error('Set NARRIVOY_STUDIO_WORKER_TOKEN_FILE to the private worker token file');
const token=(await readFile(tokenFile,'utf8')).trim();
const port=Number(process.env.NARRIVOY_STUDIO_WORKER_PORT||13004);
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid worker port');
const archivedBooks=new Set(process.env.NARRIVOY_STUDIO_ARCHIVED_BOOK_IDS?.split(',').map(id=>id.trim()).filter(Boolean));
const app=createStudioApp({workerToken:token,workerOnly:true,archivedBooks});
const worker=studioWorkerServer(Number(new URL(await app.listen({host:'127.0.0.1',port:0})).port),token);
let closing=false;
async function close(){
 if(closing)return;
 closing=true;
 worker.close();
 try{await app.close();}finally{await pool.end();}
}
try{
 await new Promise<void>((resolve,reject)=>{
  worker.once('error',reject);
  worker.listen(port,'127.0.0.1',resolve);
 });
 process.once('SIGTERM',()=>void close());
 process.once('SIGINT',()=>void close());
 console.log(`Narrivoy processing worker listening on loopback port ${port}`);
}catch(error){
 await close();
 throw error;
}
