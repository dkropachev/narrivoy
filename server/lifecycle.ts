import type {FastifyInstance} from 'fastify';
import {pool} from './db.js';
import {GooglePlay} from './google.js';
import {reconcile} from './ownership.js';
import {reconcileCommerce} from './commerce.js';

export async function startServer(app:FastifyInstance,backgroundReconciliation=false){
 await pool.query('SELECT 1');
 await app.listen({port:Number(process.env.PORT||3000),host:process.env.HOST||'127.0.0.1'});
 console.log('Book backend listening on',app.server.address());
 let reconciling=false;
 const interval=backgroundReconciliation?setInterval(async()=>{
  if(reconciling)return;
  reconciling=true;
  try{
   const play=new GooglePlay();
   const results=await Promise.allSettled([reconcile(play),reconcileCommerce(play)]);
   if(results.some(result=>result.status==='rejected'))console.error('Play reconciliation failed; will retry');
  }finally{reconciling=false;}
 },10*60*1000):undefined;
 interval?.unref();
 let closing=false;
 async function close(){
  if(closing)return;closing=true;
  if(interval)clearInterval(interval);
  // Cloud Run gives a container ten seconds to shut down.
  const deadline=setTimeout(()=>process.exit(1),9000);deadline.unref();
  try{await app.close();await pool.end();}finally{clearTimeout(deadline);}
 }
 process.once('SIGINT',close);process.once('SIGTERM',close);
}
