import {readFile,mkdir,rename,stat} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {resolve,join,dirname} from 'node:path';
import yazl from 'yazl';
import {validateBook} from '../shared/book.js';
import {hash,readJson} from '../shared/io.js';
import {references,validateContents,readPackage} from '../shared/package.js';
export async function pack(root:string,out:string){
 const book=validateBook(await readJson(join(root,'book.json'))),files=new Map<string,Buffer>();
 for(const path of references(book))files.set(path,await readFile(join(root,path)));
 files.set('checksums.json',Buffer.from(JSON.stringify(Object.fromEntries([...files].map(([k,v])=>[k,hash(v)])))));
 validateContents(files);await mkdir(dirname(out),{recursive:true});const zip=new yazl.ZipFile();
 for(const [name,data]of files)zip.addBuffer(data,name,{mtime:new Date('2026-01-01T00:00:00Z')});
 zip.end();await pipeline(zip.outputStream,createWriteStream(out+'.partial'));validateContents(await readPackage(out+'.partial'));await rename(out+'.partial',out);
 return {book,sha256:hash(await readFile(out)),size:(await stat(out)).size};
}
if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){try{
 if(process.argv.includes('--validate')){const p=process.argv.find(x=>x.endsWith('.bookpack'))||'artifacts/la-luz-del-faro-v4.bookpack';const b=validateContents(await readPackage(p));console.log(`Validated ${b.id} v${b.version}`);}
 else{const root=resolve(process.argv[2]||'books/la-luz-del-faro');const b=await readJson(join(root,'book.json'));console.log(await pack(root,resolve(`artifacts/${b.id}-v${b.version}.bookpack`)));}
}catch(e){console.error(String(e));process.exitCode=1;}}
