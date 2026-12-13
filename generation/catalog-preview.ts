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
