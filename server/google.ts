import {GoogleAuth,OAuth2Client} from 'google-auth-library';
import {HttpError} from './db.js';
import type {PlayProvider,VerifiedPurchase} from './ownership.js';
const oauth=new OAuth2Client();
export async function googleReader(token:string){
 if(!process.env.GOOGLE_CLIENT_ID)throw new HttpError(503,'Google sign-in is not configured');
 try{const ticket=await oauth.verifyIdToken({idToken:token,audience:process.env.GOOGLE_CLIENT_ID});const p=ticket.getPayload();if(!p?.sub)throw new Error();return p.sub;}catch{throw new HttpError(401,'Invalid or expired Google ID token');}
}
export async function verifyNotification(token:string){
 if(!process.env.PUBSUB_AUDIENCE||!process.env.PUBSUB_SERVICE_EMAIL)throw new HttpError(503,'Play notifications are not configured');
 try{const t=await oauth.verifyIdToken({idToken:token,audience:process.env.PUBSUB_AUDIENCE});const p=t.getPayload();if(!p?.email_verified||p.email!==process.env.PUBSUB_SERVICE_EMAIL)throw new Error();}catch{throw new HttpError(401,'Invalid notification identity');}
}
export class GooglePlay implements PlayProvider{
 private auth=new GoogleAuth({scopes:['https://www.googleapis.com/auth/androidpublisher']});
 private url(product:string,token:string){return `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(process.env.ANDROID_PACKAGE||'com.bluegrain.books')}/purchases/products/${encodeURIComponent(product)}/tokens/${encodeURIComponent(token)}`;}
 async verify(product:string,token:string):Promise<VerifiedPurchase>{
  try{const client=await this.auth.getClient();const {data}=await client.request<any>({url:this.url(product,token),timeout:20000});
   if(![0,1,2].includes(data.purchaseState))throw new Error('Unrecognized purchase state');
   return {state:data.purchaseState===0?'purchased':data.purchaseState===2?'pending':'revoked',accountId:data.obfuscatedExternalAccountId,acknowledged:data.acknowledgementState===1};
  }catch(e:any){if([404,410].includes(e.response?.status))throw new HttpError(422,'Purchase token is unavailable; entitlement not granted');throw new HttpError(503,'Google Play verification is unavailable');}
 }
 async acknowledge(product:string,token:string){try{const client=await this.auth.getClient();await client.request({url:this.url(product,token)+':acknowledge',method:'POST',data:{},timeout:20000});}catch{throw new HttpError(503,'Purchase recorded; acknowledgement will be retried');}}
}
