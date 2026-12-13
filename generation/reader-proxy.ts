import {createServer,request,type IncomingHttpHeaders,type RequestListener} from 'node:http';

function endToEnd(headers:IncomingHttpHeaders){
 const result={...headers};
 const connection=String(headers.connection||'').toLowerCase().split(',').map(name=>name.trim());
 for(const name of [...connection,'connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']){
  delete result[name];
 }
 return result;
}

export function readerProxy(port:number){
 return (studio:RequestListener)=>createServer((incoming,response)=>{
  const path=incoming.url?.split('?',1)[0];
  const readerAdmin=path==='/admin/auth.js'||path==='/admin/sales'||path?.startsWith('/admin/sales/');
  if(!readerAdmin&&(path==='/admin'||path?.startsWith('/admin/'))){
   studio(incoming,response);
   return;
  }
  const upstream=request({host:'127.0.0.1',port,method:incoming.method,path:incoming.url,headers:endToEnd(incoming.headers)},reader=>{
   response.writeHead(reader.statusCode||502,endToEnd(reader.headers));
   reader.on('error',()=>response.destroy());
   reader.pipe(response);
  });
  upstream.on('error',()=>{
   if(response.destroyed)return;
   if(response.headersSent){response.destroy();return;}
   response.writeHead(502,{'content-type':'application/json','x-content-type-options':'nosniff','referrer-policy':'no-referrer'});
   response.end(JSON.stringify({error:'Reader API is unavailable'}));
  });
  incoming.on('error',()=>upstream.destroy());
  response.on('close',()=>upstream.destroy());
  incoming.pipe(upstream);
 });
}
