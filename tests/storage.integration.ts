import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {Storage} from '@google-cloud/storage';
import {OAuth2Client} from 'google-auth-library';
import {packageStore} from '../server/packages.js';

test('private GCS downloads pin object versions and preserve byte ranges',async()=>{
 const account=process.env.TEST_GCP_ACCOUNT,bucketName=process.env.TEST_PACKAGE_BUCKET;
 assert.ok(account&&bucketName,'Set TEST_GCP_ACCOUNT and TEST_PACKAGE_BUCKET explicitly');
 const authClient=new OAuth2Client();
 authClient.setCredentials({access_token:execFileSync('gcloud',['auth','print-access-token','--account='+account],{encoding:'utf8'}).trim()});
 const storage=new Storage({authClient}),bucket=storage.bucket(bucketName);
 const object='verification/'+randomUUID()+'.bookpack',file=bucket.file(object);
 const generations:string[]=[];
 const previous=process.env.PACKAGE_BUCKET;
 process.env.PACKAGE_BUCKET=bucketName;
 async function content(stream:NodeJS.ReadableStream){const chunks:Buffer[]=[];for await(const chunk of stream)chunks.push(Buffer.from(chunk));return Buffer.concat(chunks).toString();}
 try{
  await file.save('0123456789',{preconditionOpts:{ifGenerationMatch:0}});
  const [first]=await file.getMetadata();generations.push(String(first.generation));
  const store=packageStore(undefined,storage),pinned=await store.open(object);
  assert.equal(pinned.size,10);
  assert.equal(await content(pinned.stream(4,7)),'4567');
  await file.save('abcdefghij',{preconditionOpts:{ifGenerationMatch:first.generation}});
  const [second]=await file.getMetadata();generations.push(String(second.generation));
  assert.equal(await content(pinned.stream()),'0123456789');
  assert.equal(await content((await store.open(object)).stream()),'abcdefghij');
 }finally{
  if(previous===undefined)delete process.env.PACKAGE_BUCKET;else process.env.PACKAGE_BUCKET=previous;
  for(const generation of generations)await bucket.file(object,{generation}).delete();
 }
});
