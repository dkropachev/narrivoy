import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFile} from 'node:fs/promises';
import {pool} from './db.js';
import {createStudioApp} from './studio.js';
import {studioWorkerServer} from './studio-worker.js';

const readerSettings=[
 'PATH','HOME','USERPROFILE','SYSTEMROOT','TMPDIR','TEMP','CARGO_HOME','CARGO_TARGET_DIR','RUSTUP_HOME',
 'RUSTUP_TOOLCHAIN','CARGO_PROFILE_DEV_DEBUG','CARGO_INCREMENTAL','DATABASE_URL','GOOGLE_CLIENT_ID','GOOGLE_APPLICATION_CREDENTIALS','ANDROID_PACKAGE',
 'PACKAGE_ROOT','PACKAGE_BUCKET','PUBSUB_AUDIENCE','PUBSUB_SERVICE_EMAIL',
 'PRIVACY_CONTACT_EMAIL',
];
const readerEnv=Object.fromEntries(readerSettings.filter(name=>process.env[name]).map(name=>[name,process.env[name]]));
const reader=spawn('cargo',['run','--locked','--','serve','--local-reconciliation'],{
 env:{...readerEnv,HOST:'127.0.0.1',PORT:'0'},stdio:['ignore','pipe','inherit'],
});
const logs=createInterface({input:reader.stdout});
const readerPort=new Promise<number>((ready,failed)=>{
 reader.once('error',failed);
 reader.once('exit',code=>failed(new Error(`Reader API exited before startup (status ${code})`)));
 logs.on('line',line=>{
  const match=/^Book backend listening on 127\.0\.0\.1:(\d+)$/.exec(line);
  if(match)ready(Number(match[1]));
  else console.log(line);
 });
});

let app:ReturnType<typeof createStudioApp>|undefined;
let worker:ReturnType<typeof studioWorkerServer>|undefined;
let closing=false;
async function close(failed=false){
 if(closing)return;
 closing=true;
 if(failed)process.exitCode=1;
 const deadline=setTimeout(()=>{reader.kill('SIGTERM');process.exit(1);},9000);
 deadline.unref();
 try{
  worker?.close();
  await app?.close();
 }finally{
  reader.kill('SIGTERM');
  await pool.end();
  clearTimeout(deadline);
 }
}
process.once('SIGINT',()=>void close());
process.once('SIGTERM',()=>void close());
reader.on('exit',()=>{if(app&&!closing){console.error('Reader API stopped');void close(true);}});
try{
 const port=await readerPort;
 if(!closing){
  const tokenFile=process.env.NARRIVOY_STUDIO_WORKER_TOKEN_FILE;
  const workerToken=tokenFile?(await readFile(tokenFile,'utf8')).trim():undefined;
  app=createStudioApp({readerPort:port,workerToken});
  const origin=await app.listen({port:Number(process.env.PORT||3000),host:process.env.HOST||'127.0.0.1'});
  if(workerToken){
   const listener=studioWorkerServer(Number(new URL(origin).port),workerToken);
   worker=listener;
   await new Promise<void>((resolve,reject)=>{
    listener.once('error',reject);
    listener.listen(Number(process.env.NARRIVOY_STUDIO_WORKER_PORT||13004),'127.0.0.1',resolve);
   });
  }
  console.log('Book studio listening on',app.server.address());
 }
}catch(error){
 if(!closing){console.error(error);await close(true);}
}
