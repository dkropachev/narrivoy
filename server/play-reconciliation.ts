import {pool, HttpError} from './db.js';
import {reconcile, revokeBookPurchase} from './ownership.js';
import {reconcileCommerce} from './commerce.js';
import {voidCreditOrder} from './wallet.js';
import type {GooglePlay} from './google.js';

const hour=60*60*1000;

export async function reconcileVoidedPurchases(play:Pick<GooglePlay,'voidedPurchases'>) {
 const end=Date.now();
 const {rows:[previous]}=await pool.query<{checked_through:Date}>('SELECT checked_through FROM play_voided_purchase_checkpoint WHERE singleton');
 // Play limits the window to 30 days. Overlap successful runs to tolerate delayed records.
 const oldest=end-29*24*hour;
 const start=Math.max(oldest, (previous?.checked_through.getTime()??oldest)-hour);
 if (start>=end) return;
 let token:string|undefined;
 const seen=new Set<string>();
 do {
  const page=await play.voidedPurchases(start,end,token);
  for (const purchase of page.voidedPurchases??[]) {
   if (!purchase.orderId || !purchase.purchaseToken) throw new HttpError(503,'Google Play returned an incomplete voided purchase');
   await voidCreditOrder(purchase.orderId);
   await revokeBookPurchase(purchase.purchaseToken);
  }
  token=page.tokenPagination?.nextPageToken;
  if (token && seen.has(token)) throw new HttpError(503,'Google Play repeated a voided purchase page');
  if (token) seen.add(token);
 } while (token);
 await pool.query(`INSERT INTO play_voided_purchase_checkpoint(checked_through) VALUES($1)
  ON CONFLICT (singleton) DO UPDATE SET checked_through=GREATEST(play_voided_purchase_checkpoint.checked_through,excluded.checked_through)`, [new Date(end)]);
}

export async function reconcilePlay(play:GooglePlay) {
 const results=await Promise.allSettled([reconcile(play),reconcileCommerce(play),reconcileVoidedPurchases(play)]);
 const stages=['book purchases','credits and memberships','voided purchases'];
 const failed=stages.filter((_,index)=>results[index].status==='rejected');
 if (failed.length) throw new Error(`Play reconciliation failed for ${failed.join(', ')}`);
}
