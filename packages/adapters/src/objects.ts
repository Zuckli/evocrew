import { constants, createReadStream } from 'node:fs';
import { mkdir, open, realpath, lstat, link, rename, readdir, rm, unlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DomainError, requireRule } from '@harness/domain';
import type { SnapshotRef } from '@harness/contracts';
import type { ObjectStore } from './ports.js';
const checksum=(bytes:Uint8Array)=>`sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** Byte sources accepted by the streaming upload path; the HTTP handler passes `request.raw`. */
export type ByteSource = AsyncIterable<Uint8Array> | NodeJS.ReadableStream;
/** Ceiling for a single HTTP request body; the total object size still comes from the upload intent. */
export const MAX_UPLOAD_PART_BYTES = 64 * 1024 * 1024;
const SESSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
/** Staging sessions are intent ids; anything path-shaped is rejected before it reaches the filesystem. */
export function assertStagingSession(session: string): string {
 requireRule(typeof session === 'string' && SESSION_SEGMENT.test(session) && !session.includes('..'), 'object_staging_session_invalid');
 return session;
}
async function* concatParts(paths: readonly string[]): AsyncIterable<Uint8Array> {
 for (const path of paths) { const stream = createReadStream(path); try { for await (const chunk of stream) yield chunk as Uint8Array; } finally { stream.destroy(); } }
}
export class LocalObjectStore implements ObjectStore {
 readonly root:string;
 constructor(root:string){this.root=resolve(root);}
 private parts(key:string):string[]{const parts=key.split('/');requireRule(parts.length>0&&parts.every(s=>/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s)&&s!=='.'&&s!=='..'),'object_key_invalid');return parts;}
 private async path(key:string,create:boolean):Promise<string>{
  const parts=this.parts(key);await mkdir(this.root,{recursive:true,mode:0o700});const root=await realpath(this.root);let parent=root;
  for(const segment of parts.slice(0,-1)){parent=join(parent,segment);if(create)await mkdir(parent,{mode:0o700}).catch(error=>{if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;});const stat=await lstat(parent);requireRule(stat.isDirectory()&&!stat.isSymbolicLink(),'object_symlink_forbidden');}
  const target=join(parent,parts.at(-1)!);requireRule(target.startsWith(root+sep),'object_key_invalid');return target;
 }
 /** Streaming write with the same immutable publish rule as `put`: identical bytes may be reused, different bytes conflict. */
 async writeStream(key:string,source:ByteSource,maxBytes:number=MAX_UPLOAD_PART_BYTES):Promise<Omit<SnapshotRef,'generation'>> {
  const target=await this.path(key,true),temp=join(dirname(target),`.upload-${randomUUID()}`);
  const measured=await writeTemp(temp,source,maxBytes);
  try { await link(temp,target); }
  catch(error){ if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
   const old=await this.read(target);requireRule(checksum(old)===measured.digest&&old.length===measured.byte_length,'immutable_object_conflict'); }
  finally {await unlink(temp).catch(()=>{});}
  const directory=await open(dirname(target),'r');try{await directory.sync();}finally{await directory.close();}
  return {key,digest:measured.digest,byte_length:measured.byte_length,object_version:measured.digest};
 }
 /** Chunked uploads stage under a sibling directory keyed by intent id; nothing is published before finalize. */
 private stagingRoot():string{return `${this.root}.staging`;}
 private async stagingSession(session:string,create:boolean):Promise<string>{
  const safe=assertStagingSession(session),root=this.stagingRoot();
  if(create)await mkdir(root,{recursive:true,mode:0o700});
  const path=join(root,safe);requireRule(path.startsWith(root+sep),'object_key_invalid');
  if(create)await mkdir(path,{recursive:true,mode:0o700});
  return path;
 }
 /** Stores one part atomically; re-sending the same index replaces the previous attempt. */
 async stagePart(session:string,index:number,source:ByteSource,maxBytes:number=MAX_UPLOAD_PART_BYTES):Promise<{index:number;byte_length:number}> {
  requireRule(Number.isSafeInteger(index)&&index>=0&&index<10000,'object_part_index_invalid');
  const directory=await this.stagingSession(session,true),target=join(directory,`${String(index).padStart(6,'0')}.part`),temp=join(directory,`.tmp-${randomUUID()}`);
  try { const measured=await writeTemp(temp,source,maxBytes); await rename(temp,target); return {index,byte_length:measured.byte_length}; }
  finally {await unlink(temp).catch(()=>{});}
 }
 async stagedParts(session:string):Promise<{index:number;path:string;byte_length:number}[]>{
  const directory=await this.stagingSession(session,false);
  let names:string[];try{names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
  const parts: {index:number;path:string;byte_length:number}[]=[];
  for(const name of names){const matched=/^(\d{6})\.part$/.exec(name);if(!matched)continue;const path=join(directory,name);const stat=await lstat(path);requireRule(stat.isFile()&&!stat.isSymbolicLink(),'object_not_file');parts.push({index:Number(matched[1]),path,byte_length:stat.size});}
  return parts.sort((a,b)=>a.index-b.index);
 }
 /** Concatenates staged parts in index order into the final key, then drops the staging directory. */
 async finalizeStaged(session:string,key:string,maxBytes:number=MAX_UPLOAD_PART_BYTES):Promise<Omit<SnapshotRef,'generation'>> {
  const parts=await this.stagedParts(session);
  requireRule(parts.length>0,'object_parts_missing');
  parts.forEach((part,position)=>{requireRule(part.index===position,'object_parts_missing');});
  const total=parts.reduce((sum,part)=>sum+part.byte_length,0);
  requireRule(total<=maxBytes,'object_size_limit_exceeded');
  const ref=await this.writeStream(key,concatParts(parts.map(part=>part.path)),maxBytes);
  await this.abortStaged(session);
  return ref;
 }
 async abortStaged(session:string):Promise<void>{const directory=await this.stagingSession(session,false);await rm(directory,{recursive:true,force:true});}
 /** Length + SHA-256 measured from bytes, not from object metadata or ETags. */
 async measure(key:string):Promise<{digest:string;byte_length:number}>{
  const path=await this.path(key,false);
  let handle;try{handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new DomainError('object_not_found');throw error;}
  try{requireRule((await handle.stat()).isFile(),'object_not_file');const hash=createHash('sha256');let total=0;const stream=handle.createReadStream();
   for await(const chunk of stream){const buf=chunk as Buffer;total+=buf.length;hash.update(buf);}
   return {digest:`sha256:${hash.digest('hex')}`,byte_length:total};
  }finally{await handle.close();}
 }
 async put(key:string,bytes:Uint8Array):Promise<Omit<SnapshotRef,'generation'>> {
  const target=await this.path(key,true),temp=join(dirname(target),`.upload-${randomUUID()}`),digest=checksum(bytes);
  const handle=await open(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  try {await link(temp,target);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;const old=await this.read(target);requireRule(checksum(old)===digest&&old.length===bytes.length,'immutable_object_conflict');}finally{await unlink(temp).catch(()=>{});}
  const directory=await open(dirname(target),'r');try{await directory.sync();}finally{await directory.close();}
  return {key,digest,byte_length:bytes.length,object_version:digest};
 }
 private async read(path:string):Promise<Buffer>{try{const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{requireRule((await h.stat()).isFile(),'object_not_file');return await h.readFile();}finally{await h.close();}}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new DomainError('object_not_found');throw error;}}
 async get(ref:Pick<SnapshotRef,'key'|'digest'|'byte_length'|'object_version'>):Promise<Uint8Array>{const path=await this.path(ref.key,false),bytes=await this.read(path);requireRule(bytes.length===ref.byte_length&&checksum(bytes)===ref.digest&&ref.object_version===ref.digest,'object_integrity_mismatch');return bytes;}
}
/** Writes a byte source to `path` while hashing; enforces the per-request ceiling before touching the disk tail. */
async function writeTemp(path:string,source:ByteSource,maxBytes:number):Promise<{digest:string;byte_length:number}>{
 requireRule(Number.isSafeInteger(maxBytes)&&maxBytes>=0,'object_size_limit_invalid');
 const handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 const hash=createHash('sha256');let total=0;
 try{
  for await(const chunk of source as AsyncIterable<Uint8Array>){const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk as Uint8Array);if(buf.length===0)continue;total+=buf.length;requireRule(total<=maxBytes,'object_size_limit_exceeded');hash.update(buf);await handle.write(buf);}
  await handle.sync();
 }finally{await handle.close();}
 return {digest:`sha256:${hash.digest('hex')}`,byte_length:total};
}