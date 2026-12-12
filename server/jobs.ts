import {Storage} from '@google-cloud/storage';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pool} from './db.js';
import {GooglePlay} from './google.js';
import {reconcilePlay} from './play-reconciliation.js';
import {publicationSchema,registerPublication} from './publication.js';
import {validateContents,readPackage} from '../shared/package.js';
import {hash} from '../shared/io.js';

async function publish(){
 const bucketName=process.env.PACKAGE_BUCKET,manifest=process.env.BOOK_MANIFEST;
 if(!bucketName||!manifest||!/^publications\/[a-z0-9-]+\/v[1-9][0-9]*\/[a-f0-9]{64}\.json$/.test(manifest))throw new Error('Set PACKAGE_BUCKET and BOOK_MANIFEST to a publication manifest object');
 const bucket=new Storage().bucket(bucketName),manifestFile=bucket.file(manifest);
 const [manifestMetadata]=await manifestFile.getMetadata();
 if(Number(manifestMetadata.size)>16384)throw new Error('Publication manifest is too large');
 const [bytes]=await bucket.file(manifest,{generation:manifestMetadata.generation}).download();
 const publication=publicationSchema.parse(JSON.parse(bytes.toString()));
 const [metadata]=await bucket.file(publication.object).getMetadata();
 if(Number(metadata.size)!==publication.size)throw new Error('Published package size mismatch');
 const directory=await mkdtemp(join(tmpdir(),'narrivoy-publication-'));
 try{
  const path=join(directory,'book.bookpack');
  await bucket.file(publication.object,{generation:metadata.generation}).download({destination:path});
  if(hash(await readFile(path))!==publication.sha256)throw new Error('Published package checksum mismatch');
  const files=await readPackage(path);
  const book=validateContents(files);
  console.log('Published',await registerPublication(book,publication,files));
 }finally{await rm(directory,{recursive:true,force:true});}
}

try{
 switch(process.argv[2]){
  case 'migrate':await pool.query(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));console.log('Database schema ready');break;
  case 'publish':await publish();break;
  case 'reconcile':{
   const db=await pool.connect();
   try{
    const {rows}=await db.query('SELECT pg_try_advisory_lock(64231824) AS acquired');
    if(rows[0].acquired){try{await reconcilePlay(new GooglePlay());}finally{await db.query('SELECT pg_advisory_unlock(64231824)');}}
   }finally{db.release();}
   break;
  }
  default:throw new Error('Expected migrate, publish or reconcile');
 }
}finally{await pool.end();}
