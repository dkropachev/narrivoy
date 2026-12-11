import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pool,transaction} from '../server/db.js';
import {generate} from './generate.js';
const owner=randomUUID();let stopping=false;let active:AbortController|undefined;
process.once('SIGINT',()=>{stopping=true;active?.abort();});process.once('SIGTERM',()=>{stopping=true;active?.abort();});
while(!stopping){
 const job=await transaction(async db=>{
  await db.query("UPDATE generation_jobs SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,error='Worker interrupted; retry reuses valid checkpoints',owner=NULL,lease_until=NULL WHERE status='running' AND lease_until<now()");
  const row=(await db.query("SELECT * FROM generation_jobs WHERE status='queued' AND cancel_requested=false ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1")).rows[0];if(!row)return;
  await db.query("UPDATE generation_jobs SET status='running',owner=$2,lease_until=now()+interval '45 seconds',attempts=attempts+1,updated_at=now() WHERE id=$1",[row.id,owner]);return row;
 });
 if(!job){await delay(1000);continue;}
 active=new AbortController();let ticking=false;
 const heartbeat=setInterval(async()=>{if(ticking)return;ticking=true;try{const r=await pool.query("UPDATE generation_jobs SET lease_until=now()+interval '45 seconds',updated_at=now() WHERE id=$1 AND owner=$2 AND status='running' RETURNING cancel_requested",[job.id,owner]);if(!r.rowCount||r.rows[0].cancel_requested)active?.abort();}catch{active?.abort();}finally{ticking=false;}},5000);
 try{
  await generate(join(resolve(process.env.BOOK_ROOT||'books'),job.book_id),job.stage,active.signal);
  await pool.query("UPDATE generation_jobs SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'succeeded' END,owner=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 AND owner=$2",[job.id,owner]);
 }catch(e){await pool.query("UPDATE generation_jobs SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,error=$3,owner=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 AND owner=$2",[job.id,owner,active.signal.aborted?'Generation interrupted':String(e).replace(/sk-[A-Za-z0-9_-]+/g,'[redacted]').slice(0,1500)]);}finally{clearInterval(heartbeat);active=undefined;}
}
await pool.end();
