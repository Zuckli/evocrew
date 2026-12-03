import { readFile, stat } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import type { FastifyInstance } from 'fastify';
export async function serveWeb(app:FastifyInstance,directory:string):Promise<void>{
 const root=resolve(directory);await stat(resolve(root,'index.html'));
 app.get('/*',async(request,reply)=>{
  const path=new URL(request.url,'http://local.invalid').pathname;
  if(path.startsWith('/v1')||path.startsWith('/internal'))return reply.code(404).send({error:'not_found'});
  const relative=decodeURIComponent(path).replace(/^\/+/,''),candidate=resolve(root,relative);
  if(candidate!==root&&!candidate.startsWith(root+sep))return reply.code(400).send({error:'invalid_path'});
  const file=relative.startsWith('assets/')?candidate:resolve(root,'index.html');
  const mime:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon'};
  try{const bytes=await readFile(file);return reply.header('x-content-type-options','nosniff').header('content-security-policy',"default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'self'").header('content-type',mime[extname(file)]??'application/octet-stream').header('cache-control',file.endsWith('index.html')?'no-cache':'public,max-age=31536000,immutable').send(bytes);}catch{return reply.code(404).send({error:'asset_not_found'});}
 });
}
