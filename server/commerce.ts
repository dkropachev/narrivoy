import {HttpError, pool, transaction} from './db.js';
import {accountId, familyReadersSql, grantAdminBook, permanentBooksSql} from './ownership.js';
import {isAdmin} from './account.js';
import {creditBalance, grantCredits, lockWallet, spendCredits, voidCreditOrder} from './wallet.js';

const offerCredits = [2,8];
export const creditPacks = offerCredits.map(credits=>({productId:`narrivoy_credits_${credits}`,credits}));
export const memberships = offerCredits.map(credits=>({productId:`narrivoy_membership_${credits}`,basePlanId:'monthly',credits}));
const legacyPack = {productId:'narrivoy_credits_10',credits:10};
const legacyMembership = {productId:'narrivoy_membership',basePlanId:'monthly',credits:20};
const recognizedPacks = [...creditPacks,legacyPack];
const recognizedMemberships = [...memberships,legacyMembership];

export const creditPackFor = (productId:string=legacyPack.productId)=>recognizedPacks.find(pack=>pack.productId===productId);
export const membershipFor = (productId:string)=>recognizedMemberships.find(plan=>plan.productId===productId);

export type CreditPackReceipt = {
 state:'pending'|'purchased'|'revoked'; accountId?:string; orderId?:string; consumed:boolean;
};
export type MembershipStatus = 'active'|'ending'|'billing'|'pending';
export type MembershipReceipt = {
 productId:string; accountId?:string; accessUntil:Date|null; orderId?:string; acknowledged:boolean; ended:boolean;
 status?:MembershipStatus; nextProductId?:string; linkedToken?:string;
};
export type MembershipOrder = {orderId:string; paid:boolean; voided:boolean};
export interface CommercePlay {
 creditPackReceipt(productId:string, token:string):Promise<CreditPackReceipt>;
 consumeCreditPack(productId:string, token:string):Promise<void>;
 membershipReceipt(token:string):Promise<MembershipReceipt>;
 membershipOrders(productId:string, token:string, orderIds:string[]):Promise<MembershipOrder[]>;
 acknowledgeMembership(productId:string, token:string):Promise<void>;
}

const currentMembershipsSql=`FROM memberships m WHERE reader_id=$1 AND NOT settled
 AND NOT EXISTS (SELECT 1 FROM memberships successor WHERE successor.replaces_token=m.token)`;

export async function membershipAccess(reader:string) {
 const {rows:[row]}=await pool.query(`SELECT MAX(access_until) AS until ${currentMembershipsSql} AND access_until>now()`, [reader]);
 return row.until as Date|null;
}

export async function wallet(reader:string) {
 const [balance, {rows:[subscription]}, administrator]=await Promise.all([
  creditBalance(reader),
  pool.query(`SELECT product_id, status, next_product_id,
   CASE WHEN access_until>now() THEN access_until END AS until
   ${currentMembershipsSql}
   AND (access_until>now() OR status IN ('billing','pending'))
   ORDER BY (access_until>now()) DESC NULLS LAST, access_until DESC NULLS LAST, checked_at DESC LIMIT 1`, [reader]),
  isAdmin(reader),
 ]);
 const memberUntil=subscription?.until ?? null;
 const plan=subscription && (membershipFor(subscription.product_id)??legacyMembership);
 const nextPlan=subscription?.next_product_id && membershipFor(subscription.next_product_id);
 const memberBooks=memberUntil ? await pool.query('SELECT id FROM books WHERE published AND membership_included') : null;
 return {
  balance,isAdmin:administrator,memberUntil,memberBookIds:memberBooks?.rows.map(row=>row.id)??[],
  creditPacks:administrator?[]:creditPacks,memberships:administrator?[]:memberships,
  creditPackProductIds:recognizedPacks.map(pack=>pack.productId),
  membershipProductIds:recognizedMemberships.map(plan=>plan.productId),
  creditPack:legacyPack,membership:legacyMembership,
  currentMembership:plan ? {productId:plan.productId, credits:plan.credits, status:subscription.status, nextCredits:nextPlan?.credits??null} : null,
 };
}

export async function redeemBook(reader:string, book:string, expectedPrice:number) {
 return transaction(async db => {
  await lockWallet(db,reader);
  const {rows:[row]}=await db.query('SELECT credit_price FROM books WHERE id=$1 AND published', [book]);
  if (!row) throw new HttpError(404,'Book is not published');
  if (await isAdmin(reader,db)) {
   await grantAdminBook(db,reader,book);
   return {balance:await creditBalance(reader,db)};
  }
  const owned=await db.query(`WITH eligible AS (${familyReadersSql}) SELECT 1 FROM (${permanentBooksSql}) owned WHERE book_id=$2`, [reader,book]);
  if (!owned.rowCount) {
   if (row.credit_price!==expectedPrice) throw new HttpError(409,'The credit price changed. Refresh the shop and try again.');
   await spendCredits(db,reader,'book',book,row.credit_price);
  }
  return {balance:await creditBalance(reader,db)};
 });
}

async function receiptOwner(reader:string|undefined, verifiedAccount:string|undefined, priorReader:string|undefined) {
 const known = reader ?? priorReader;
 if (known) {
  if (accountId(known)!==verifiedAccount && (priorReader!==known || verifiedAccount!==undefined)) {
   throw new HttpError(403,'Purchase account does not match reader');
  }
  return known;
 }
 if (!verifiedAccount) return undefined;
 const {rows:[row]}=await pool.query('SELECT id FROM readers WHERE play_account_id=$1', [verifiedAccount]);
 return row?.id as string|undefined;
}

export async function recordCreditPack(play:CommercePlay, token:string, productId?:string, reader?:string) {
 const pack=creditPackFor(productId);
 if (!pack) throw new HttpError(422,'Unknown credit pack');
 const {rows:[old]}=await pool.query('SELECT * FROM credit_pack_purchases WHERE token=$1', [token]);
 if (old && reader && old.reader_id!==reader) throw new HttpError(403,'Purchase account does not match reader');
 if (old && old.product_id!==pack.productId) throw new HttpError(422,'Purchase does not match the credit pack');
 if (old?.settled) return;
 const receipt=await play.creditPackReceipt(pack.productId,token);
 const owner=await receiptOwner(reader,receipt.accountId,old?.reader_id);
 if (!owner) return;
 await pool.query('INSERT INTO credit_pack_purchases(token,reader_id,product_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [token,owner,pack.productId]);
 if (receipt.state==='pending') return;
 if (receipt.state==='revoked') {
  if (receipt.orderId) await voidCreditOrder(receipt.orderId);
 } else {
  if (!receipt.orderId) throw new HttpError(503,'Google Play did not return the credit pack order');
  await grantCredits(owner,receipt.orderId,pack.credits);
  if (!receipt.consumed) {
   try { await play.consumeCreditPack(pack.productId,token); }
   catch (error) {
    // Another device or a concurrent Play notification may have completed consumption.
    if (!(await play.creditPackReceipt(pack.productId,token)).consumed) throw error;
   }
  }
 }
 await pool.query('UPDATE credit_pack_purchases SET settled=true WHERE token=$1', [token]);
}

// Google appends ..0 for the first subscription renewal and increases the suffix for later orders.
// Verify every missing order with Play before granting credits, including across notification gaps.
export function ordersToCheck(latest:string, previous?:string):string[] {
 if (latest===previous) return [];
 const sequence=/^(GPA\.\d{4}-\d{4}-\d{4}-\d{5})(?:\.\.(\d+))?$/;
 const end=sequence.exec(latest);
 const start=previous ? sequence.exec(previous) : null;
 if (!end || (previous && (!start || start[1]!==end[1]))) return [latest];
 const from=start ? Number(start[2] ?? -1)+1 : -1;
 const to=Number(end[2] ?? -1);
 if (from>to) return [];
 if (to-from>120) throw new HttpError(503,'Membership order history requires reconciliation');
 return Array.from({length:to-from+1}, (_,i)=>from+i<0 ? end[1] : `${end[1]}..${from+i}`);
}

export async function recordMembership(play:CommercePlay, token:string, reader?:string) {
 const checkedAt=new Date();
 const {rows:[prior]}=await pool.query('SELECT * FROM memberships WHERE token=$1', [token]);
 if (prior && reader && prior.reader_id!==reader) throw new HttpError(403,'Purchase account does not match reader');
 if (prior?.settled) return;
 const receipt=await play.membershipReceipt(token);
 const membership=membershipFor(receipt.productId);
 if (!membership) throw new HttpError(422,'Unknown membership');
 const linked=receipt.linkedToken ? (await pool.query('SELECT reader_id,last_order_id FROM memberships WHERE token=$1',[receipt.linkedToken])).rows[0] : undefined;
 const owner=await receiptOwner(reader,receipt.accountId,prior?.reader_id??linked?.reader_id);
 if (!owner) return;
 if (linked && linked.reader_id!==owner) throw new HttpError(403,'Purchase account does not match reader');
 const status=receipt.status??'active';
 const nextProduct=receipt.nextProductId;
 // The deferred purchase carries the original entitlement until its first paid renewal.
 // The previous token is responsible for its own orders.
 const orderId=nextProduct || receipt.orderId===linked?.last_order_id ? undefined : receipt.orderId;
 const previousOrder=prior?.last_order_id??linked?.last_order_id;
 const firstLinkedOrder=receipt.linkedToken && !previousOrder;
 const newOrders=orderId ? (firstLinkedOrder ? [orderId] : ordersToCheck(orderId,previousOrder)) : [];
 if (newOrders.length) {
  const orders=await play.membershipOrders(membership.productId,token,newOrders);
  for (const order of orders) {
   if (order.voided) await voidCreditOrder(order.orderId);
   else if (order.paid) await grantCredits(owner, order.orderId, membership.credits);
  }
 }
 const replacesToken=!receipt.ended && status!=='pending' ? receipt.linkedToken : undefined;
 await pool.query(`INSERT INTO memberships(token,reader_id,access_until,last_order_id,settled,checked_at,product_id,status,next_product_id,replaces_token)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  ON CONFLICT(token) DO UPDATE SET access_until=excluded.access_until,last_order_id=COALESCE(excluded.last_order_id,memberships.last_order_id),
  settled=excluded.settled,checked_at=excluded.checked_at,product_id=excluded.product_id,status=excluded.status,next_product_id=excluded.next_product_id,
  replaces_token=COALESCE(excluded.replaces_token,memberships.replaces_token)
  WHERE NOT memberships.settled AND memberships.checked_at <= excluded.checked_at AND memberships.reader_id=excluded.reader_id`,
  [token,owner,receipt.accessUntil,orderId,receipt.ended,checkedAt,membership.productId,status,nextProduct,replacesToken]);
 if (receipt.accessUntil && !receipt.acknowledged) await play.acknowledgeMembership(membership.productId,token);
}

export async function reconcileCommerce(play:CommercePlay, reader?:string) {
 const [packs,memberships]=await Promise.all([
  pool.query('SELECT token,reader_id,product_id FROM credit_pack_purchases WHERE NOT settled AND ($1::text IS NULL OR reader_id=$1)', [reader??null]),
  pool.query('SELECT token,reader_id FROM memberships WHERE NOT settled AND ($1::text IS NULL OR reader_id=$1)', [reader??null]),
 ]);
 let failed=false;
 for (const item of packs.rows) {
  try { await recordCreditPack(play,item.token,item.product_id,item.reader_id); } catch { failed=true; }
 }
 for (const item of memberships.rows) {
  try { await recordMembership(play,item.token,item.reader_id); } catch { failed=true; }
 }
 if (failed) throw new HttpError(503,'Some Google Play payments could not be checked. Please try again.');
}
