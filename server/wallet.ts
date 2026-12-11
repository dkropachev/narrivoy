import type {PoolClient} from 'pg';
import {HttpError, pool, transaction} from './db.js';

export async function lockWallet(db:PoolClient, reader:string) {
 await db.query('SELECT id FROM readers WHERE id=$1 FOR UPDATE', [reader]);
}

// A grant can fund several spends. Only live spends reserve credits from a grant.
const remainingCredits = `SELECT g.order_id, g.amount - COALESCE((
 SELECT SUM(a.amount) FROM credit_allocations a JOIN credit_spends s ON s.id=a.spend_id
 WHERE a.order_id=g.order_id AND NOT s.revoked
), 0) AS remaining FROM credit_grants g WHERE g.reader_id=$1 AND NOT g.revoked`;

export async function creditBalance(reader:string, db:PoolClient | typeof pool=pool) {
 const {rows} = await db.query(`SELECT COALESCE(SUM(remaining),0) AS balance FROM (${remainingCredits}) grants`, [reader]);
 return Number(rows[0].balance);
}

// The caller holds the reader lock and commits the debit and its entitlement or job together.
export async function spendCredits(db:PoolClient, reader:string, purpose:string, reference:string, amount:number) {
 const existing = await db.query('SELECT id FROM credit_spends WHERE reader_id=$1 AND purpose=$2 AND reference_id=$3 AND NOT revoked', [reader,purpose,reference]);
 if (existing.rowCount) return;
 const {rows:grants} = await db.query(`${remainingCredits} ORDER BY g.created_at,g.order_id`, [reader]);
 if (grants.reduce((total, grant) => total + Number(grant.remaining), 0) < amount) {
  throw new HttpError(402, 'You need more credits to complete this purchase');
 }
 const {rows:[spend]} = await db.query('INSERT INTO credit_spends(reader_id,purpose,reference_id,amount) VALUES($1,$2,$3,$4) RETURNING id', [reader,purpose,reference,amount]);
 let needed = amount;
 for (const grant of grants) {
  const used = Math.min(needed, Number(grant.remaining));
  if (used > 0) {
   await db.query('INSERT INTO credit_allocations(spend_id,order_id,amount) VALUES($1,$2,$3)', [spend.id,grant.order_id,used]);
   needed -= used;
  }
  if (!needed) break;
 }
}

export async function grantCredits(reader:string, order:string, amount:number) {
 await transaction(async db => {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [order]);
  await lockWallet(db, reader);
  const unavailable = await db.query(`SELECT 1 FROM voided_credit_orders WHERE order_id=$1
   UNION ALL SELECT 1 FROM retired_credit_orders WHERE order_hash=encode(sha256(convert_to($1,'UTF8')),'hex')`, [order]);
  if (!unavailable.rowCount) {
   await db.query('INSERT INTO credit_grants(order_id,reader_id,amount) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [order,reader,amount]);
  }
 });
}

export async function voidCreditOrder(order:string) {
 await transaction(async db => {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [order]);
  await db.query('INSERT INTO voided_credit_orders(order_id) VALUES($1) ON CONFLICT DO NOTHING', [order]);
  const {rows:[grant]} = await db.query('SELECT reader_id FROM credit_grants WHERE order_id=$1', [order]);
  if (!grant) return;
  await lockWallet(db, grant.reader_id);
  await db.query('UPDATE credit_grants SET revoked=true WHERE order_id=$1', [order]);
  await db.query('UPDATE credit_spends SET revoked=true WHERE id IN (SELECT spend_id FROM credit_allocations WHERE order_id=$1)', [order]);
 });
}
