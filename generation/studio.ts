import staticFiles from '@fastify/static';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {mkdir,rename} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {authenticateRequest,createApp,type AppOptions} from '../server/app.js';
import {requireAdmin} from '../server/account.js';
import {adminPageHeaders} from '../server/admin-portal.js';
import {pool,HttpError,transaction} from '../server/db.js';
import {saveCatalogPreview} from '../server/catalog-preview.js';
import {catalogMetadata} from '../server/publication.js';
import {atomicJson,readJson} from '../shared/io.js';
import {validateContents,readPackage} from '../shared/package.js';
import {pack} from './pack.js';
import {bookClassificationSchema,bookSchema,language,assetPath,normalized} from '../shared/book.js';
import {studioCodexSignIn} from './studio-codex.js';
import {registerStudioOnboarding} from './studio-onboarding.js';
const ident=z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/);
const jobStage=z.enum(['text','speech','align','all']);
export function createStudioApp(options:AppOptions & {bookRoot?:string}={}){
 const app=createApp(options);
 const codex=studioCodexSignIn();
 const root=resolve(options.bookRoot||process.env.BOOK_ROOT||'books'),packages=resolve(options.packageRoot||process.env.PACKAGE_ROOT||'artifacts');
 app.addHook('onClose',async()=>{codex.close();});
 app.register(async api=>{
  const identity=new WeakMap<object,string>();
  api.addHook('preHandler',async(req,reply)=>{
   const id=await authenticateRequest(req,options.authenticate);
   await requireAdmin(id);
   identity.set(req,id);
   reply.header('Cache-Control','no-store');
  });
  api.get('/codex',async req=>codex.status(identity.get(req)!));
  api.post('/codex',async req=>codex.start(identity.get(req)!));
  registerStudioOnboarding(api,async()=> (await codex.status('')).status==='signed-in',packages);
  api.get('/books',async()=>({books:(await pool.query('SELECT * FROM books ORDER BY id')).rows}));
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
 app.register(async ui=>{
  ui.addHook('onSend',async(_req,reply,payload)=>{adminPageHeaders(reply);return payload;});
  await ui.register(staticFiles,{root:resolve('generation/admin'),prefix:'/admin/',index:'index.html'});
 });
 return app;
}
