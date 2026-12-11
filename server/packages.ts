import {Storage} from '@google-cloud/storage';
import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {resolve,sep} from 'node:path';
import type {Readable} from 'node:stream';

export type PackageFile={size:number;stream:(start?:number,end?:number)=>Readable};
export interface PackageStore{open(path:string):Promise<PackageFile>}

export function packageStore(localRoot?:string,cloudStorage?:Storage):PackageStore{
 const bucketName=process.env.PACKAGE_BUCKET;
 if(bucketName&&!localRoot){
  const bucket=(cloudStorage||new Storage()).bucket(bucketName);
  return {async open(path){
   const [metadata]=await bucket.file(path).getMetadata();
   // Pin the generation so metadata and a resumed download refer to the same bytes.
   const file=bucket.file(path,{generation:metadata.generation});
   return {size:Number(metadata.size),stream:(start,end)=>file.createReadStream({start,end})};
  }};
 }
 const root=resolve(localRoot||process.env.PACKAGE_ROOT||'artifacts');
 return {async open(path){
  const file=resolve(root,path);
  if(!file.startsWith(root+sep))throw new Error('Package path is outside the package directory');
  return {size:(await stat(file)).size,stream:(start,end)=>createReadStream(file,{start,end})};
 }};
}
