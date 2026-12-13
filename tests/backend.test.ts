import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createStudioApp} from '../generation/studio.js';

test('the studio serves admin routes and streams reader requests through the Rust API proxy',async()=>{
 const requests:Array<{url:string|undefined;authorization:string|undefined;body:string}>=[];
 const reader=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(Buffer.from(chunk));
  requests.push({url:req.url,authorization:req.headers.authorization,body:Buffer.concat(chunks).toString()});
  if(req.url==='/me'){
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({isAdmin:false,accountId:'b'.repeat(64)}));
   return;
  }
  if(req.url==='/admin/sales/'){
   res.writeHead(200,{'content-type':'text/html'}).end('<h1>Book sales</h1>');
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
  assert.match(await (await fetch(origin+'/admin/sales/')).text(),/<h1>Book sales<\/h1>/);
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
   {url:'/admin/sales/',authorization:undefined,body:''},
   {url:'/books/test-book/package',authorization:'Bearer reader',body:''},
   {url:'/me/wallet/membership',authorization:'Bearer reader',body},
  ]);
 }finally{
  await studio.close();
  await new Promise<void>((resolve,reject)=>reader.close(error=>error?reject(error):resolve()));
 }
});
