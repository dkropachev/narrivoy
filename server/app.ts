import Fastify from 'fastify';
import {z} from 'zod';
import {pool,HttpError} from './db.js';
import {ensureReader,claimFree,owned,recordPurchase,reconcile,ownedBookIds,reconcileFamily,accountId,type PlayProvider} from './ownership.js';
import {familyFor,createFamily,joinFamily,inviteToFamily,leaveFamily} from './family.js';
import {googleReader,GooglePlay,verifyNotification} from './google.js';
import {language} from '../shared/book.js';
import {packageStore,type PackageStore} from './packages.js';

const ident=z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/);
const bearer=(header:string|undefined)=>header?.startsWith('Bearer ')?header.slice(7):'';
export type AppOptions={authenticate?:(t:string)=>Promise<string>;play?:PlayProvider;packageRoot?:string;packages?:PackageStore};
export function createApp(options:AppOptions={}){
 const app=Fastify({logger:false,bodyLimit:2*1024*1024});
 const auth=options.authenticate||googleReader,play=options.play||new GooglePlay();
 const packages=options.packages||packageStore(options.packageRoot);
 async function reader(req:any){const t=bearer(req.headers.authorization);if(!t)throw new HttpError(401,'Sign in to continue');const id=await auth(t);await ensureReader(id);return id;}
 app.setErrorHandler((err:any,_req,reply)=>{const status=err instanceof z.ZodError?400:err.statusCode||500;reply.code(status).send({error:status<500?err.message:status===503?err.message:'Operation failed; inspect server configuration and retry'});});
 app.addHook('onSend',async(_req,reply,payload)=>{reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');return payload;});
 app.get('/health',async()=>{await pool.query('SELECT 1');return {ok:true};});
 app.get('/catalog',async req=>{const lang=language.parse((req.query as any).language||'en');const result=await pool.query('SELECT id,metadata,version,product_id,package_sha256,package_size FROM books WHERE published=true AND metadata->\'titles\' ? $1 ORDER BY id',[lang]);return {books:result.rows.map(b=>({id:b.id,title:b.metadata.titles[lang],author:b.metadata.author,languages:Object.keys(b.metadata.titles),version:b.version,productId:b.product_id,sha256:b.package_sha256,size:Number(b.package_size)}))};});
 app.get('/me',async req=>{const id=await reader(req);const claims=await pool.query('SELECT book_id FROM free_claims WHERE reader_id=$1',[id]);return {accountId:accountId(id),freeRemaining:3-claims.rowCount!};});
 app.get('/me/ownership',async req=>{const id=await reader(req);await reconcileFamily(play,id);return {bookIds:await ownedBookIds(id)};});
 app.get('/me/family',async req=>({family:await familyFor(await reader(req))}));
 app.post('/me/family',async req=>{const id=await reader(req);const b=z.object({name:z.string().trim().min(1).max(60),displayName:z.string().trim().min(1).max(80)}).parse(req.body);return {family:await createFamily(id,b.name,b.displayName)};});
 app.post('/me/family/join',async req=>{const id=await reader(req);const b=z.object({code:z.string().trim().regex(/^[A-Za-z0-9_-]{24}$/),displayName:z.string().trim().min(1).max(80)}).parse(req.body);return {family:await joinFamily(id,b.code,b.displayName)};});
 app.post('/me/family/invitations',async req=>inviteToFamily(await reader(req)));
 app.post('/me/family/leave',async req=>{await leaveFamily(await reader(req));return {family:null};});
 app.post('/books/:id/claim',async req=>claimFree(await reader(req),ident.parse((req.params as any).id)));
 app.post('/books/:id/purchases',async req=>{const id=await reader(req),book=ident.parse((req.params as any).id),{token}=z.object({token:z.string().min(5).max(8192)}).parse(req.body);return recordPurchase(id,book,token,play);});
 app.get('/books/:id/package',async(req,reply)=>{
  const id=await reader(req),book=ident.parse((req.params as any).id);if(!await owned(id,book))throw new HttpError(403,'Unlock this book to download it');
  const row=(await pool.query('SELECT * FROM books WHERE id=$1 AND published=true',[book])).rows[0];if(!row)throw new HttpError(404,'Package is not published');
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
  const event=JSON.parse(Buffer.from(body.message.data,'base64').toString());if(event.packageName!==(process.env.ANDROID_PACKAGE||'com.bluegrain.books'))throw new HttpError(400,'Notification package mismatch');
  const token=event.oneTimeProductNotification?.purchaseToken||event.voidedPurchaseNotification?.purchaseToken;
  if(token){const old=(await pool.query('SELECT * FROM purchases WHERE token=$1',[token])).rows[0];if(old){if(event.voidedPurchaseNotification)await pool.query("UPDATE purchases SET state='revoked',checked_at=now() WHERE token=$1",[token]);else await recordPurchase(old.reader_id,old.book_id,token,play);}}
  await pool.query('INSERT INTO notification_receipts(id) VALUES($1) ON CONFLICT DO NOTHING',[body.message.messageId]);return {ok:true};
 });
 return app;
}
