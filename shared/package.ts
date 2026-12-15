import yauzl from 'yauzl';
import {z} from 'zod';
import {validateBook,assetPath,normalized,narrationEdition,type Book} from './book.js';
import {hash} from './io.js';
const maxSize=200*1024*1024;
export function references(book:Book){
 const visuals=Object.values(book.visuals??{}).flat().flatMap(shot=>[
  shot.image,...(shot.background?[shot.background]:[]),...(shot.stillAfter?[shot.stillAfter]:[]),...(shot.layers??[]).map(layer=>layer.image),
 ]);
 return new Set(['book.json','source.json','narration.json',book.cover,...book.scenes.flatMap(s=>[s.background,...s.layers.map(l=>l.asset)]),
  ...Object.values(book.editions).flatMap(e=>[e.audio,...(e.narrations||[]).map(n=>n.audio)]),...visuals]);
}
export function validateContents(files:Map<string,Buffer>){
 const checks=z.record(z.string(),z.string().regex(/^[a-f0-9]{64}$/)).parse(JSON.parse(files.get('checksums.json')?.toString()||'null'));
 const expected=new Set([...Object.keys(checks),'checksums.json']);if(expected.size!==files.size)throw new Error('Unlisted package entries');
 for(const [name,checksum]of Object.entries(checks))if(hash(files.get(name)||Buffer.alloc(0))!==checksum||!files.has(name))throw new Error('Package checksum mismatch: '+name);
 const book=validateBook(JSON.parse(files.get('book.json')?.toString()||'null'));
 for(const path of references(book))if(!files.has(path)||!checks[path])throw new Error('Missing required package file: '+path);
 if(!files.get('source.json')!.length)throw new Error('Missing original source');
 const source=JSON.parse(files.get('source.json')!.toString());
 if(source.language!==book.sourceLanguage||normalized(source.passages.map((p:any)=>p.text).join(' ')).join(' ')!==normalized(book.editions[book.sourceLanguage]!.passages.map(p=>p.text).join(' ')).join(' '))throw new Error('Source edition differs from original source');
 const evidence=JSON.parse(files.get('narration.json')!.toString());
 for(const [lang,base] of Object.entries(book.editions))for(const narrationId of ['default',...(base.narrations||[]).map(n=>n.id)]){
  const edition=narrationEdition(base,narrationId);
  const proof=narrationId==='default'?evidence.editions?.[lang]:evidence.editions?.[lang]?.narrations?.[narrationId],audio=files.get(edition.audio)!;
  if(!proof||proof.audioSha256!==hash(audio)||normalized(proof.transcript||'').join(' ')!==normalized(edition.passages.map(p=>p.text).join(' ')).join(' '))throw new Error('Narration evidence does not match edition');
  if(audio.length<44||audio.toString('ascii',0,4)!=='RIFF'||audio.toString('ascii',8,12)!=='WAVE'||audio.toString('ascii',36,40)!=='data'||audio.readUInt16LE(20)!==1||audio.readUInt16LE(34)!==16)throw new Error('Unsupported or incomplete narration audio');
  const rate=audio.readUInt32LE(24),channels=audio.readUInt16LE(22),size=audio.readUInt32LE(40);
  if(!rate||!channels||size!==audio.length-44||Math.abs(size/(rate*channels*2)*1000-edition.duration)>2)throw new Error('Narration duration differs from word timeline');
 }
 for(const path of expected)if(path!=='checksums.json'&&path!=='source.json'&&path!=='book.json'&&!assetPath.safeParse(path).success)throw new Error('Invalid asset path');
 return book;
}
export async function readPackage(path:string):Promise<Map<string,Buffer>>{
 return new Promise((resolve,reject)=>yauzl.open(path,{lazyEntries:true,validateEntrySizes:true},(error,zip)=>{
  if(error||!zip)return reject(error);const files=new Map<string,Buffer>();let size=0;
  const fail=(e:unknown)=>{zip.close();reject(e);};zip.on('error',fail);
  zip.on('entry',entry=>{
   if(files.has(entry.fileName)||entry.fileName.includes('\\')||entry.fileName.split('/').some((x:string)=>!x||x==='.'||x==='..')||((entry.externalFileAttributes>>>16)&0xf000)===0xa000)return fail(new Error('Invalid archive entry'));
   size+=entry.uncompressedSize;if(size>maxSize||files.size>=1024)return fail(new Error('Package too large'));
   zip.openReadStream(entry,(err,stream)=>{if(err||!stream)return fail(err);const chunks:Buffer[]=[];let actual=0;stream.on('data',c=>{actual+=c.length;if(actual>entry.uncompressedSize)stream.destroy(new Error('Archive size mismatch'));chunks.push(c);});stream.on('error',fail);stream.on('end',()=>{files.set(entry.fileName,Buffer.concat(chunks));zip.readEntry();});});
  });zip.on('end',()=>resolve(files));zip.readEntry();
 }));
}
