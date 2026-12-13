import {pool, transaction, HttpError} from './db.js';
import type {PoolClient} from 'pg';

export async function isAdmin(id:string, db:PoolClient | typeof pool=pool) {
 const {rows:[account]}=await db.query('SELECT is_admin FROM readers WHERE id=$1',[id]);
 return account?.is_admin === true;
}

export async function requireAdmin(id:string) {
 if (!await isAdmin(id)) throw new HttpError(403,'This Google account does not have administrator access');
}

export async function requireAccount(id:string) {
 const result=await pool.query('SELECT 1 FROM readers WHERE id=$1',[id]);
 if (!result.rowCount) throw new HttpError(404,'Narrivoy account not found');
}

export async function deleteAccount(id:string) {
 await transaction(async db=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))',[id]);
  const account=await db.query('SELECT id FROM readers WHERE id=$1 FOR UPDATE',[id]);
  if (!account.rowCount) return;
  await db.query(`INSERT INTO retired_credit_orders(order_hash)
   SELECT encode(sha256(convert_to(order_id,'UTF8')),'hex') FROM credit_grants WHERE reader_id=$1
   ON CONFLICT DO NOTHING`,[id]);
  await db.query(`DELETE FROM credit_allocations WHERE
   spend_id IN (SELECT id FROM credit_spends WHERE reader_id=$1)
   OR order_id IN (SELECT order_id FROM credit_grants WHERE reader_id=$1)`,[id]);
  await db.query('DELETE FROM credit_spends WHERE reader_id=$1',[id]);
  await db.query('DELETE FROM credit_grants WHERE reader_id=$1',[id]);
  await db.query('DELETE FROM memberships WHERE reader_id=$1',[id]);
  await db.query('DELETE FROM credit_pack_purchases WHERE reader_id=$1',[id]);
  await db.query('DELETE FROM purchases WHERE reader_id=$1',[id]);
  await db.query('DELETE FROM free_claims WHERE reader_id=$1',[id]);
  await db.query('DELETE FROM families WHERE owner_id=$1',[id]);
  await db.query('DELETE FROM family_members WHERE reader_id=$1',[id]);
  await db.query('DELETE FROM family_invitations WHERE used_by=$1',[id]);
  await db.query('DELETE FROM readers WHERE id=$1',[id]);
 });
}
