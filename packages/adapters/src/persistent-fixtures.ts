import type { Approval, PermissionMode } from '@harness/domain';
import { PmFixture, ToolFixture, FIXTURE_PROFILE } from './fixtures.js';
import { FileState } from './file-state.js';
import type { AdapterCommand, AdapterResult, PmAdapter, ToolAdapter } from './ports.js';
type PmState={version:1;projects:[string,unknown][];outcomes:[string,unknown][];policies:[string,unknown][];policyKeys:[string,unknown][];approvals:[string,unknown][]};
const emptyPm=():PmState=>({version:1,projects:[],outcomes:[],policies:[],policyKeys:[],approvals:[]});
export class FilePmFixture implements PmAdapter {
 readonly profile={...FIXTURE_PROFILE,backend:'file-pm-fixture'};readonly file:FileState<PmState>;
 private readCache:{state:PmState;pm:PmFixture}|null=null;
 constructor(path:string){this.file=new FileState(path,emptyPm);}
 private hydrate(s:PmState):PmFixture {if(s.version!==1)throw new Error('fixture_version_incompatible');const pm=new PmFixture();for(const key of ['projects','outcomes','policies','policyKeys','approvals'] as const)for(const [k,v] of s[key]){(pm[key] as Map<string,unknown>).set(k,v);}return pm;}
 private async readHydrated():Promise<PmFixture>{const s=await this.file.read();if(this.readCache&&this.readCache.state===s)return this.readCache.pm;const pm=this.hydrate(s);this.readCache={state:s,pm};return pm;}
 private async mutate<R>(run:(pm:PmFixture)=>Promise<R>):Promise<R>{return this.file.update(async state=>{const pm=this.hydrate(state),result=await run(pm);for(const key of ['projects','outcomes','policies','policyKeys','approvals'] as const)state[key]=[...pm[key].entries()];this.readCache={state,pm};return result;});}
 async execute(command:AdapterCommand){return this.mutate(pm=>pm.execute(command));}
 async reconcile(command:AdapterCommand){return (await this.readHydrated()).reconcile(command);}
 async readProject(tenant:string,projectId:string){return (await this.readHydrated()).readProject(tenant,projectId);}
 async readPolicy(tenant:string,scope:string){return (await this.readHydrated()).readPolicy(tenant,scope);}
 async setPolicy(input:{tenant:string;scope:string;mode:PermissionMode|null;expectedVersion:number;actor:string;requestKey:string}){return this.mutate(pm=>pm.setPolicy(input));}
 async recordApproval(input:{tenant:string;projectId:string;approval:Approval;actor:string;requestKey:string}){return this.mutate(pm=>pm.recordApproval(input));}
}
export class FileToolFixture implements ToolAdapter {
 readonly profile={...FIXTURE_PROFILE,backend:'file-tool-fixture'};readonly file:FileState<{version:1;results:[string,AdapterResult][];requests:[string,string][]}>;
 constructor(path:string){this.file=new FileState(path,()=>({version:1,results:[],requests:[]}));}
 async execute(input:Parameters<ToolFixture['execute']>[0]):Promise<AdapterResult>{return this.file.update(async state=>{const fixture=new ToolFixture();for(const [k,v] of state.results)fixture.results.set(k,v);for(const [k,v] of state.requests)fixture.requests.set(k,v);const result=await fixture.execute(input);state.results=[...fixture.results];state.requests=[...fixture.requests];return result;});}
 async reconcile(input:Parameters<ToolFixture['execute']>[0]):Promise<AdapterResult|{status:'not_found'}>{const state=await this.file.read();return state.results.find(([key])=>key===JSON.stringify([input.tenant,input.effectId]))?.[1]??{status:'not_found'};}
}
