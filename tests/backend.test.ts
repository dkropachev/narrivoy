import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/app.js';
import {packageStore} from '../server/packages.js';

test('reader API omits studio files, editing and generation routes',async()=>{
 const app=createApp();
 try{
  for(const request of [
   {method:'GET' as const,url:'/admin/'},
   {method:'GET' as const,url:'/admin/api/books'},
   {method:'POST' as const,url:'/admin/api/books/test-book/generate',payload:{stage:'all'}},
   {method:'PUT' as const,url:'/admin/api/books/test-book/scenes',payload:[]},
  ])assert.equal((await app.inject(request)).statusCode,404);
  assert.equal((await app.inject({url:'/me'})).statusCode,401);
  assert.equal((await app.inject({url:'/books/test-book/package'})).statusCode,401);
 }finally{await app.close();}
});

test('local package adapter streams the requested range and rejects paths outside its root',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'faro-store-'));
 try{
  await writeFile(join(directory,'test.bookpack'),'0123456789');
  const store=packageStore(directory),file=await store.open('test.bookpack');
  assert.equal(file.size,10);
  const chunks=[];
  for await(const chunk of file.stream(3,6))chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(),'3456');
  await assert.rejects(store.open('../secret'),/outside/);
 }finally{await rm(directory,{recursive:true,force:true});}
});
