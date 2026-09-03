import { z } from 'zod';
export const serviceIdentitySchema=z.object({kind:z.enum(['api','scheduler','worker']),tenant:z.string().min(1),id:z.string().min(1)}).strict();
export const actorSchema=z.object({tenant:z.string().min(1),id:z.string().min(1),role:z.enum(['user','operator','worker']),projects:z.array(z.string()),canApprove:z.boolean(),canCreateProjects:z.boolean().optional()}).strict();
export function parseJsonEnv<T>(value:string|undefined,schema:z.ZodType<T>,name:string):T {if(!value)throw new Error(`${name} is required`);return schema.parse(JSON.parse(value));}
export function port(value:string|undefined,fallback:number):number {return z.coerce.number().int().min(1).max(65535).parse(value??fallback);}
export function requireEnv(value:string|undefined,name:string):string {if(!value)throw new Error(`${name} is required`);return value;}
export const DEMO_ACTOR={tenant:'demo',id:'demo-user',role:'user' as const,projects:['*'],canApprove:true};
