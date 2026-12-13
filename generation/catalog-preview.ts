import {z} from 'zod';
import {transaction,HttpError} from './db.js';
import type {PoolClient} from 'pg';
import type {Book} from '../shared/book.js';

const maxCoverBytes=8*1024*1024;

function imageType(bytes:Buffer) {
 if(bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
 if(bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
 if(bytes.length>=12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp';
 return null;
}

export async function saveCatalogPreview(db:PoolClient,book:Book,sha256:string,files:ReadonlyMap<string,Buffer>) {
 const cover=files.get(book.cover);
 const contentType=cover&&cover.length<=maxCoverBytes?imageType(cover):null;
 const excerpts=Object.fromEntries(Object.entries(book.editions).map(([language,edition])=>{
  const first=edition.passages[0];
  const characters=Array.from(first.text.trim());
  let text=characters.slice(0,600).join('');
  if(characters.length>600)text=(text.replace(/\s+\S*$/u,'')||text).trimEnd()+'…';
  return [language,{title:Array.from(first.title).slice(0,160).join(''),text}];
 }));
 await db.query(`INSERT INTO book_catalog_previews(book_id,package_sha256,cover_type,cover,excerpts)
  VALUES($1,$2,$3,$4,$5) ON CONFLICT(book_id) DO UPDATE SET
  package_sha256=excluded.package_sha256,cover_type=excluded.cover_type,cover=excluded.cover,excerpts=excluded.excerpts`,
  [book.id,sha256,contentType,contentType?cover:null,excerpts]);
}

export function catalogMetadata(book:Book){
 return {
  titles:Object.fromEntries(Object.entries(book.editions).map(([language,edition])=>[language,edition.title])),
  author:book.author,
  classification:book.classification,
 };
}

export const publicationSchema=z.object({
 object:z.string().regex(/^packages\/[a-z0-9][a-z0-9-]{0,95}\/v[1-9][0-9]*\/[a-f0-9]{64}\.bookpack$/),
 sha256:z.string().regex(/^[a-f0-9]{64}$/),
 size:z.number().int().positive().max(200*1024*1024),
});
export type Publication=z.infer<typeof publicationSchema>;

export async function registerPublication(book:Book,input:Publication,files?:ReadonlyMap<string,Buffer>){
 const publication=publicationSchema.parse(input);
 if(publication.object!==`packages/${book.id}/v${book.version}/${publication.sha256}.bookpack`)throw new Error('Package path does not match the validated book');
 return transaction(async db=>{
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['publication:'+book.id]);
  const old=(await db.query('SELECT version,package_sha256,published FROM books WHERE id=$1 FOR UPDATE',[book.id])).rows[0];
  if(old?.published&&(old.version>book.version||(old.version===book.version&&old.package_sha256!==publication.sha256)))throw new HttpError(409,'Increase book version before publishing changed content');
  await db.query(`INSERT INTO books(id,product_id,metadata,version,published,package_path,package_sha256,package_size)
   VALUES($1,$2,$3,$4,true,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET
   metadata=excluded.metadata,version=excluded.version,published=true,package_path=excluded.package_path,
   package_sha256=excluded.package_sha256,package_size=excluded.package_size,updated_at=now()`,
   [book.id,'book_'+book.id.replaceAll('-','_'),catalogMetadata(book),book.version,publication.object,publication.sha256,publication.size]);
  if(files)await saveCatalogPreview(db,book,publication.sha256,files);
  return {id:book.id,version:book.version,sha256:publication.sha256};
 });
}
