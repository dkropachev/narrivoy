import {timingSafeEqual} from 'node:crypto';
import {createServer, request, type IncomingHttpHeaders} from 'node:http';

const tokenHeader = 'x-narrivoy-worker-token';
const accountHeader = 'x-narrivoy-account-id';
const tokenPattern = /^[a-f\d]{64}$/i;
const accountPattern = /^[a-f\d]{64}$/;
const workerPath = /^\/(?:books|onboarding|jobs|codex)(?:\/[a-z\d-]+)*$/i;

export function workerAccount(headers: IncomingHttpHeaders, token: string | undefined) {
 const received = headers[tokenHeader];
 const account = headers[accountHeader];
 if (!token || !tokenPattern.test(token) || typeof received !== 'string' || !tokenPattern.test(received)
  || typeof account !== 'string' || !accountPattern.test(account)) return;
 return timingSafeEqual(Buffer.from(received), Buffer.from(token)) ? account : undefined;
}

export function studioWorkerServer(studioPort: number, token: string) {
 if (!tokenPattern.test(token)) throw new Error('The studio worker token must be 64 hexadecimal characters');
 return createServer((incoming, response) => {
  const account = workerAccount(incoming.headers, token);
  if (!account) {
   response.writeHead(401, {'content-type': 'application/json', 'cache-control': 'no-store'});
   response.end('{"error":"Unauthorized worker request"}');
   return;
  }

  const path = incoming.url?.replace(/^\/narrivoy-worker(?=\/)/, '') ?? '';
  if (!workerPath.test(path.split('?', 1)[0]) || !['GET', 'POST', 'PUT'].includes(incoming.method ?? '')) {
   response.writeHead(404, {'content-type': 'application/json', 'cache-control': 'no-store'});
   response.end('{"error":"Route not found"}');
   return;
  }

  const headers: IncomingHttpHeaders = {[tokenHeader]: token, [accountHeader]: account};
  for (const name of ['content-type', 'content-length']) {
   if (incoming.headers[name]) headers[name] = incoming.headers[name];
  }
  const upstream = request({
   host: '127.0.0.1', port: studioPort, path: '/admin/api' + path, method: incoming.method, headers,
  }, studio => {
   const replyHeaders: IncomingHttpHeaders = {'cache-control': 'no-store'};
   for (const name of ['content-type', 'content-disposition']) {
    if (studio.headers[name]) replyHeaders[name] = studio.headers[name];
   }
   response.writeHead(studio.statusCode ?? 503, replyHeaders);
   studio.on('error', () => response.destroy());
   studio.pipe(response);
  });
  upstream.on('error', () => {
   if (response.destroyed) return;
   if (response.headersSent) { response.destroy(); return; }
   response.writeHead(503, {'content-type': 'application/json', 'cache-control': 'no-store'});
   response.end('{"error":"The workstation studio is unavailable"}');
  });
  incoming.on('error', () => upstream.destroy());
  response.on('close', () => upstream.destroy());
  incoming.pipe(upstream);
 });
}
