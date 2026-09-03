import { expect, test } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import { serveWeb } from './static.js';
import { closeHttp } from '../../../packages/contracts/src/runtime/shutdown.js';
test('M8 built SPA serves public shell/assets while protected API paths still require authentication',async()=>{
 const root=resolve('.data/static-test',randomUUID());await mkdir(resolve(root,'assets'),{recursive:true});await writeFile(resolve(root,'index.html'),'<!doctype html><title>Fixture SPA</title>');await writeFile(resolve(root,'assets','app.js'),'console.log("fixture")');
 const app=buildApiApp({harness:{},auth:new StaticTokenAuthenticator({}),webhooks:{}});
 try{await serveWeb(app,root);expect((await app.inject('/projects/p')).body).toContain('Fixture SPA');const asset=await app.inject('/assets/app.js');expect(asset.headers['content-type']).toContain('javascript');expect((await app.inject('/v1/projects')).statusCode).toBe(401);expect((await app.inject('/assets/missing.js')).statusCode).toBe(404);expect((await app.inject('/internal/commands')).statusCode).toBe(404);}finally{await closeHttp(app,100);await rm(root,{recursive:true,force:true});}
});
