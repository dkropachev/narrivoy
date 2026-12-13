import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {readFile} from 'node:fs/promises';
import {requireAdmin} from './account.js';
import {pool} from './db.js';

export function adminPageHeaders(reply:FastifyReply) {
 return reply.header('Cache-Control','no-store')
  .header('Cross-Origin-Opener-Policy','same-origin-allow-popups')
  .header('Referrer-Policy','strict-origin-when-cross-origin')
  .header('Content-Security-Policy',[
   "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
   "script-src 'self' https://accounts.google.com/gsi/client",
   "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
   "connect-src 'self' https://accounts.google.com/gsi/", 'frame-src https://accounts.google.com/gsi/',
   "img-src 'self' data: blob:", 'media-src blob:', "manifest-src 'self'",
  ].join('; '));
}

export function registerAdminPortal(app:FastifyInstance, identity:(request:FastifyRequest)=>Promise<string>) {
 app.get('/admin/auth/config',async (_request,reply)=>{
  const clientId=process.env.GOOGLE_CLIENT_ID??'';
  reply.header('Cache-Control','no-store');
  return {clientId:/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)?clientId:null,
   localStudio:app.hasRoute({method:'GET',url:'/admin/api/onboarding'})};
 });
 for (const [path,file,type] of [
  ['/admin/sales/','index.html','text/html'],
  ['/admin/sales/style.css','style.css','text/css'],
  ['/admin/sales/app.js','app.js','text/javascript'],
  ['/admin/auth.js','auth.js','text/javascript'],
 ]) app.get(path,async (_request,reply)=>adminPageHeaders(reply).type(`${type}; charset=utf-8`)
  .send(await readFile(new URL(`./admin/${file}`,import.meta.url))));
 app.get('/admin/sales/api',async (request,reply)=>{
  reply.header('Cache-Control','no-store');
  await requireAdmin(await identity(request));
  const {rows:books}=await pool.query(`WITH play AS (
   SELECT book_id,COUNT(*) FILTER (WHERE state='purchased')::int AS purchases,
    COUNT(*) FILTER (WHERE state='revoked')::int AS revoked
   FROM purchases GROUP BY book_id
  ), credits AS (
   SELECT reference_id AS book_id,COUNT(*) FILTER (WHERE NOT revoked)::int AS redemptions,
    COALESCE(SUM(amount) FILTER (WHERE NOT revoked),0)::int AS credits_spent,
    COUNT(*) FILTER (WHERE revoked)::int AS reversed
   FROM credit_spends WHERE purpose='book' GROUP BY reference_id
  )
  SELECT b.id, COALESCE(b.metadata->'titles'->>'en',
    (SELECT value FROM jsonb_each_text(b.metadata->'titles') ORDER BY key LIMIT 1),b.id) AS title,
   b.published, COALESCE(play.purchases,0) AS purchases, COALESCE(play.revoked,0) AS revoked,
   COALESCE(credits.redemptions,0) AS redemptions, COALESCE(credits.credits_spent,0) AS "creditsSpent",
   COALESCE(credits.reversed,0) AS reversed
  FROM books b LEFT JOIN play ON play.book_id=b.id LEFT JOIN credits ON credits.book_id=b.id
  ORDER BY COALESCE(play.purchases,0)+COALESCE(credits.redemptions,0) DESC,title,b.id`);
  return {books};
 });
}
