import {GoogleAuth,OAuth2Client} from 'google-auth-library';
import {HttpError} from './db.js';
import type {PlayProvider,VerifiedPurchase} from './ownership.js';
import {membershipFor,type CommercePlay,type CreditPackReceipt,type MembershipReceipt,type MembershipOrder,type MembershipStatus} from './commerce.js';
const oauth=new OAuth2Client();
export async function googleReader(token:string){
 if(!process.env.GOOGLE_CLIENT_ID)throw new HttpError(503,'Google sign-in is not configured');
 try{const ticket=await oauth.verifyIdToken({idToken:token,audience:process.env.GOOGLE_CLIENT_ID});const p=ticket.getPayload();if(!p?.sub)throw new Error();return p.sub;}catch{throw new HttpError(401,'Invalid or expired Google ID token');}
}
export async function verifyNotification(token:string){
 if(!process.env.PUBSUB_AUDIENCE||!process.env.PUBSUB_SERVICE_EMAIL)throw new HttpError(503,'Play notifications are not configured');
 try{const t=await oauth.verifyIdToken({idToken:token,audience:process.env.PUBSUB_AUDIENCE});const p=t.getPayload();if(!p?.email_verified||p.email!==process.env.PUBSUB_SERVICE_EMAIL)throw new Error();}catch{throw new HttpError(401,'Invalid notification identity');}
}
export type VoidedPurchase={orderId:string; purchaseToken:string};
export type VoidedPage={voidedPurchases?:VoidedPurchase[]; tokenPagination?:{nextPageToken?:string}};
export class GooglePlay implements PlayProvider,CommercePlay{
 private auth=new GoogleAuth({scopes:['https://www.googleapis.com/auth/androidpublisher']});
 private root(){return `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(process.env.ANDROID_PACKAGE||'com.bluegrain.narrivoy')}`;}
 private url(product:string,token:string){return `${this.root()}/purchases/products/${encodeURIComponent(product)}/tokens/${encodeURIComponent(token)}`;}
 async verify(product:string,token:string):Promise<VerifiedPurchase>{
  try{const client=await this.auth.getClient();const {data}=await client.request<any>({url:this.url(product,token),timeout:20000});
   if(![0,1,2].includes(data.purchaseState))throw new Error('Unrecognized purchase state');
   return {state:data.purchaseState===0?'purchased':data.purchaseState===2?'pending':'revoked',accountId:data.obfuscatedExternalAccountId,acknowledged:data.acknowledgementState===1};
  }catch(e:any){if([404,410].includes(e.response?.status))throw new HttpError(422,'Purchase token is unavailable; entitlement not granted');throw new HttpError(503,'Google Play verification is unavailable');}
 }
 async acknowledge(product:string,token:string){try{const client=await this.auth.getClient();await client.request({url:this.url(product,token)+':acknowledge',method:'POST',data:{},timeout:20000});}catch{throw new HttpError(503,'Purchase recorded; acknowledgement will be retried');}}
 private async commerceRequest<T>(url:string, method:'GET'|'POST'='GET'):Promise<T>{
  try {
   const client=await this.auth.getClient();
   return (await client.request<T>({url,method,data:method==='POST'?{}:undefined,timeout:20000})).data;
  } catch (error:any) {
   if ([404,410].includes(error.response?.status)) throw new HttpError(422,'Google Play purchase record is unavailable');
   throw new HttpError(503,'Google Play verification is unavailable');
  }
 }
 async voidedPurchases(start:number,end:number,pageToken?:string):Promise<VoidedPage>{
  const query=new URLSearchParams({type:'1',startTime:String(start),endTime:String(end)});
  if (pageToken) query.set('token',pageToken);
  return this.commerceRequest(`${this.root()}/purchases/voidedpurchases?${query}`);
 }
 async creditPackReceipt(productId:string,token:string):Promise<CreditPackReceipt>{
  const data=await this.commerceRequest<{purchaseState:number;consumptionState:number;quantity?:number;obfuscatedExternalAccountId?:string;orderId?:string}>(this.url(productId,token));
  const states=['purchased','revoked','pending'] as const;
  const state=states[data.purchaseState];
  if (!state || (data.quantity!==undefined && data.quantity!==1)) throw new HttpError(422,'Unexpected credit pack purchase');
  return {state,accountId:data.obfuscatedExternalAccountId,orderId:data.orderId,consumed:data.consumptionState===1};
 }
 async consumeCreditPack(productId:string,token:string){await this.commerceRequest(this.url(productId,token)+':consume','POST');}
 async membershipReceipt(token:string):Promise<MembershipReceipt>{
  type LineItem = {
   productId:string; expiryTime?:string; latestSuccessfulOrderId?:string;
   offerDetails?:{basePlanId:string}; autoRenewingPlan?:{autoRenewEnabled?:boolean};
   deferredItemReplacement?:{productId:string};
  };
  type Subscription = {
   subscriptionState:string; acknowledgementState:string; linkedPurchaseToken?:string;
   externalAccountIdentifiers?:{obfuscatedExternalAccountId?:string};
   lineItems?:LineItem[];
  };
  const data=await this.commerceRequest<Subscription>(`${this.root()}/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`);
  const expires=(item:LineItem)=>Date.parse(item.expiryTime??'');
  const lines=data.lineItems?.filter(item=>{
   const plan=membershipFor(item.productId);
   return plan && item.offerDetails?.basePlanId===plan.basePlanId && item.autoRenewingPlan;
  });
  // A deferred change carries two lines. The future plan has no expiry until it takes effect.
  const line=lines?.sort((a,b)=>(expires(b)||0)-(expires(a)||0))[0];
  if (!line) throw new HttpError(422,'Purchase is not the Narrivoy membership');
  const expiry=expires(line);
  const state=data.subscriptionState;
  const nextProductId=line.deferredItemReplacement?.productId;
  const paidAccess=['SUBSCRIPTION_STATE_ACTIVE','SUBSCRIPTION_STATE_IN_GRACE_PERIOD','SUBSCRIPTION_STATE_CANCELED'].includes(state);
  let status:MembershipStatus='billing';
  if (state==='SUBSCRIPTION_STATE_PENDING') status='pending';
  else if (state==='SUBSCRIPTION_STATE_CANCELED' || (state==='SUBSCRIPTION_STATE_ACTIVE' && line.autoRenewingPlan?.autoRenewEnabled===false && !nextProductId)) status='ending';
  else if (state==='SUBSCRIPTION_STATE_ACTIVE') status='active';
  return {
   productId:line.productId,
   accountId:data.externalAccountIdentifiers?.obfuscatedExternalAccountId,
   accessUntil:paidAccess && Number.isFinite(expiry) ? new Date(expiry) : null,
   orderId:line.latestSuccessfulOrderId,
   acknowledged:data.acknowledgementState==='ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
   ended:['SUBSCRIPTION_STATE_EXPIRED','SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED'].includes(state),
   status,nextProductId,linkedToken:data.linkedPurchaseToken,
  };
 }
 async membershipOrders(productId:string,token:string,orderIds:string[]):Promise<MembershipOrder[]>{
  type Order = {orderId:string; purchaseToken:string; state:string; total?:{units?:string;nanos?:number}; lineItems?:Array<{productId:string;subscriptionDetails?:{basePlanId:string}}>};
  const plan=membershipFor(productId);
  if (!plan) throw new HttpError(422,'Unknown membership');
  const query=new URLSearchParams(orderIds.map(order=>['orderIds',order]));
  const {orders}=await this.commerceRequest<{orders:Order[]}>(`${this.root()}/orders:batchGet?${query}`);
  return orderIds.map(id=>{
   const order=orders?.find(item=>item.orderId===id);
   if (!order || order.purchaseToken!==token || !order.lineItems?.some(item=>item.productId===plan.productId && item.subscriptionDetails?.basePlanId===plan.basePlanId)) {
    throw new HttpError(503,'Google Play did not confirm the membership order');
   }
   if (order.state==='PENDING' || order.state==='STATE_UNSPECIFIED') throw new HttpError(503,'Membership payment is still processing');
   const paid=['PROCESSED','PARTIALLY_REFUNDED','PENDING_REFUND'].includes(order.state) && (Number(order.total?.units??0)>0 || (order.total?.nanos??0)>0);
   return {orderId:id,paid,voided:order.state==='REFUNDED'};
  });
 }
 async acknowledgeMembership(productId:string,token:string){
  await this.commerceRequest(`${this.root()}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`,'POST');
 }
}
