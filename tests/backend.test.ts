import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createStudioApp} from '../generation/studio.js';
import {studioWorkerServer} from '../generation/studio-worker.js';

test('the studio serves admin routes and streams reader requests through the Rust API proxy',async()=>{
 const requests:Array<{url:string|undefined;authorization:string|undefined;body:string}>=[];
 const reader=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(Buffer.from(chunk));
  requests.push({url:req.url,authorization:req.headers.authorization,body:Buffer.concat(chunks).toString()});
  if(req.url==='/me'){
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({isAdmin:req.headers.authorization==='Bearer admin',accountId:'b'.repeat(64)}));
   return;
  }
  if(req.url==='/admin/sales/api'){
   res.writeHead(200,{'content-type':'application/json'}).end('{"books":[]}');
   return;
  }
  if(req.headers.range==='bytes=4-'){
   res.writeHead(206,{'content-range':'bytes 4-9/10','content-length':6,'content-type':'application/vnd.bluegrain.bookpack'});
   res.end('456789');
   return;
  }
  res.writeHead(200,{'content-type':'application/json'}).end('{"ok":true}');
 });
 reader.listen(0,'127.0.0.1');
 await once(reader,'listening');
 const address=reader.address();
 assert.ok(address&&typeof address==='object');
 const studio=createStudioApp({readerPort:address.port});
 try{
  const origin=await studio.listen({host:'127.0.0.1',port:0});
  assert.equal((await fetch(origin+'/admin/api/books')).status,401);
  assert.equal(requests.length,0);
  assert.equal((await fetch(origin+'/admin/api/books',{headers:{authorization:'Bearer reader'}})).status,403);
  assert.equal((await (await fetch(origin+'/admin/auth/config')).json()).localStudio,true);
  const backOffice=await fetch(origin+'/admin/');
  assert.ok((await backOffice.text()).includes('<title>Narrivoy back office</title>'));
  for(const [path,location] of [['/admin/sales/','/admin/#sales'],['/admin/onboarding.html','/admin/#onboarding']]){
   const redirect=await fetch(origin+path,{redirect:'manual'});
   assert.equal(redirect.status,302);
   assert.equal(redirect.headers.get('location'),location);
  }
  assert.equal((await fetch(origin+'/admin/api/sales',{headers:{authorization:'Bearer reader'}})).status,403);
  assert.deepEqual(await (await fetch(origin+'/admin/api/sales',{headers:{authorization:'Bearer admin'}})).json(),{books:[],source:'local'});
  const result=await fetch(origin+'/books/test-book/package',{
   headers:{authorization:'Bearer reader',range:'bytes=4-'},
  });
  assert.equal(result.status,206);
  assert.equal(result.headers.get('content-range'),'bytes 4-9/10');
  assert.equal(await result.text(),'456789');
  const body='{"token":"reader-purchase"}';
  const posted=await fetch(origin+'/me/wallet/membership',{
   method:'POST',headers:{authorization:'Bearer reader','content-type':'application/json'},body,
  });
  assert.deepEqual(await posted.json(),{ok:true});
  assert.deepEqual(requests,[
   {url:'/me',authorization:'Bearer reader',body:''},
   {url:'/me',authorization:'Bearer reader',body:''},
   {url:'/me',authorization:'Bearer admin',body:''},
   {url:'/admin/sales/api',authorization:'Bearer admin',body:''},
   {url:'/books/test-book/package',authorization:'Bearer reader',body:''},
   {url:'/me/wallet/membership',authorization:'Bearer reader',body},
  ]);
 }finally{
  await studio.close();
  await new Promise<void>((resolve,reject)=>reader.close(error=>error?reject(error):resolve()));
 }
});

test('studio requires a local admin and forwards only the sales request to the configured production origin',async t=>{
 const production='https://reader.example';
 const previous=process.env.BACKOFFICE_SALES_ORIGIN;
 process.env.BACKOFFICE_SALES_ORIGIN=production;
 const studio=createStudioApp({readerPort:13001});
 if(previous===undefined)delete process.env.BACKOFFICE_SALES_ORIGIN;
 else process.env.BACKOFFICE_SALES_ORIGIN=previous;
 t.after(()=>studio.close());

 let productionAccess=false;
 let salesCalls=0;
 t.mock.method(globalThis,'fetch',async(url:URL|string,options:RequestInit)=>{
  const token=new Headers(options.headers).get('authorization');
  if(String(url)==='http://127.0.0.1:13001/me'){
   return Response.json({isAdmin:token==='Bearer admin',accountId:'a'.repeat(64)});
  }
  assert.equal(String(url),production+'/admin/sales/api');
  assert.equal(token,'Bearer admin');
  assert.equal(options.redirect,'error');
  salesCalls++;
  return productionAccess ? Response.json({books:[]}) : new Response(null,{status:403});
 });

 const sales=(authorization:string)=>studio.inject({url:'/admin/api/sales',headers:{authorization}});
 assert.equal((await sales('Bearer reader')).statusCode,403);
 assert.equal(salesCalls,0);
 assert.equal((await sales('Bearer admin')).statusCode,424);
 productionAccess=true;
 assert.deepEqual((await sales('Bearer admin')).json(),{books:[],source:'production'});
 assert.equal(salesCalls,2);
});


test('the workstation worker accepts only authenticated studio API requests', async t => {
 const token='1'.repeat(64);
 const account='b'.repeat(64);
 const received:Array<{path:string|undefined; headers:unknown}>=[];
 const studio=createServer((req,res)=>{
  received.push({path:req.url,headers:req.headers});
  res.writeHead(200,{'content-type':'application/json','set-cookie':'private=ignored'});
  res.end('{"runs":[]}');
 });
 studio.listen(0,'127.0.0.1');
 await once(studio,'listening');
 t.after(()=>new Promise<void>(resolve=>studio.close(()=>resolve())));
 const address=studio.address();
 assert.ok(address&&typeof address==='object');
 const worker=studioWorkerServer(address.port,token);
 worker.listen(0,'127.0.0.1');
 await once(worker,'listening');
 t.after(()=>new Promise<void>(resolve=>worker.close(()=>resolve())));
 const workerAddress=worker.address();
 assert.ok(workerAddress&&typeof workerAddress==='object');
 const origin='http://127.0.0.1:'+workerAddress.port;
 const auth={'x-narrivoy-worker-token':token,'x-narrivoy-account-id':account};
 assert.equal((await fetch(origin+'/narrivoy-worker/onboarding')).status,401);
 assert.equal((await fetch(origin+'/narrivoy-worker/onboarding',{headers:{...auth,'x-narrivoy-worker-token':'2'.repeat(64)}})).status,401);
 assert.equal((await fetch(origin+'/narrivoy-worker/sales',{headers:auth})).status,404);
 assert.equal(received.length,0);
 const response=await fetch(origin+'/narrivoy-worker/onboarding/test-run/asset?path=source.txt',{
  headers:{...auth,authorization:'Bearer browser-credential',cookie:'browser=cookie'},
 });
 assert.deepEqual(await response.json(),{runs:[]});
 assert.equal(response.headers.get('set-cookie'),null);
 assert.equal(received.length,1);
 assert.equal(received[0].path,'/admin/api/onboarding/test-run/asset?path=source.txt');
 assert.deepEqual(received[0].headers,{
  ...auth,host:'127.0.0.1:'+address.port,connection:'keep-alive',
 });
});
