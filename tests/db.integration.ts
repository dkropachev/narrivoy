import {test} from 'node:test';
import {Readable} from 'node:stream';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
process.env.DATABASE_URL=process.env.TEST_DATABASE_URL||process.env.DATABASE_URL||'postgres://books:books@localhost:55432/books';
const {pool}=await import('../server/db.js');
const {claimFree,ensureReader,recordPurchase,owned,accountId,reconcile}=await import('../server/ownership.js');
const {createStudioApp:createApp}=await import('../generation/studio.js');
import type {PlayProvider,VerifiedPurchase} from '../server/ownership.js';
import {fixture} from './fixture.js';
const {registerPublication}=await import('../server/publication.js');

test('PostgreSQL ownership and HTTP integration',async t=>{
 const prefix='test-'+randomUUID(),reader=prefix+'-reader',books=Array.from({length:8},(_,i)=>`${prefix}-b${i}`);
 const dir=await mkdtemp(join(tmpdir(),'books-http-'));
 await pool.query(await readFile(new URL('../server/schema.sql',import.meta.url),'utf8'));
 await ensureReader(reader);
 for(const id of books)await pool.query('INSERT INTO books(id,product_id,published,metadata) VALUES($1,$1,true,$2)',[id,{titles:{en:id,ru:'Тест'},author:'Test'}]);
 let verified:VerifiedPurchase={state:'pending',accountId:accountId(reader),acknowledged:false},acks=0,ackFailure=false;
 const play:PlayProvider={verify:async()=>({...verified}),acknowledge:async()=>{acks++;if(ackFailure)throw Error('Temporary acknowledgement failure');}};
 const app=createApp({authenticate:async token=>token,play,adminToken:'a'.repeat(32),packageRoot:dir});
 try{
  await t.test('publication retries preserve catalog identity and changed content needs a new version',async()=>{
   const book=fixture();book.id=prefix+'-publication';
   // Start with an unpublished source record, as used by the local studio.
   await pool.query('UPDATE books SET published=false WHERE id=$1',[book.id]);
   const publication={object:`packages/${book.id}/v1/${'a'.repeat(64)}.bookpack`,sha256:'a'.repeat(64),size:10};
   await registerPublication(book,publication);
   await registerPublication(book,publication);
   assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM books WHERE id=$1',[book.id])).rows[0].count,1);
   const changed={...publication,object:publication.object.replace('a'.repeat(64),'b'.repeat(64)),sha256:'b'.repeat(64)};
   await assert.rejects(registerPublication(book,changed),/Increase book version/);
   book.version=2;
   await registerPublication(book,{...changed,object:changed.object.replace('/v1/','/v2/')});
   book.version=1;
   await assert.rejects(registerPublication(book,publication),/Increase book version/);
   await assert.rejects(registerPublication(book,{...publication,object:publication.object.replace(book.id,'other-book')}),/does not match/);
  });
  await t.test('20 concurrent distinct claims grant exactly three permanent slots',async()=>{const results=await Promise.allSettled(Array.from({length:20},(_,i)=>claimFree(reader,books[i%books.length])));assert.ok(results.some(r=>r.status==='fulfilled'));const rows=(await pool.query('SELECT * FROM free_claims WHERE reader_id=$1',[reader])).rows;assert.equal(rows.length,3);assert.deepEqual(rows.map(r=>r.slot).sort(),[1,2,3]);await claimFree(reader,rows[0].book_id);assert.equal((await pool.query('SELECT * FROM free_claims WHERE reader_id=$1',[reader])).rowCount,3);});
  const paid=(await pool.query('SELECT id FROM books WHERE id=ANY($1) AND id NOT IN (SELECT book_id FROM free_claims WHERE reader_id=$2)',[books,reader])).rows[0].id;
  const token=prefix+'-purchase';
  await t.test('pending payments grant no ownership and are not acknowledged',async()=>{const r=await recordPurchase(reader,paid,token,play);assert.equal(r.owned,false);assert.equal(await owned(reader,paid),false);assert.equal(acks,0);});
  await t.test('purchased payment persists entitlement before acknowledgement failure and retries',async()=>{verified.state='purchased';ackFailure=true;await assert.rejects(recordPurchase(reader,paid,token,play));assert.equal(await owned(reader,paid),true);assert.equal((await pool.query('SELECT acknowledged FROM purchases WHERE token=$1',[token])).rows[0].acknowledged,false);ackFailure=false;await reconcile(play,reader);assert.equal((await pool.query('SELECT acknowledged FROM purchases WHERE token=$1',[token])).rows[0].acknowledged,true);});
  await t.test('restoration uses the same token without consuming a free slot',async()=>{await recordPurchase(reader,paid,token,play);assert.equal((await pool.query('SELECT * FROM free_claims WHERE reader_id=$1',[reader])).rowCount,3);assert.equal((await pool.query('SELECT * FROM purchases WHERE token=$1',[token])).rowCount,1);});
  await t.test('purchase token cannot be attached to another reader',async()=>{const other=prefix+'-other';await ensureReader(other);await assert.rejects(recordPurchase(other,paid,token,play),/another reader/);});
  await t.test('refund revokes entitlement permanently even after stale response',async()=>{verified.state='revoked';await reconcile(play,reader);assert.equal(await owned(reader,paid),false);verified.state='purchased';assert.equal((await recordPurchase(reader,paid,token,play)).owned,false);});
  await t.test('catalog is public and language filtered, package and admin require authentication',async()=>{assert.equal((await app.inject({url:'/catalog?language=en'})).json().books.length>=8,true);assert.equal((await app.inject({url:'/catalog?language=es'})).json().books.filter((b:any)=>books.includes(b.id)).length,0);assert.equal((await app.inject({url:`/books/${paid}/package`})).statusCode,401);assert.equal((await app.inject({url:'/admin/api/books'})).statusCode,401);assert.equal((await app.inject({url:`/books/${paid}/package`,headers:{authorization:'Bearer '+reader}})).statusCode,403);});
  await t.test('families share verified books, enforce invitations and withdraw sharing on leave',async()=>{
   const {createFamily,inviteToFamily,joinFamily,leaveFamily,familyFor}=await import('../server/family.js');
   const {ownedBookIds}=await import('../server/ownership.js');
   const owner=prefix+'-family-owner',member=prefix+'-family-member',outsider=prefix+'-family-outsider';
   for(const r of [owner,member,outsider])await ensureReader(r);
   await claimFree(owner,books[0]);
   let familyPurchase:VerifiedPurchase={state:'purchased',accountId:accountId(owner),acknowledged:true};
   const familyPlay:PlayProvider={verify:async()=>familyPurchase,acknowledge:async()=>{}};
   await recordPurchase(owner,books[1],prefix+'-family-purchase',familyPlay);
   const family=await createFamily(owner,'Readers','Parent');assert.equal(family?.members.length,1);
   assert.equal(await owned(member,books[0]),false);
   await assert.rejects(inviteToFamily(outsider),/Only the family owner/);
   const invite=await inviteToFamily(owner);
   await joinFamily(member,invite.code,'Child');
   await joinFamily(member,invite.code,'Child'); // Safe retry after a lost response.
   assert.equal((await familyFor(member))?.members.length,2);
   assert.equal(await owned(member,books[0]),true);assert.equal(await owned(member,books[1]),true);
   assert.equal(await owned(outsider,books[0]),false);
   await assert.rejects(joinFamily(outsider,invite.code,'Other'),/already been used/);
   await claimFree(member,books[0]);
   assert.equal((await pool.query('SELECT 1 FROM free_claims WHERE reader_id=$1',[member])).rowCount,0);
   familyPurchase={...familyPurchase,state:'revoked'};
   await recordPurchase(owner,books[1],prefix+'-family-purchase',familyPlay);
   assert.equal(await owned(member,books[1]),false);
   assert.ok((await ownedBookIds(member)).includes(books[0]));
   const expired=await inviteToFamily(owner);
   await pool.query("UPDATE family_invitations SET expires_at=now()-interval '1 minute' WHERE family_id=$1",[family!.id]);
   await assert.rejects(joinFamily(outsider,expired.code,'Other'),/expired/);
   await leaveFamily(member);assert.equal(await owned(member,books[0]),false);assert.equal(await owned(owner,books[0]),true);
   const members=Array.from({length:6},(_,i)=>prefix+'-additional-'+i);
   for(const m of members)await ensureReader(m);
   const invitations=await Promise.all(members.map(()=>inviteToFamily(owner)));
   const results=await Promise.allSettled(members.map((m,i)=>joinFamily(m,invitations[i].code,'Member '+i)));
   assert.equal(results.filter(r=>r.status==='fulfilled').length,5);
   assert.equal((await familyFor(owner))?.members.length,6);
   await leaveFamily(owner);assert.equal(await familyFor(members[0]),null);assert.equal(await owned(owner,books[0]),true);
  });
  await t.test('family HTTP routes require identity and return shared ownership',async()=>{
   const owner=prefix+'-http-owner',member=prefix+'-http-member';
   const request=(who:string,url:string,payload?:object)=>app.inject({method:payload?'POST':'GET',url,headers:{authorization:'Bearer '+who},payload});
   assert.equal((await app.inject({url:'/me/family'})).statusCode,401);
   const created=await request(owner,'/me/family',{name:'Our books',displayName:'Owner'});
   assert.equal(created.statusCode,200);assert.equal(created.json().family.isOwner,true);
   assert.equal((await request(owner,'/me/family',{name:'Duplicate',displayName:'Owner'})).statusCode,409);
   await claimFree(owner,books[0]);
   const invitation=await request(owner,'/me/family/invitations',{});
   assert.equal(invitation.statusCode,200);
   const joined=await request(member,'/me/family/join',{code:invitation.json().code,displayName:'Member'});
   assert.equal(joined.statusCode,200);assert.equal(joined.json().family.members.length,2);assert.equal(joined.json().family.isOwner,false);
   assert.ok((await request(member,'/me/ownership')).json().bookIds.includes(books[0]));
   assert.equal((await request(member,'/me/family/invitations',{})).statusCode,403);
   assert.equal((await request(member,'/me/family/leave',{})).statusCode,200);
   assert.equal((await request(member,'/me/ownership')).json().bookIds.includes(books[0]),false);
   assert.equal((await request(owner,'/me/family/leave',{})).statusCode,200);
  });
  await t.test('owned package resumes by range and rejects invalid ranges',async()=>{const free=(await pool.query('SELECT book_id FROM free_claims WHERE reader_id=$1 LIMIT 1',[reader])).rows[0].book_id;await writeFile(join(dir,'test.bookpack'),'0123456789');await pool.query("UPDATE books SET package_path='test.bookpack',package_sha256=$2,package_size=10 WHERE id=$1",[free,'a'.repeat(64)]);const url=`/books/${free}/package`,headers={authorization:'Bearer '+reader,range:'bytes=4-', 'if-range':'"'+'a'.repeat(64)+'"'};const r=await app.inject({url,headers});assert.equal(r.statusCode,206);assert.equal(r.body,'456789');assert.equal(r.headers['content-range'],'bytes 4-9/10');assert.equal((await app.inject({url,headers:{...headers,range:'bytes=20-'}})).statusCode,416);assert.equal((await app.inject({url,headers:{...headers,'if-range':'"different"'}})).statusCode,200);assert.equal((await app.inject({url,headers:{...headers,'if-none-match':'"'+'a'.repeat(64)+'"'}})).statusCode,304);});
  await t.test('reader API streams cloud storage ranges after ownership checks',async()=>{
   const {createApp:createReaderApp}=await import('../server/app.js');
   const free=(await pool.query('SELECT book_id FROM free_claims WHERE reader_id=$1 LIMIT 1',[reader])).rows[0].book_id;
   const requests:Array<{start?:number;end?:number}>=[];
   let opens=0;
   const readerApp=createReaderApp({authenticate:async token=>token,play,packages:{
    open:async()=>{
     opens++;
     return {size:10,stream:(start,end)=>{
      requests.push({start,end});
      return Readable.from([Buffer.from('0123456789').subarray(start||0,end===undefined?undefined:end+1)]);
     }};
    },
   }});
   try{
    const url=`/books/${free}/package`;
    assert.equal((await readerApp.inject({url})).statusCode,401);
    assert.equal(opens,0);
    const download=await readerApp.inject({url,headers:{authorization:'Bearer '+reader,range:'bytes=4-'}});
    assert.equal(download.statusCode,206);
    assert.equal(download.body,'456789');
    assert.deepEqual(requests,[{start:4,end:9}]);
    assert.equal((await readerApp.inject({url:'/admin/'})).statusCode,404);
   }finally{await readerApp.close();}
  });

 }finally{
  await app.close();await pool.query('DELETE FROM families WHERE owner_id LIKE $1',[prefix+'%']);await pool.query('DELETE FROM purchases WHERE reader_id LIKE $1',[prefix+'%']);await pool.query('DELETE FROM free_claims WHERE reader_id LIKE $1',[prefix+'%']);await pool.query('DELETE FROM books WHERE id=ANY($1)',[[...books,prefix+'-publication']]);await pool.query('DELETE FROM readers WHERE id LIKE $1',[prefix+'%']);await rm(dir,{recursive:true,force:true});await pool.end();
 }
});
