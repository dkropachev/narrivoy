import {z} from 'zod';
import type {Book} from '../shared/book.js';
import {transaction,HttpError} from './db.js';
import {saveCatalogPreview} from './catalog-preview.js';

export const publicationSchema=z.object({
 object:z.string().regex(/^packages\/[a-z0-9][a-z0-9-]{0,95}\/v[1-9][0-9]*\/[a-f0-9]{64}\.bookpack$/),
 sha256:z.string().regex(/^[a-f0-9]{64}$/),
 size:z.number().int().positive().max(200*1024*1024),
});
export type Publication=z.infer<typeof publicationSchema>;

export function catalogMetadata(book:Book){
 return {
  titles:Object.fromEntries(Object.entries(book.editions).map(([language,edition])=>[language,edition.title])),
  author:book.author,
  classification:book.classification,
 };
}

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
