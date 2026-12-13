import {createHash} from 'node:crypto';
import {transaction,pool,HttpError} from './db.js';
import type {PoolClient} from 'pg';
export const accountId=(subject:string)=>createHash('sha256').update(subject).digest('hex');
export async function ensureReader(id:string){
 const playAccount=accountId(id);
 await transaction(async db=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))',[id]);
  await db.query(`WITH registered AS (
  INSERT INTO readers(id,play_account_id,free_claim_limit) VALUES($1,$2,0) ON CONFLICT DO NOTHING
  RETURNING id
 ), backfilled AS (
  UPDATE readers SET play_account_id=$2 WHERE id=$1 AND play_account_id IS NULL
 )
 INSERT INTO credit_grants(order_id,reader_id,amount)
 SELECT $3,id,2 FROM registered WHERE NOT EXISTS (
  SELECT 1 FROM retired_credit_orders WHERE order_hash=encode(sha256(convert_to($3,'UTF8')),'hex')
 )`,[id,playAccount,'signup:'+playAccount]);
 });
}
export async function freeClaimsRemaining(reader:string){
 const {rows:[row]}=await pool.query(`SELECT free_claim_limit -
  (SELECT count(*)::int FROM free_claims WHERE reader_id=readers.id) AS remaining FROM readers WHERE id=$1`,[reader]);
 if (!row) throw new HttpError(404,'Narrivoy account not found');
 return row.remaining as number;
}
export const familyReadersSql=`SELECT $1::text AS reader_id UNION SELECT peer.reader_id FROM family_members me JOIN family_members peer ON peer.family_id=me.family_id WHERE me.reader_id=$1`;
export const permanentBooksSql=`SELECT book_id FROM free_claims WHERE reader_id IN (SELECT reader_id FROM eligible)
 UNION SELECT book_id FROM purchases WHERE reader_id IN (SELECT reader_id FROM eligible) AND state='purchased'
 UNION SELECT book_id FROM admin_book_grants WHERE reader_id IN (SELECT reader_id FROM eligible)
 UNION SELECT reference_id AS book_id FROM credit_spends WHERE reader_id IN (SELECT reader_id FROM eligible) AND purpose='book' AND NOT revoked`;
export async function grantAdminBook(db:PoolClient,reader:string,book:string) {
 await db.query('INSERT INTO admin_book_grants(reader_id,book_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[reader,book]);
}
export async function ownedBookIds(reader:string){
 const r=await pool.query(`WITH eligible AS (${familyReadersSql}) ${permanentBooksSql}`,[reader]);
 return r.rows.map(x=>x.book_id as string);
}
export async function owned(reader:string,book:string){return (await ownedBookIds(reader)).includes(book);}
export async function reconcileFamily(play:PlayProvider,reader:string){
 const readers=await pool.query(familyReadersSql,[reader]);
 for(const r of readers.rows)await reconcile(play,r.reader_id);
}
export async function claimFree(reader:string,book:string){
 return transaction(async db=>{
  // The reader row serializes every distinct claim, including concurrent devices.
  const {rows:[account]}=await db.query('SELECT free_claim_limit,is_admin FROM readers WHERE id=$1 FOR UPDATE',[reader]);
  if (!account) throw new HttpError(404,'Narrivoy account not found');
  const b=await db.query('SELECT id FROM books WHERE id=$1 AND published=true',[book]);if(!b.rowCount)throw new HttpError(404,'Book is not published');
  const claims=await db.query('SELECT book_id,slot FROM free_claims WHERE reader_id=$1',[reader]);
  const shared=await db.query(`WITH eligible AS (${familyReadersSql}) SELECT 1 FROM (${permanentBooksSql}) owned WHERE book_id=$2`,[reader,book]);
  const remaining=account.free_claim_limit-claims.rows.length;
  if(account.is_admin){await grantAdminBook(db,reader,book);return {owned:true,freeRemaining:remaining};}
  if(shared.rowCount)return {owned:true,freeRemaining:remaining};
  if(remaining<=0)throw new HttpError(402,'No free book claims available');
  const slot=[1,2,3].find(x=>!claims.rows.some(c=>c.slot===x));
  await db.query('INSERT INTO free_claims(reader_id,book_id,slot) VALUES($1,$2,$3)',[reader,book,slot]);return {owned:true,freeRemaining:remaining-1};
 });
}
export type VerifiedPurchase={state:'pending'|'purchased'|'revoked';accountId?:string;acknowledged:boolean};
export interface PlayProvider{verify(product:string,token:string):Promise<VerifiedPurchase>;acknowledge(product:string,token:string):Promise<void>}
export async function recordPurchase(reader:string,book:string,token:string,play:PlayProvider){
 const result=await transaction(async db=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[token]);
  const old=(await db.query('SELECT * FROM purchases WHERE token=$1',[token])).rows[0];
  if(old&&(old.reader_id!==reader||old.book_id!==book))throw new HttpError(409,'Purchase belongs to another reader or book');
  const b=(await db.query('SELECT product_id FROM books WHERE id=$1',[book])).rows[0];if(!b)throw new HttpError(404,'Unknown book');
  const verified=await play.verify(b.product_id,token);
  if(verified.accountId!==accountId(reader))throw new HttpError(403,'Purchase account does not match reader');
  // A revoked token is terminal: a stale verification response must not resurrect it.
  const state=old?.state==='revoked'?'revoked':verified.state;
  await db.query(`INSERT INTO purchases(token,reader_id,book_id,state,acknowledged) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(token) DO UPDATE SET state=excluded.state,acknowledged=excluded.acknowledged,checked_at=now()`,[token,reader,book,state,verified.acknowledged]);
  return {...verified,state,product:b.product_id};
 });
 if(result.state==='purchased'&&!result.acknowledged){
  // Durable unacknowledged rows are the outbox; maintenance retries after crashes.
  await play.acknowledge(result.product,token);
  await pool.query('UPDATE purchases SET acknowledged=true WHERE token=$1',[token]);
 }
 return {state:result.state,owned:result.state==='purchased'};
}
export async function reconcile(play:PlayProvider,reader?:string){
 const rows=await pool.query("SELECT reader_id,book_id,token FROM purchases WHERE state<>'revoked' AND ($1::text IS NULL OR reader_id=$1)",[reader||null]);
 for(const row of rows.rows)await recordPurchase(row.reader_id,row.book_id,row.token,play);
}
export async function revokeBookPurchase(token:string){
 await transaction(async db=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[token]);
  await db.query("UPDATE purchases SET state='revoked',checked_at=now() WHERE token=$1 AND state<>'revoked'",[token]);
 });
}
