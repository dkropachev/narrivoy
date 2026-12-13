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
   {method:'GET' as const,url:'/admin/onboarding.html'},
   {method:'GET' as const,url:'/admin/api/onboarding'},
   {method:'POST' as const,url:'/admin/api/books/test-book/generate',payload:{stage:'all'}},
   {method:'PUT' as const,url:'/admin/api/books/test-book/scenes',payload:[]},
  ])assert.equal((await app.inject(request)).statusCode,404);
  assert.equal((await app.inject({url:'/me'})).statusCode,401);
  assert.equal((await app.inject({url:'/admin/sales/api'})).statusCode,401);
  const sales=await app.inject({url:'/admin/sales/'});
  assert.equal(sales.statusCode,200);
  assert.match(sales.body,/<h1>Book sales<\/h1>/);
  assert.equal((await app.inject({url:'/books/test-book/package'})).statusCode,401);
 }finally{await app.close();}
});

test('the Google sign-in page allows provider styles and keeps scripts restricted',async()=>{
 const previous=process.env.GOOGLE_CLIENT_ID;
 process.env.GOOGLE_CLIENT_ID='test.apps.googleusercontent.com';
 const app=createApp();
 try{
  const response=await app.inject({url:'/account-deletion'});
  assert.equal(response.statusCode,200);
  const policy=String(response.headers['content-security-policy']);
  assert.match(policy,/style-src 'unsafe-inline' https:\/\/accounts.google.com\/gsi\/style/);
  assert.match(policy,/img-src data:/);
  assert.match(policy,/script-src 'nonce-[^']+' https:\/\/accounts.google.com\/gsi\/client/);
  const privacy=await app.inject({url:'/privacy'});
  assert.doesNotMatch(String(privacy.headers['content-security-policy']),/unsafe-inline|accounts.google.com/);
 }finally{
  if(previous===undefined)delete process.env.GOOGLE_CLIENT_ID;
  else process.env.GOOGLE_CLIENT_ID=previous;
  await app.close();
 }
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
