import staticFiles from '@fastify/static';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir,rename} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import Fastify from 'fastify';
import {readerProxy} from './reader-proxy.js';
import {workerAccount} from './studio-worker.js';
import {pool,HttpError,transaction} from './db.js';
import {catalogMetadata,saveCatalogPreview} from './catalog-preview.js';
import {atomicJson,readJson} from '../shared/io.js';
import {validateContents,readPackage} from '../shared/package.js';
import {pack} from './pack.js';
import {bookClassificationSchema,bookSchema,language,assetPath,normalized} from '../shared/book.js';
import {studioCodexSignIn} from './studio-codex.js';
import {registerStudioOnboarding} from './studio-onboarding.js';
const ident=z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/);
const jobStage=z.enum(['text','speech','align','all']);

function productionSalesUrl(origin:string|undefined){
 if(!origin)return;
 const parsed=new URL(origin);
 if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash){
  throw new Error('BACKOFFICE_SALES_ORIGIN must be an HTTPS origin');
 }
 return new URL('/admin/sales/api',parsed);
}

export function createStudioApp(options:{bookRoot?:string;packageRoot?:string;readerPort?:number;workerToken?:string;workerOnly?:boolean;archivedBooks?:ReadonlySet<string>}={}){
 const productionSales=productionSalesUrl(process.env.BACKOFFICE_SALES_ORIGIN);
 const app=Fastify({logger:false,bodyLimit:2*1024*1024,serverFactory:options.readerPort===undefined?undefined:readerProxy(options.readerPort)});
 app.setErrorHandler((err:any,_req,reply)=>{
  const status=err instanceof z.ZodError?400:err.statusCode||500;
  return reply.code(status).send({error:status<500||status===503?err.message:'Operation failed; inspect server configuration and retry'});
 });
 app.addHook('onSend',async(_req,reply,payload)=>{reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');return payload;});
 const codex=studioCodexSignIn();
 const root=resolve(options.bookRoot||process.env.BOOK_ROOT||'books'),packages=resolve(options.packageRoot||process.env.PACKAGE_ROOT||'artifacts');
 app.addHook('onClose',async()=>{codex.close();});
 app.register(async api=>{
  const identity=new WeakMap<object,string>();
  api.addHook('preHandler',async(req,reply)=>{
   if(req.headers['x-narrivoy-worker-token']!==undefined){
    const account=workerAccount(req.headers,options.workerToken);
    if(!account)throw new HttpError(401,'Unauthorized worker request');
    identity.set(req,account);
    reply.header('Cache-Control','no-store');
    return;
   }
   const authorization=req.headers.authorization;
   if(!authorization?.startsWith('Bearer '))throw new HttpError(401,'Sign in to continue');
   if(options.readerPort===undefined)throw new HttpError(503,'Reader API is unavailable');
   const profile=await fetch(`http://127.0.0.1:${options.readerPort}/me`,{headers:{authorization},redirect:'error'})
    .catch(()=>{throw new HttpError(503,'Reader API is unavailable');});
   if(profile.status===401)throw new HttpError(401,'Sign in to continue');
   if(profile.status===404)throw new HttpError(403,'This Google account does not have administrator access');
   if(!profile.ok)throw new HttpError(503,'Reader API is unavailable');
   const {isAdmin,accountId:id}=z.object({isAdmin:z.boolean(),accountId:z.string().regex(/^[a-f0-9]{64}$/)}).parse(await profile.json());
   if(!isAdmin)throw new HttpError(403,'This Google account does not have administrator access');
   identity.set(req,id);
   reply.header('Cache-Control','no-store');
  });
  api.get('/codex',async req=>codex.status(identity.get(req)!));
  api.post('/codex',async req=>codex.start(identity.get(req)!));
  api.get('/sales',async req=>{
   if(!req.headers.authorization)throw new HttpError(401,'Sign in with an administrator account');
   const url=productionSales??`http://127.0.0.1:${options.readerPort}/admin/sales/api`;
   const response=await fetch(url,{
    headers:{authorization:req.headers.authorization!},redirect:'error',signal:AbortSignal.timeout(15000),
   }).catch(()=>{throw new HttpError(503,'Could not reach the sales API');});
   if(productionSales&&(response.status===401||response.status===403)){
    throw new HttpError(424,'This Google account needs administrator access in the production reader to view live sales.');
   }
   if(response.status===401||response.status===403)throw new HttpError(response.status,'Sign in with an administrator account');
   if(!response.ok)throw new HttpError(503,'Could not load book sales');
   const {books}=await response.json();
   return {books,source:productionSales?'production':'local'};
  });
  registerStudioOnboarding(api,async()=> (await codex.status('')).status==='signed-in',packages,options.archivedBooks);
  api.get('/books',async()=>({books:(await pool.query('SELECT * FROM books ORDER BY id')).rows.filter(book=>!options.archivedBooks?.has(book.id))}));
  api.post('/books/import',async req=>{
   const source=z.object({id:ident,title:z.string().min(1),author:z.string().min(1),classification:bookClassificationSchema.optional(),language:z.literal('es'),version:z.number().int().positive(),passages:z.array(z.object({id:ident,title:z.string(),text:z.string().min(1),beats:z.array(z.object({id:ident,layerId:ident,action:z.enum(['drift','flicker','open','sweep']),phrase:z.string().min(1)})).length(1)})).length(6)}).parse(req.body);
   if(new Set(source.passages.map(p=>p.id)).size!==6)throw new HttpError(400,'Passage IDs must be unique');
   // Import is creation only: existing publication inputs cannot be overwritten.
   await transaction(async db=>{await db.query('INSERT INTO books(id,product_id,metadata) VALUES($1,$2,$3)',[source.id,'book_'+source.id.replaceAll('-','_'),{titles:{es:source.title},author:source.author}]);await atomicJson(join(root,source.id,'source.json'),source);});return {id:source.id};
  });
  api.get('/books/:id/document',async req=>{const id=ident.parse((req.params as any).id);try{return await readJson(join(root,id,'book.json'));}catch(e:any){if(e.code!=='ENOENT')throw e;try{return await readJson(join(root,id,'reader-draft.json'));}catch(e:any){if(e.code!=='ENOENT')throw e;return {source:await readJson(join(root,id,'source.json'))};}}});
  api.get('/books/:id/asset',async(req,reply)=>{const id=ident.parse((req.params as any).id),path=assetPath.parse((req.query as any).path);return reply.type(path.endsWith('.wav')?'audio/wav':'image/png').send(createReadStream(join(root,id,path)));});
  api.put('/books/:id/translations/:language',async req=>{
   const id=ident.parse((req.params as any).id),lang=language.parse((req.params as any).language);
   if(lang==='es')throw new HttpError(400,'Source edits require a new source version');
   const edit=z.object({passageId:ident,text:z.string().min(1),anchorPhrase:z.string().min(1)}).parse(req.body);
   if(!normalized(edit.text).join(' ').includes(normalized(edit.anchorPhrase).join(' ')))throw new HttpError(400,'Scene anchor must occur in the translation');
   const source=await readJson(join(root,id,'source.json'));if(!source.passages.some((p:any)=>p.id===edit.passageId))throw new HttpError(400,'Unknown passage');
   if((await pool.query("SELECT 1 FROM generation_jobs WHERE book_id=$1 AND status IN ('queued','running')",[id])).rowCount)throw new HttpError(409,'Wait for generation before editing');
   const path=join(root,id,'overrides.json');let overrides:any={};try{overrides=await readJson(path);}catch(e:any){if(e.code!=='ENOENT')throw e;}
   overrides[lang]||={};overrides[lang][edit.passageId]=edit;await atomicJson(path,overrides);return {saved:true,requiresGeneration:true};
  });
  api.put('/books/:id/scenes',async req=>{
   const id=ident.parse((req.params as any).id),scenes=bookSchema.shape.scenes.parse(req.body);
   const live=(await pool.query("SELECT 1 FROM generation_jobs WHERE book_id=$1 AND status IN ('queued','running')",[id])).rowCount;if(live)throw new HttpError(409,'Wait for generation to finish before editing scenes');
   const file=join(root,id,'reader-draft.json'),b=await readJson(file);b.scenes=scenes;await atomicJson(file,b);await atomicJson(join(root,id,'scene-overrides.json'),scenes);return {saved:true,requiresGeneration:true};
  });
  api.post('/books/:id/generate',async req=>{const book=ident.parse((req.params as any).id),{stage}=z.object({stage:jobStage}).parse(req.body),id=randomUUID();await pool.query('INSERT INTO generation_jobs(id,book_id,stage) VALUES($1,$2,$3)',[id,book,stage]);return {id};});
  api.get('/jobs',async()=>({jobs:(await pool.query('SELECT id,book_id,stage,status,cancel_requested,error,attempts,created_at,updated_at FROM generation_jobs ORDER BY created_at DESC LIMIT 100')).rows}));
  api.post('/jobs/:id/cancel',async req=>{const id=z.uuid().parse((req.params as any).id);await pool.query("UPDATE generation_jobs SET cancel_requested=true,status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,updated_at=now() WHERE id=$1 AND status IN ('queued','running')",[id]);return {ok:true};});
  api.post('/jobs/:id/retry',async req=>{const old=z.uuid().parse((req.params as any).id),id=randomUUID();const r=await pool.query("INSERT INTO generation_jobs(id,book_id,stage) SELECT $1,book_id,stage FROM generation_jobs WHERE id=$2 AND status IN ('failed','cancelled') RETURNING id",[id,old]);if(!r.rowCount)throw new HttpError(409,'Only failed or cancelled jobs can be retried');return {id};});
  api.post('/books/:id/publish',async req=>{
   const id=ident.parse((req.params as any).id);const live=(await pool.query("SELECT 1 FROM generation_jobs WHERE book_id=$1 AND status IN ('queued','running')",[id])).rowCount;if(live)throw new HttpError(409,'Generation is still active');
   const b=await readJson(join(root,id,'book.json'));if(b.id!==id)throw new HttpError(400,'Book ID mismatch');
   const candidate=`${id}-v${b.version}-${randomUUID()}.bookpack`,out=join(packages,candidate);await mkdir(packages,{recursive:true});
   const result=await pack(join(root,id),out),files=await readPackage(out);
   const book=validateContents(files);
   if(book.id!==id)throw new HttpError(400,'Book ID mismatch');
   const filename=`${id}-v${book.version}-${result.sha256}.bookpack`;
   await transaction(async db=>{
    const previous=(await db.query('SELECT version,published,package_sha256 FROM books WHERE id=$1 FOR UPDATE',[id])).rows[0];
    if(!previous)throw new HttpError(404,'Unknown book');
    if(previous.published&&previous.version>=book.version&&previous.package_sha256!==result.sha256)throw new HttpError(409,'Increase book version before publishing changed content');
    await rename(out,join(packages,filename));
    await db.query('UPDATE books SET metadata=$2,version=$3,published=true,package_path=$4,package_sha256=$5,package_size=$6,updated_at=now() WHERE id=$1',[id,catalogMetadata(book),book.version,filename,result.sha256,result.size]);
    await saveCatalogPreview(db,book,result.sha256,files);
   });
   return {published:true,sha256:result.sha256,size:result.size};
  });
 },{prefix:'/admin/api'});
 if(options.workerOnly)return app;
 app.get('/admin',async(_req,reply)=>reply.redirect('/admin/'));
 app.get('/admin/onboarding.html',async(_req,reply)=>reply.redirect('/admin/#onboarding'));
 app.get('/admin/sales',async(_req,reply)=>reply.redirect('/admin/#sales'));
 app.get('/admin/sales/',async(_req,reply)=>reply.redirect('/admin/#sales'));
 app.get('/admin/auth/config',async(_req,reply)=>{
  const clientId=process.env.GOOGLE_CLIENT_ID??'';
  return reply.header('Cache-Control','no-store').send({clientId:/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)?clientId:null,localStudio:true});
 });
 app.register(async ui=>{
  ui.addHook('onSend',async(req,reply,payload)=>{
   const embedded=req.url.split('?')[0]==='/admin/review-studio/';
   reply.header('Cache-Control','no-store').header('Cross-Origin-Opener-Policy','same-origin-allow-popups')
    .header('Referrer-Policy','strict-origin-when-cross-origin').header('Content-Security-Policy',[
     "default-src 'none'", "base-uri 'none'", embedded?"frame-ancestors 'self'":"frame-ancestors 'none'", "form-action 'none'",
     "script-src 'self' https://accounts.google.com/gsi/client",
     "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
     "font-src 'self'",
     "connect-src 'self' https://accounts.google.com/gsi/", "frame-src 'self' https://accounts.google.com/gsi/",
     "img-src 'self' data: blob:", 'media-src blob:', "manifest-src 'self'",
    ].join('; '));
   return payload;
  });
  await ui.register(staticFiles,{root:fileURLToPath(new URL('./admin',import.meta.url)),prefix:'/admin/',index:'index.html'});
  await ui.register(staticFiles,{root:fileURLToPath(new URL('./onboarding',import.meta.url)),
   prefix:'/admin/review-studio/',index:'index.html',decorateReply:false});
 });
 return app;
}
