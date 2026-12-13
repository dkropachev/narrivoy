import Fastify,{type FastifyRequest} from 'fastify';
import {z} from 'zod';
import {pool,HttpError} from './db.js';
import {ensureReader,claimFree,freeClaimsRemaining,owned,recordPurchase,revokeBookPurchase,ownedBookIds,reconcileFamily,accountId,type PlayProvider} from './ownership.js';
import {familyFor,createFamily,joinFamily,inviteToFamily,leaveFamily} from './family.js';
import {googleReader,GooglePlay,verifyNotification} from './google.js';
import {language} from '../shared/book.js';
import {packageStore,type PackageStore} from './packages.js';
import {creditPackFor,membershipAccess,reconcileCommerce,recordCreditPack,recordMembership,redeemBook,wallet,type CommercePlay} from './commerce.js';
import {voidCreditOrder} from './wallet.js';
import {deleteAccount,isAdmin,requireAccount} from './account.js';
import {registerAccountPages} from './account-pages.js';
import {registerAdminPortal} from './admin-portal.js';

const purchaseToken=z.string().min(5).max(8192);
const ident=z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/);
const bearer=(header:string|undefined)=>header?.startsWith('Bearer ')?header.slice(7):'';
export type AppOptions={authenticate?:(t:string)=>Promise<string>;play?:PlayProvider;commerce?:CommercePlay;packageRoot?:string;packages?:PackageStore};
export async function authenticateRequest(req:FastifyRequest, auth=googleReader){
 const token=bearer(req.headers.authorization);
 if(!token)throw new HttpError(401,'Sign in to continue');
 return auth(token);
}
export function createApp(options:AppOptions={}){
 const app=Fastify({logger:false,bodyLimit:2*1024*1024});
 const google=new GooglePlay();
 const auth=options.authenticate||googleReader,play=options.play||google,commerce=options.commerce||google;
 const packages=options.packages||packageStore(options.packageRoot);
 const identity=(req:FastifyRequest)=>authenticateRequest(req,auth);
 async function reader(req:FastifyRequest){const id=await identity(req);await requireAccount(id);return id;}
 async function profile(id:string){return {accountId:accountId(id),freeRemaining:await freeClaimsRemaining(id),isAdmin:await isAdmin(id)};}
 app.setErrorHandler((err:any,_req,reply)=>{const status=err instanceof z.ZodError?400:err.statusCode||500;reply.code(status).send({error:status<500?err.message:status===503?err.message:'Operation failed; inspect server configuration and retry'});});
 app.addHook('onSend',async(_req,reply,payload)=>{
  reply.header('X-Content-Type-Options','nosniff');
  if(!reply.hasHeader('Referrer-Policy'))reply.header('Referrer-Policy','no-referrer');
  return payload;
 });
 app.get('/health',async()=>{await pool.query('SELECT 1');return {ok:true};});
 registerAccountPages(app);
 registerAdminPortal(app,identity);
 app.get('/catalog',async req=>{
  const lang=language.parse((req.query as any).language||'en');
  const {rows}=await pool.query(`SELECT b.id,b.metadata,b.version,b.product_id,b.package_sha256,b.package_size,
   b.credit_price,b.membership_included,p.excerpts->$1::text AS excerpt,p.cover_type IS NOT NULL AS has_cover
   FROM books b LEFT JOIN book_catalog_previews p ON p.book_id=b.id AND p.package_sha256=b.package_sha256
   WHERE b.published AND b.metadata->'titles' ? $1 ORDER BY b.id`,[lang]);
  return {books:rows.map(b=>({id:b.id,title:b.metadata.titles[lang],author:b.metadata.author,
   classification:b.metadata.classification ?? null,
   languages:Object.keys(b.metadata.titles),version:b.version,productId:b.product_id,sha256:b.package_sha256,
   size:Number(b.package_size),creditPrice:b.credit_price,membershipIncluded:b.membership_included,
   hasCover:b.has_cover,excerpt:b.excerpt}))};
 });
 app.get('/books/:id/cover',async(req,reply)=>{
  const id=ident.parse((req.params as any).id);
  const {sha256}=z.object({sha256:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.query);
  const {rows:[preview]}=await pool.query(`SELECT p.cover_type,p.cover FROM book_catalog_previews p
   JOIN books b ON b.id=p.book_id AND b.package_sha256=p.package_sha256
   WHERE b.id=$1 AND b.published AND p.package_sha256=$2 AND p.cover_type IS NOT NULL`,[id,sha256]);
  if(!preview)throw new HttpError(404,'Book cover is unavailable');
  return reply.header('Cache-Control','public, max-age=86400').type(preview.cover_type).send(preview.cover);
 });
 app.get('/me',async req=>profile(await identity(req)));
 app.post('/me',async req=>{const id=await identity(req);await ensureReader(id);return profile(id);});
 app.delete('/me',async(req,reply)=>{
  await deleteAccount(await identity(req));
  return reply.code(204).send();
 });
 app.get('/me/ownership',async req=>{const id=await reader(req);await reconcileFamily(play,id);return {bookIds:await ownedBookIds(id)};});
 app.get('/me/wallet',async req=>{
  const id=await reader(req);
  try { await reconcileCommerce(commerce,id); } catch { /* The current balance and access remain available during a Play outage. */ }
  return wallet(id);
 });
 app.post('/me/wallet/credit-packs',async req=>{
  const id=await reader(req),{token,productId}=z.object({token:purchaseToken,productId:z.string().min(1).max(255).optional()}).parse(req.body);
  await recordCreditPack(commerce,token,productId,id);
  return wallet(id);
 });
 app.post('/me/wallet/membership',async req=>{
  const id=await reader(req),{token}=z.object({token:purchaseToken}).parse(req.body);
  await recordMembership(commerce,token,id);
  return wallet(id);
 });
 app.post('/books/:id/redeem',async req=>{
  const id=await reader(req),book=ident.parse((req.params as any).id);
  const {creditPrice}=z.object({creditPrice:z.number().int().positive()}).parse(req.body);
  return redeemBook(id,book,creditPrice);
 });
 app.get('/me/family',async req=>({family:await familyFor(await reader(req))}));
 app.post('/me/family',async req=>{const id=await reader(req);const b=z.object({name:z.string().trim().min(1).max(60),displayName:z.string().trim().min(1).max(80)}).parse(req.body);return {family:await createFamily(id,b.name,b.displayName)};});
 app.post('/me/family/join',async req=>{const id=await reader(req);const b=z.object({code:z.string().trim().regex(/^[A-Za-z0-9_-]{24}$/),displayName:z.string().trim().min(1).max(80)}).parse(req.body);return {family:await joinFamily(id,b.code,b.displayName)};});
 app.post('/me/family/invitations',async req=>inviteToFamily(await reader(req)));
 app.post('/me/family/leave',async req=>{await leaveFamily(await reader(req));return {family:null};});
 app.post('/books/:id/claim',async req=>claimFree(await reader(req),ident.parse((req.params as any).id)));
 app.post('/me/book-purchases/restore',async req=>{
  const id=await reader(req),{token,productId}=z.object({token:purchaseToken,productId:z.string().min(1).max(255)}).parse(req.body);
  const {rows:[book]}=await pool.query('SELECT id FROM books WHERE product_id=$1',[productId]);
  return book ? recordPurchase(id,book.id,token,play) : {owned:false};
 });
 app.post('/books/:id/purchases',async req=>{const id=await reader(req),book=ident.parse((req.params as any).id),{token}=z.object({token:z.string().min(5).max(8192)}).parse(req.body);return recordPurchase(id,book,token,play);});
 app.get('/books/:id/package',async(req,reply)=>{
  const id=await reader(req),book=ident.parse((req.params as any).id);
  const row=(await pool.query('SELECT * FROM books WHERE id=$1 AND published=true',[book])).rows[0];if(!row)throw new HttpError(404,'Package is not published');
  if(!await owned(id,book) && !(row.membership_included && await membershipAccess(id)))throw new HttpError(403,'Unlock this book to download it');
  const file=await packages.open(row.package_path);const size=file.size;if(size!==Number(row.package_size))throw new HttpError(503,'Published package size mismatch');const etag='"'+row.package_sha256+'"';
  reply.header('ETag',etag).header('Accept-Ranges','bytes').header('Cache-Control','private, no-store').type('application/vnd.bluegrain.bookpack');
  if(req.headers['if-none-match']===etag)return reply.code(304).send();
  const range=req.headers.range;
  if(range&&(!req.headers['if-range']||req.headers['if-range']===etag)){
   const m=/^bytes=(\d+)-(\d*)$/.exec(range);if(!m)return reply.code(416).header('Content-Range',`bytes */${size}`).send();
   const start=Number(m[1]),end=m[2]?Math.min(Number(m[2]),size-1):size-1;
   if(!Number.isSafeInteger(start)||start<0||start>=size||end<start)return reply.code(416).header('Content-Range',`bytes */${size}`).send();
   return reply.code(206).header('Content-Range',`bytes ${start}-${end}/${size}`).header('Content-Length',end-start+1).send(file.stream(start,end));
  }
  return reply.header('Content-Length',size).send(file.stream());
 });
 app.post('/play/notifications',async req=>{
  await verifyNotification(bearer(req.headers.authorization));const body=z.object({message:z.object({messageId:z.string().max(256),data:z.string().max(65536)})}).parse(req.body);
  if((await pool.query('SELECT 1 FROM notification_receipts WHERE id=$1',[body.message.messageId])).rowCount)return {ok:true};
  const event=JSON.parse(Buffer.from(body.message.data,'base64').toString());if(event.packageName!==(process.env.ANDROID_PACKAGE||'com.bluegrain.narrivoy'))throw new HttpError(400,'Notification package mismatch');
  const subscription=event.subscriptionNotification, oneTime=event.oneTimeProductNotification, voided=event.voidedPurchaseNotification;
  if (subscription?.purchaseToken) await recordMembership(commerce,subscription.purchaseToken);
  if (oneTime?.purchaseToken && typeof oneTime.sku==='string' && creditPackFor(oneTime.sku)) await recordCreditPack(commerce,oneTime.purchaseToken,oneTime.sku);
  if (voided?.orderId && voided.refundType===1) {
   await voidCreditOrder(voided.orderId);
   if (voided.productType===1 && voided.purchaseToken) await recordMembership(commerce,voided.purchaseToken);
   if (voided.productType===2 && voided.purchaseToken) await revokeBookPurchase(voided.purchaseToken);
  }
  const token=oneTime?.purchaseToken;
  if(token){const old=(await pool.query('SELECT * FROM purchases WHERE token=$1',[token])).rows[0];if(old)await recordPurchase(old.reader_id,old.book_id,token,play);}
  await pool.query('INSERT INTO notification_receipts(id) VALUES($1) ON CONFLICT DO NOTHING',[body.message.messageId]);return {ok:true};
 });
 return app;
}
