import { readFile } from 'node:fs/promises';

export type PlaneMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export interface PlaneHttpResponse { status: number; headers: Headers; body: unknown }
export interface PlaneHttpConfig { baseUrl: string; apiKey: string; workspace: string; timeoutMs?: number }

/** Only the environment or the explicitly supplied file can provide credentials. */
export async function planeConfig(env: NodeJS.ProcessEnv = process.env): Promise<PlaneHttpConfig> {
 const baseUrl=env.PLANE_BASE_URL,workspace=env.PLANE_WORKSPACE_SLUG;
 if(!baseUrl||!workspace)throw new Error('PLANE_BASE_URL and PLANE_WORKSPACE_SLUG are required');
 const url=new URL(baseUrl);
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('invalid PLANE_BASE_URL');
 if(!/^[a-zA-Z0-9_-]+$/.test(workspace))throw new Error('invalid PLANE_WORKSPACE_SLUG');
 const apiKey=env.PLANE_API_KEY??(env.PLANE_API_KEY_FILE?await readFile(env.PLANE_API_KEY_FILE,'utf8'):undefined);
 if(!apiKey?.trim())throw new Error('PLANE_API_KEY or PLANE_API_KEY_FILE is required');
 return {baseUrl:url.toString().replace(/\/$/,''),workspace,apiKey:apiKey.trim()};
}

/** Errors contain no response body, request headers, credential, or URL. */
export class PlaneHttpClient {
 constructor(private readonly config:PlaneHttpConfig){}
 get workspace():string{return this.config.workspace;}
 /** Exposed for credential-free probes (401/403 semantics); the credential itself is never returned. */
 get baseUrl():string{return this.config.baseUrl;}
 async request(method:PlaneMethod,path:string,body?:unknown,headers:Record<string,string>={}):Promise<PlaneHttpResponse> {
  if(!path.startsWith('/')||path.startsWith('//'))throw new Error('plane_invalid_path');
  const response=await fetch(`${this.config.baseUrl}${path}`,{method,headers:{Accept:'application/json',...(body===undefined?{}:{'Content-Type':'application/json'}),...headers,'X-Api-Key':this.config.apiKey},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(this.config.timeoutMs??10000)});
  const raw=await response.text();let data:unknown=null;
  if(raw){try{data=JSON.parse(raw) as unknown;}catch{data=null;}}
  return {status:response.status,headers:response.headers,body:data};
 }
}

export function planeFailure(status:number|null):string|null {
 if(status===null)return 'network';
 if(status>=200&&status<300)return null;
 if(status===401)return 'authentication_failed';
 if(status===403)return 'permission_denied';
 if(status===404)return 'capability_unavailable';
 if(status===409||status===412)return 'conflict';
 if(status>=500)return 'server_error';
 return `http_${status}`;
}
