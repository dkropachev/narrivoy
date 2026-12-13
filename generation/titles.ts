import {z} from 'zod';
import {resolve,join} from 'node:path';
import {CodexClient} from './codex-transport.js';
import {checkpoint,requireCheckpoint,readJson,atomicJson} from '../shared/io.js';
const schema=z.object({en:z.string().min(1),ru:z.string().min(1)});
const settings={model:'gpt-6.2-sol',reasoningEffort:'high',apiMode:'normal' as const};
export async function titles(client:CodexClient,source:any,root:string,generate:boolean,signal?:AbortSignal){
 const input={sourceTitle:source.title,story:source.passages.map((p:any)=>p.text),settings};const path=join(root,'work/book-titles.json');
 if(!generate)return requireCheckpoint(path,input);
 return checkpoint(path,input,async()=>{
  const draft=schema.parse(JSON.parse((await client.generate('Translate sourceTitle, the title of this WHOLE Spanish book, into English and Russian. story supplies context only; do not invent a new title or return a scene title.',input,z.toJSONSchema(schema),settings,signal)).text));
  return schema.parse(JSON.parse((await client.generate('Validate and correct both translations of the WHOLE BOOK title against sourceTitle. Return concise faithful book titles in English and Russian. Do not return chapter or scene titles.',{...input,draft},z.toJSONSchema(schema),settings,signal)).text));
 });
}
if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){const client=new CodexClient();try{if(!process.argv[2])throw new Error('Usage: node --import tsx generation/titles.ts BOOK_DIR');const root=resolve(process.argv[2]),source=await readJson(join(root,'source.json')),translated=await titles(client,source,root,true);for(const name of ['reader-draft.json','book.json']){try{const path=join(root,name),b=await readJson(path);b.editions.en.title=translated.en;b.editions.ru.title=translated.ru;await atomicJson(path,b);}catch(e:any){if(e.code!=='ENOENT')throw e;}}console.log('Book titles:',translated);}finally{client.close();}}
