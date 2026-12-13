import {test} from 'node:test';
import {Readable} from 'node:stream';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
process.env.DATABASE_URL=process.env.TEST_DATABASE_URL||process.env.DATABASE_URL||'postgres://books:books@localhost:55432/books';
const {pool}=await import('../server/db.js');
const {claimFree,ensureReader,recordPurchase,owned,accountId,reconcile}=await import('../server/ownership.js');
const {createStudioApp:createApp}=await import('../generation/studio.js');
import type {PlayProvider,VerifiedPurchase} from '../server/ownership.js';
import {validateBook} from '../shared/book.js';
import {fixture} from './fixture.js';
import {wav} from '../generation/narration.js';
import {readPackage,validateContents} from '../shared/package.js';
import {hash} from '../shared/io.js';
const {registerPublication}=await import('../server/publication.js');
const existingReader=(id:string)=>pool.query('INSERT INTO readers(id) VALUES($1)',[id]);

test('PostgreSQL ownership and HTTP integration',async t=>{
 const prefix='test-'+randomUUID(),reader=prefix+'-reader',books=Array.from({length:8},(_,i)=>`${prefix}-b${i}`);
 const dir=await mkdtemp(join(tmpdir(),'books-http-'));
 await pool.query(await readFile(new URL('../server/schema.sql',import.meta.url),'utf8'));
 await existingReader(reader);
 for(const id of books)await pool.query('INSERT INTO books(id,product_id,published,metadata) VALUES($1,$1,true,$2)',[id,{titles:{en:id,ru:'Тест'},author:'Test'}]);
 let verified:VerifiedPurchase={state:'pending',accountId:accountId(reader),acknowledged:false},acks=0,ackFailure=false;
 const play:PlayProvider={verify:async()=>({...verified}),acknowledge:async()=>{acks++;if(ackFailure)throw Error('Temporary acknowledgement failure');}};
 const previousRuns=process.env.BOOK_ONBOARD_RUNS_DIR;
 process.env.BOOK_ONBOARD_RUNS_DIR=join(dir,'runs');
 const app=createApp({authenticate:async token=>token,play,packageRoot:dir});
 try{
  await t.test('studio sends the manuscript to the local workflow and publishes a validated reader package',async()=>{
   const administrator=prefix+'-onboarding-admin';
   const bookId=prefix+'-onboarding';
   const id=`${bookId}-123`;
   const folder=join(dir,'runs',id),bundle=join(folder,'bundle'),cli=join(dir,'bin');
   const oldPath=process.env.PATH;
   const headers={authorization:`Bearer ${administrator}`};
   const request=(method:'GET'|'POST',route:string,payload?:object|Buffer,contentType?:string)=>
    app.inject({method,url:'/admin/api/onboarding'+route,headers:contentType?{...headers,'content-type':contentType}:headers,payload});
   await ensureReader(administrator);
   await pool.query('UPDATE readers SET is_admin=true WHERE id=$1',[administrator]);
   await mkdir(bundle,{recursive:true});
   await mkdir(cli);
   await writeFile(join(cli,'codex'),`#!/bin/sh\nif [ "$*" = 'login status' ]; then echo 'Logged in using ChatGPT'; else exit 1; fi\n`,{mode:0o700});
   process.env.PATH=`${cli}:${oldPath}`;
   try {
    assert.equal((await app.inject('/admin/auth/config')).json().localStudio,true);
    assert.equal((await app.inject('/admin/api/onboarding')).statusCode,401);
    const {runs}= (await request('GET','')).json();
    assert.deepEqual(runs,[]);
    const clip='11111111-2222-4333-8444-555555555555';
    const manuscript='Campana\n\nSonó la campana.';
    const onboarding={bookId,sourceLanguage:'es',name:'campana.txt',manuscript:Buffer.from(manuscript).toString('base64')};
    const take={language:'es',persona:'fixture-voice',reference:`https://suno.com/song/${clip}`};
    assert.equal((await request('POST','',{...onboarding,narrations:[{...take,language:'ru'}]})).statusCode,400);
    const launched=await request('POST','',{...onboarding,narrations:[take]});
    assert.equal(launched.statusCode,202,launched.body);
    const launchedId=launched.json().id;
    let live;
    for(let attempt=0;attempt<100;attempt++) {
     const response=await request('GET',`/${launchedId}`);
     assert.equal(response.statusCode,200,response.body);
     live=response.json();
     if(!live.running)break;
     await delay(100);
    }
    assert.equal(live?.running,false);
    assert.equal(live?.stages.find((stage:{name:string})=>stage.name==='extract')?.status,'complete');
    assert.equal(await readFile(join(dir,'runs',launchedId,'input','manuscript.txt'),'utf8'),manuscript);
    const wrongClip='99999999-2222-4333-8444-555555555555';
    assert.equal((await request('POST',`/${launchedId}/resume`,{clip:wrongClip})).statusCode,409);

    const artwork='0001-cover.png';
    const script=manuscript;
    const timings=[...script.matchAll(/[\p{L}]+/gu)].map((match,i)=>({
     start:Buffer.byteLength(script.slice(0,match.index)),end:Buffer.byteLength(script.slice(0,match.index)+match[0]),
     startMs:i*100,endMs:(i+1)*100,
    }));
    const audio=wav(Buffer.alloc(48000),24000,1);
    const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=','base64');
    const previewFiles:Record<string,string|Buffer>={'source.txt':script,'source-manifest.json':'{}','story.txt':script,
     'production.json':JSON.stringify({sourceSections:[{source:{location:'Campana'},passages:[script]}]}),
     [artwork]:image,'narration.wav':audio,'sound.wav':audio,'music.wav':audio,
     'timeline.json':JSON.stringify({durationMs:1000,sound:[],music:[],
      passages:[{section:1,passage:1,startMs:0,endMs:1000,clipId:clip,script,timings}],
     }),
    };
    const bundleIndex=JSON.stringify({source:'source.txt',sourceManifest:'source-manifest.json',audioReview:'fixture',incompleteStories:[],
     stories:[{id:'story-001',title:'Campana',source:'story.txt',metadata:'production.json',illustrations:[artwork],cueAssets:[],
      narrations:[{language:'es',persona:'fixture-voice',narration:'narration.wav',sound:'sound.wav',music:'music.wav',timeline:'timeline.json'}],
     }],
    });
    await writeFile(join(folder,'manifest.json'),JSON.stringify({runId:id,sourceName:'campana.txt',config:{bookId,sourceLanguage:'es'},stages:{
     bundle:{status:'complete',output:{path:'bundle/index.json',sha256:hash(bundleIndex)},
      artifacts:Object.entries(previewFiles).map(([path,body])=>({path:`bundle/${path}`,sha256:hash(body)})),
     },
    }}));
    await writeFile(join(bundle,'index.json'),bundleIndex);
    await Promise.all(Object.entries(previewFiles).map(([path,body])=>writeFile(join(bundle,path),body)));
    assert.equal((await request('GET',`/${id}/asset?path=source.txt`)).body,manuscript);
    assert.equal((await request('GET',`/${id}/asset?path=..%2Fmanifest.json`)).statusCode,404);
    const archive=await request('GET',`/${id}/bundle`);
    assert.equal(archive.statusCode,200);
    assert.equal(archive.rawPayload.subarray(0,2).toString(),'PK');
    await writeFile(join(bundle,'source.txt'),'changed');
    assert.equal((await request('GET',`/${id}/bundle`)).statusCode,409);
    await writeFile(join(bundle,'source.txt'),manuscript);
    const details={author:'Test author',version:1};
    const published=await request('POST',`/${id}/publish`,details);
    assert.equal(published.statusCode,201,published.body);
    const publication=published.json();
    assert.equal(publication.id,bookId);
    assert.equal((await request('GET',`/${id}`)).json().publication.id,bookId);
    assert.deepEqual((await request('POST',`/${id}/publish`,details)).json(),publication);
    assert.equal((await request('POST',`/${id}/publish`,{...details,author:'Changed author'})).statusCode,409);
    const catalog=(await app.inject('/catalog?language=es')).json().books.find((book:{id:string})=>book.id===bookId);
    assert.deepEqual(catalog.languages,['es']);
    assert.equal(catalog.hasCover,true);
    assert.deepEqual(catalog.excerpt,{title:'Campana',text:script});
    assert.equal((await app.inject({method:'POST',url:`/books/${bookId}/claim`,headers})).statusCode,200);
    const download=await app.inject({method:'GET',url:`/books/${bookId}/package`,headers});
    assert.equal(download.statusCode,200);
    assert.equal(hash(download.rawPayload),publication.sha256);
    const archivePath=join(dir,'download.bookpack');
    await writeFile(archivePath,download.rawPayload);
    const installed=validateContents(await readPackage(archivePath));
    assert.equal(installed.formatVersion,2);
    assert.equal(installed.editions.es?.passages[0].words[1].text,'Sonó');
    assert.equal(installed.editions.es?.passages[0].words[1].start,100);
   } finally {
    process.env.PATH=oldPath;
    await pool.query('DELETE FROM books WHERE id=$1',[bookId]);
   }
  });
  await t.test('administrators can claim any published book and share it without a purchase or wallet debit',async()=>{
   const administrator=prefix+'-admin',member=prefix+'-admin-member';
   await ensureReader(administrator);
   await ensureReader(member);
   const request=(subject:string, method:'GET'|'POST',url:string,payload?:object)=>app.inject({method,url,payload,headers:{authorization:'Bearer '+subject}});
   for (const url of ['/admin/sales/api','/admin/api/books','/admin/api/codex']) {
    assert.equal((await app.inject(url)).statusCode,401);
    assert.equal((await request(member,'GET',url)).statusCode,403);
   }
   await pool.query('UPDATE readers SET is_admin=true WHERE id=$1',[administrator]);
   const overview=await request(administrator,'GET','/admin/sales/api');
   assert.equal(overview.statusCode,200);
   assert.equal(overview.headers['cache-control'],'no-store');
   assert.equal((await request(administrator,'GET','/admin/api/books')).statusCode,200);
   assert.equal((await request(administrator,'GET','/me')).json().isAdmin,true);
   const wallet=await request(administrator,'GET','/me/wallet');
   assert.equal(wallet.json().isAdmin,true);
   assert.deepEqual(wallet.json().creditPacks,[]);
   assert.equal((await request(administrator,'POST','/me/family',{name:'Reading family',displayName:'Admin'})).statusCode,200);
   const {code}=(await request(administrator,'POST','/me/family/invitations')).json();
   assert.equal((await request(member,'POST','/me/family/join',{code,displayName:'Reader'})).statusCode,200);
   const claims=await Promise.all(books.flatMap(id=>[
    request(administrator,'POST',`/books/${id}/claim`,{}),request(administrator,'POST',`/books/${id}/redeem`,{creditPrice:99}),
   ]));
   assert.ok(claims.every(response=>response.statusCode===200));
   assert.equal((await pool.query('SELECT 1 FROM admin_book_grants WHERE reader_id=$1',[administrator])).rowCount,books.length);
   for(const table of ['free_claims','credit_spends','purchases']) assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE reader_id=$1`,[administrator])).rowCount,0);
   assert.deepEqual((await request(administrator,'GET','/admin/sales/api')).json(),overview.json());
   assert.equal((await request(administrator,'GET','/me/wallet')).json().balance,wallet.json().balance);
   assert.deepEqual((await request(member,'GET','/me/ownership')).json().bookIds.sort(),[...books].sort());
   await pool.query('UPDATE readers SET is_admin=false WHERE id=$1',[administrator]);
   assert.equal((await request(administrator,'GET','/admin/sales/api')).statusCode,403);
   assert.equal((await request(administrator,'GET','/admin/api/books')).statusCode,403);
   await request(member,'POST','/me/family/leave');
   assert.deepEqual((await request(member,'GET','/me/ownership')).json().bookIds,[]);
   assert.deepEqual((await request(administrator,'GET','/me/ownership')).json().bookIds.sort(),[...books].sort());
   await request(administrator,'POST','/me/family/leave');
  });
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
  await t.test('catalog lists title prices, classification and public previews while the package stays gated',async()=>{
   const book=validateBook({...fixture(),id:prefix+'-preview',classification:{audiences:['kids','teens'],type:'novel'}});
   const sha256='c'.repeat(64);
   const cover=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jgpgAAAAASUVORK5CYII=','base64');
   const publication={object:`packages/${book.id}/v1/${sha256}.bookpack`,sha256,size:10};
   await registerPublication(book,publication);
   let catalog=(await app.inject({url:'/catalog?language=en'})).json().books;
   assert.equal(catalog.find((entry:any)=>entry.id===book.id).hasCover,false);
   await registerPublication(book,publication,new Map([[book.cover,cover]]));
   await pool.query('UPDATE books SET credit_price=3 WHERE id=$1',[book.id]);
   const coverUrl=`/books/${book.id}/cover?sha256=${sha256}`;
   const image=await app.inject({url:coverUrl});
   assert.equal(image.statusCode,200);
   assert.equal(image.headers['content-type'],'image/png');
   assert.deepEqual(image.rawPayload,cover);
   assert.equal((await app.inject({url:coverUrl.replace(sha256,'d'.repeat(64))})).statusCode,404);
   for(const language of ['en','ru'] as const){
    catalog=(await app.inject({url:`/catalog?language=${language}`})).json().books;
    const entry=catalog.find((row:any)=>row.id===book.id);
    const first=book.editions[language]!.passages[0];
    assert.equal(entry.creditPrice,3);
    assert.equal(entry.hasCover,true);
    assert.deepEqual(entry.excerpt,{title:first.title,text:first.text});
    assert.deepEqual(entry.classification,{audiences:['kids','teens'],type:'novel'});
    const unclassified=catalog.find((row:any)=>row.id===books[0]);
    assert.equal(unclassified.creditPrice,1);
    assert.equal(unclassified.classification,null);
   }
   assert.equal((await app.inject({url:`/books/${book.id}/package`})).statusCode,401);
   await pool.query('UPDATE books SET published=false WHERE id=$1',[book.id]);
   assert.equal((await app.inject({url:coverUrl})).statusCode,404);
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
   for(const r of [owner,member,outsider])await existingReader(r);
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
   await existingReader(owner);
   await existingReader(member);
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

  await t.test('credit packs retry safely, paid renewals grant once, and books survive cancellation',async()=>{
   const {createApp:createReaderApp}=await import('../server/app.js');
   const {creditPackFor,membershipFor}=await import('../server/commerce.js');
   const creditPack=creditPackFor()!, membership=membershipFor('narrivoy_membership')!;
   const {voidCreditOrder}=await import('../server/wallet.js');
   const customer=prefix+'-wallet', order='GPA.1122-3344-5566-77889';
   const packToken=prefix+'-pack',memberToken=prefix+'-membership';
   const packOrder=prefix+'-pack-order';
   let packState:'purchased'|'pending'='pending',consumed=false,consumeFailure=true;
   let accessUntil:Date|null=new Date(Date.now()+1000*60*60),latestOrder=order,ended=false,acknowledged=false;
   const knownOrders:string[][]=[];
   const app=createReaderApp({authenticate:async token=>token,play,packageRoot:dir,commerce:{
    creditPackReceipt:async()=>({state:packState,accountId:accountId(customer),orderId:packOrder,consumed}),
    consumeCreditPack:async()=>{if(consumeFailure)throw new Error('temporary consume failure');consumed=true;},
    membershipReceipt:async()=>({productId:membership.productId,accountId:accountId(customer),accessUntil,orderId:latestOrder,acknowledged,ended}),
    acknowledgeMembership:async()=>{acknowledged=true;},
    membershipOrders:async(_,__,ids)=>{knownOrders.push(ids);return ids.map(orderId=>({orderId,paid:true,voided:false}));},
   }});
   const request=(url:string,payload?:object,who=customer)=>app.inject({method:payload?'POST':'GET',url,headers:{authorization:'Bearer '+who},payload});
   const readerWallet=async()=>(await request('/me/wallet')).json();
   const book=books[7], memberBook=books[6];
   try{
    await existingReader(customer);
    await ensureReader(prefix+'-wallet-other');
    await writeFile(join(dir,'test.bookpack'),'0123456789');
    await pool.query('UPDATE books SET credit_price=6 WHERE id=ANY($1)',[[book,memberBook]]);
    await pool.query("UPDATE books SET package_path='test.bookpack',package_sha256=$2,package_size=10 WHERE id=$1",[memberBook,'a'.repeat(64)]);
    assert.equal((await request(`/books/${memberBook}/package`)).statusCode,403);
    assert.equal((await request('/me/wallet/credit-packs',{token:packToken})).json().balance,0);
    assert.equal((await request('/me/wallet/credit-packs',{token:packToken},prefix+'-wallet-other')).statusCode,403);
    packState='purchased';
    assert.equal((await request('/me/wallet/credit-packs',{token:packToken})).statusCode,500);
    consumeFailure=false;
    assert.equal((await readerWallet()).balance,creditPack.credits);
    assert.equal(consumed,true);
    assert.equal((await request('/me/wallet/credit-packs',{token:packToken})).json().balance,creditPack.credits);
    assert.equal((await request(`/books/${book}/redeem`,{creditPrice:5})).statusCode,409);
    const redeemed=await Promise.all(Array.from({length:4},()=>request(`/books/${book}/redeem`,{creditPrice:6})));
    for(const response of redeemed)assert.equal(response.json().balance,creditPack.credits-6);
    assert.equal(await owned(customer,book),true);
    assert.equal((await readerWallet()).balance,4);
    assert.equal((await request(`/books/${memberBook}/redeem`,{creditPrice:6})).statusCode,402);
    assert.equal((await request('/me/wallet/membership',{token:memberToken})).json().balance,4+membership.credits);
    assert.equal(acknowledged,true);
    assert.ok((await readerWallet()).memberBookIds.includes(memberBook));
    assert.equal(await owned(customer,memberBook),false);
    assert.equal((await request(`/books/${memberBook}/package`)).statusCode,200);
    latestOrder=order+'..1';
    assert.equal((await readerWallet()).balance,4+3*membership.credits);
    assert.deepEqual(knownOrders,[[order],[order+'..0',order+'..1']]);
    assert.equal((await readerWallet()).balance,4+3*membership.credits);
    assert.equal((await request(`/books/${memberBook}/redeem`,{creditPrice:6})).json().balance,3*membership.credits-2);
    accessUntil=null;ended=true;
    assert.deepEqual((await readerWallet()).memberBookIds,[]);
    assert.equal((await request(`/books/${memberBook}/package`)).statusCode,200);
    assert.equal((await readerWallet()).balance,3*membership.credits-2);
    await voidCreditOrder(packOrder);
    assert.equal((await readerWallet()).balance,3*membership.credits);
    assert.equal(await owned(customer,book),false);
    assert.equal(await owned(customer,memberBook),false);
    assert.equal((await request(`/books/${memberBook}/package`)).statusCode,403);
   }finally{
    await app.close();
    await pool.query('DELETE FROM credit_allocations WHERE spend_id IN (SELECT id FROM credit_spends WHERE reader_id=$1)',[customer]);
    await pool.query('DELETE FROM credit_spends WHERE reader_id=$1',[customer]);
    await pool.query('DELETE FROM credit_grants WHERE reader_id=$1',[customer]);
    await pool.query('DELETE FROM credit_pack_purchases WHERE reader_id=$1',[customer]);
    await pool.query('DELETE FROM memberships WHERE reader_id=$1',[customer]);
    await pool.query('DELETE FROM voided_credit_orders WHERE order_id=$1',[packOrder]);
   }
  });

  await t.test('registration grants two credits once and each monthly tier matches its one-time pack',async()=>{
   const {createApp:createReaderApp}=await import('../server/app.js');
   const {creditPacks,memberships}=await import('../server/commerce.js');
   const customer=prefix+'-registered', prior=prefix+'-existing-wallet';
   const readerApp=createReaderApp({authenticate:async token=>token,play,commerce:{
    creditPackReceipt:async(productId,token)=>({state:'purchased',accountId:accountId(customer),orderId:token+'-'+productId,consumed:false}),
    consumeCreditPack:async()=>{},
    membershipReceipt:async token=>({
     productId:token.endsWith('small')?memberships[0].productId:memberships[1].productId,
     accountId:accountId(customer),accessUntil:new Date(Date.now()+60_000),acknowledged:true,orderId:token+'-order',ended:false,
    }),
    membershipOrders:async(_,__,ids)=>ids.map(orderId=>({orderId,paid:true,voided:false})),
    acknowledgeMembership:async()=>{},
   }});
   const request=(url:string,payload?:object,who=customer)=>readerApp.inject({method:payload?'POST':'GET',url,headers:{authorization:'Bearer '+who},payload});
   try{
    const signIns=await Promise.all(Array.from({length:8},()=>request('/me',{})));
    for(const result of signIns){assert.equal(result.statusCode,200);assert.equal(result.json().freeRemaining,0);}
    const wallet=(await request('/me/wallet')).json();
    assert.equal(wallet.balance,2);
    assert.deepEqual(wallet.creditPacks.map((product:{credits:number})=>product.credits),[2,8]);
    assert.deepEqual(wallet.memberships.map((product:{credits:number})=>product.credits),[2,8]);
    assert.equal((await request(`/books/${books[0]}/claim`,{})).statusCode,402);
    assert.equal((await request(`/books/${books[0]}/redeem`,{creditPrice:1})).json().balance,1);
    await request('/me',{});
    assert.equal((await request('/me/wallet')).json().balance,1);

    await existingReader(prior);
    assert.equal((await request('/me',undefined,prior)).json().freeRemaining,3);
    assert.equal((await request('/me/wallet',undefined,prior)).json().balance,0);

    const smallPack={productId:creditPacks[0].productId,token:prefix+'-pack-small'};
    const largePack={productId:creditPacks[1].productId,token:prefix+'-pack-large'};
    assert.equal((await request('/me/wallet/credit-packs',smallPack)).json().balance,3);
    assert.equal((await request('/me/wallet/credit-packs',largePack)).json().balance,11);
    assert.equal((await request('/me/wallet/credit-packs',smallPack)).json().balance,11);
    assert.equal((await request('/me/wallet/credit-packs',{...smallPack,productId:largePack.productId})).statusCode,422);
    assert.equal((await request('/me/wallet/membership',{token:prefix+'-membership-small'})).json().balance,13);
    assert.equal((await request('/me/wallet/membership',{token:prefix+'-membership-large'})).json().balance,21);
    assert.equal((await request('/me/wallet/membership',{token:prefix+'-membership-large'})).json().balance,21);
   }finally{await readerApp.close();}
  });

  await t.test('a deferred plan change credits the new tier on renewal, then cancellation returns to Free',async t=>{
   const {createApp:createReaderApp}=await import('../server/app.js');
   const {memberships}=await import('../server/commerce.js');
   const {GooglePlay}=await import('../server/google.js');
   const customer=prefix+'-switch', original=prefix+'-original', replacement=prefix+'-replacement';
   const [small,large]=memberships.map(plan=>plan.productId);
   const initialOrder='GPA.1245-4231-6927-00554', renewalOrder='GPA.1234-4321-5927-61554..0';
   const firstEnd=new Date(Date.now()+60_000).toISOString(), nextEnd=new Date(Date.now()+120_000).toISOString();
   const expired=new Date(Date.now()-1000).toISOString();
   const originalLine={
    productId:small, expiryTime:firstEnd, latestSuccessfulOrderId:initialOrder,
    offerDetails:{basePlanId:'monthly'}, autoRenewingPlan:{autoRenewEnabled:true},
   };
   const newLine={productId:large,offerDetails:{basePlanId:'monthly'},autoRenewingPlan:{autoRenewEnabled:true}};
   let replacementState='ACTIVE', acknowledged=false;
   let replacementLines:object[]=[newLine,{...originalLine,autoRenewingPlan:{autoRenewEnabled:false},deferredItemReplacement:{productId:large}}];
   const verifiedOrders:string[][]=[];
   const commerce=new GooglePlay();
   t.mock.method(commerce as unknown as {commerceRequest:(url:string,method?:string)=>Promise<unknown>},'commerceRequest',async(url:string,method?:string)=>{
    if(method==='POST'){acknowledged=true;return {};}
    if(url.includes('/orders:batchGet')){
     const orders=new URL(url).searchParams.getAll('orderIds');
     verifiedOrders.push(orders);
     return {orders:orders.map(orderId=>({
      orderId, purchaseToken:orderId===initialOrder?original:replacement, state:'PROCESSED', total:{units:'1'},
      lineItems:[{productId:orderId===initialOrder?small:large, subscriptionDetails:{basePlanId:'monthly'}}],
     }))};
    }
    if(url.endsWith('/'+original))return {
     subscriptionState:'SUBSCRIPTION_STATE_ACTIVE',acknowledgementState:'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
     externalAccountIdentifiers:{obfuscatedExternalAccountId:accountId(customer)},lineItems:[originalLine],
    };
    assert.ok(url.endsWith('/'+replacement));
    return {
     subscriptionState:'SUBSCRIPTION_STATE_'+replacementState,linkedPurchaseToken:original,
     acknowledgementState:acknowledged?'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED':'ACKNOWLEDGEMENT_STATE_PENDING',
     lineItems:replacementLines,
    };
   });
   const readerApp=createReaderApp({authenticate:async token=>token,play,commerce});
   const request=(url:string,payload?:object)=>readerApp.inject({method:payload?'POST':'GET',url,headers:{authorization:'Bearer '+customer},payload});
   const wallet=async(token?:string)=>{
    const response=token ? await request('/me/wallet/membership',{token}) : await request('/me/wallet');
    assert.equal(response.statusCode,200,response.body);
    return response.json();
   };
   try{
    await request('/me',{});
    const originalWallet=await wallet(original);
    assert.equal(originalWallet.balance,4);
    assert.deepEqual(originalWallet.currentMembership,{productId:small,credits:2,status:'active',nextCredits:null});
    const scheduled=await wallet(replacement);
    assert.equal(scheduled.balance,4);
    assert.equal(scheduled.memberUntil,firstEnd);
    assert.deepEqual(scheduled.currentMembership,{productId:small,credits:2,status:'active',nextCredits:8});
    assert.equal(acknowledged,true);
    assert.deepEqual(verifiedOrders,[[initialOrder]]);
    assert.equal((await request(`/books/${books[0]}/redeem`,{creditPrice:1})).json().balance,3);

    replacementState='CANCELED';
    replacementLines=[newLine,{...originalLine,autoRenewingPlan:{autoRenewEnabled:false}}];
    const canceledWhileScheduled=await wallet(replacement);
    assert.equal(canceledWhileScheduled.currentMembership.status,'ending');
    assert.equal(canceledWhileScheduled.memberUntil,firstEnd);
    assert.equal(canceledWhileScheduled.balance,3);

    replacementState='ACTIVE';
    replacementLines=[{...originalLine,expiryTime:expired},{...newLine,expiryTime:nextEnd,latestSuccessfulOrderId:renewalOrder}];
    const switched=await wallet();
    assert.equal(switched.balance,11);
    assert.equal(switched.memberUntil,nextEnd);
    assert.deepEqual(switched.currentMembership,{productId:large,credits:8,status:'active',nextCredits:null});
    assert.equal((await wallet(replacement)).balance,11);
    assert.deepEqual(verifiedOrders,[[initialOrder],[renewalOrder]]);

    replacementState='CANCELED';
    const ending=await wallet();
    assert.equal(ending.currentMembership.status,'ending');
    assert.equal(ending.memberUntil,nextEnd);
    assert.ok(ending.memberBookIds.includes(books[1]));
    replacementState='EXPIRED';
    const free=await wallet();
    assert.equal(free.currentMembership,null);
    assert.deepEqual(free.memberBookIds,[]);
    assert.equal(free.balance,11);
    assert.equal(await owned(customer,books[0]),true);
    assert.equal(await owned(customer,books[1]),false);
   }finally{await readerApp.close();}
  });

  await t.test('account deletion erases account data and never reissues prior credit grants',async()=>{
   const {grantCredits,creditBalance}=await import('../server/wallet.js');
   const owner=prefix+'-delete-owner',member=prefix+'-delete-member',order=prefix+'-delete-order';
   const request=(id:string,method:'GET'|'POST'|'DELETE',url='/me',payload?:object)=>
    app.inject({method,url,headers:{authorization:'Bearer '+id},payload});
   assert.equal((await app.inject({method:'DELETE',url:'/me'})).statusCode,401);
   assert.equal((await request(owner,'GET')).statusCode,404);
   assert.equal((await request(owner,'POST')).statusCode,200);
   await grantCredits(owner,order,8);
   assert.equal((await request(owner,'POST',`/books/${books[0]}/redeem`,{creditPrice:1})).statusCode,200);
   assert.equal((await request(owner,'POST','/me/family',{name:'Readers',displayName:'Owner'})).statusCode,200);
   await request(member,'POST');
   const invitation=(await request(owner,'POST','/me/family/invitations',{})).json();
   assert.equal((await request(member,'POST','/me/family/join',{code:invitation.code,displayName:'Member'})).statusCode,200);
   assert.equal((await request(member,'DELETE')).statusCode,204);
   assert.equal((await request(owner,'GET','/me/family')).json().family.members.length,1);
   await request(member,'POST');
   assert.equal((await request(member,'POST','/me/family/join',{code:invitation.code,displayName:'Member'})).statusCode,400);
   const results=await Promise.all([request(owner,'DELETE'),request(owner,'DELETE')]);
   for(const result of results)assert.equal(result.statusCode,204,result.body);
   assert.equal((await request(owner,'GET','/me/wallet')).statusCode,404);
   assert.equal((await request(owner,'GET')).statusCode,404);
   assert.equal((await request(member,'GET','/me/family')).json().family,null);
   assert.equal(await owned(owner,books[0]),false);
   assert.equal((await request(owner,'POST')).statusCode,200);
   await grantCredits(owner,order,8);
   assert.equal(await creditBalance(owner),0);
   assert.equal(await creditBalance(member),0);
  });

  await t.test('a missed Play refund reverses settled credits and a failed page is retried',async()=>{
   const {reconcileVoidedPurchases}=await import('../server/play-reconciliation.js');
   const {grantCredits,creditBalance}=await import('../server/wallet.js');
   const {redeemBook}=await import('../server/commerce.js');
   const customer=prefix+'-refund',order=prefix+'-voided',legacyOrder=prefix+'-legacy-voided',legacyToken=prefix+'-legacy-token';
   const purchaseToken=prefix+'-settled-token';
   const checkpoint=await pool.query('SELECT checked_through FROM play_voided_purchase_checkpoint WHERE singleton');
   await existingReader(customer);
   await pool.query('INSERT INTO credit_pack_purchases(token,reader_id,settled) VALUES($1,$2,true)',[purchaseToken,customer]);
   await pool.query("INSERT INTO purchases(token,reader_id,book_id,state) VALUES($1,$2,$3,'purchased')",[legacyToken,customer,books[1]]);
   await grantCredits(customer,order,8);
   await redeemBook(customer,books[0],1);
   assert.equal(await creditBalance(customer),7);
   let unavailable=true;
   const play={voidedPurchases:async(_start:number,_end:number,page?:string)=>{
    if(!page)return {voidedPurchases:[{orderId:order,purchaseToken}],tokenPagination:{nextPageToken:'second-page'}};
    assert.equal(page,'second-page');
    if(unavailable)throw new Error('Play is unavailable');
    return {voidedPurchases:[{orderId:legacyOrder,purchaseToken:legacyToken}]};
   }};
   try{
    await assert.rejects(reconcileVoidedPurchases(play),/Play is unavailable/);
    assert.deepEqual((await pool.query('SELECT checked_through FROM play_voided_purchase_checkpoint WHERE singleton')).rows,checkpoint.rows);
    unavailable=false;
    await reconcileVoidedPurchases(play);
    assert.equal(await creditBalance(customer),0);
    assert.equal(await owned(customer,books[0]),false);
    assert.equal(await owned(customer,books[1]),false);
    assert.ok((await pool.query('SELECT checked_through FROM play_voided_purchase_checkpoint WHERE singleton')).rowCount);
   }finally{
    await pool.query('DELETE FROM voided_credit_orders WHERE order_id=ANY($1)',[[order,legacyOrder]]);
    if (checkpoint.rows[0]) await pool.query('UPDATE play_voided_purchase_checkpoint SET checked_through=$1',[checkpoint.rows[0].checked_through]);
    else await pool.query('DELETE FROM play_voided_purchase_checkpoint');
   }
  });
 }finally{
  await app.close();
  if(previousRuns===undefined)delete process.env.BOOK_ONBOARD_RUNS_DIR;
  else process.env.BOOK_ONBOARD_RUNS_DIR=previousRuns;
  await pool.query('DELETE FROM families WHERE owner_id LIKE $1',[prefix+'%']);await pool.query('DELETE FROM purchases WHERE reader_id LIKE $1',[prefix+'%']);await pool.query('DELETE FROM free_claims WHERE reader_id LIKE $1',[prefix+'%']);
  const deletedAccounts=['delete-owner','delete-member'].map(suffix=>'signup:'+accountId(prefix+'-'+suffix));
  await pool.query("DELETE FROM retired_credit_orders WHERE order_hash IN (SELECT encode(sha256(convert_to(value,'UTF8')),'hex') FROM unnest($1::text[]) AS value)",[[...deletedAccounts,prefix+'-delete-order']]);
  await pool.query('DELETE FROM credit_allocations WHERE spend_id IN (SELECT id FROM credit_spends WHERE reader_id LIKE $1)',[prefix+'%']);
  for(const table of ['credit_spends','credit_grants','credit_pack_purchases','memberships']){
   await pool.query(`DELETE FROM ${table} WHERE reader_id LIKE $1`,[prefix+'%']);
  }
  await pool.query('DELETE FROM books WHERE id=ANY($1)',[[...books,prefix+'-publication']]);await pool.query('DELETE FROM readers WHERE id LIKE $1',[prefix+'%']);await rm(dir,{recursive:true,force:true});await pool.end();
 }
});
