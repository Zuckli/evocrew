// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { createHarnessFixture, fixtureWork } from '../../harness/src/testing.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { buildApiApp } from '../../api/src/app.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { StaticTokenAuthenticator } from '../../api/src/auth.js';
import { PiWorker } from '../../worker/src/worker.js';
import { FakePiEngine } from '../../worker/src/engine.js';
import { App } from './App.js';
import { ApiClient } from './client.js';
let f:Awaited<ReturnType<typeof createHarnessFixture>>,internal:ReturnType<typeof buildHarnessApp>,api:ReturnType<typeof buildApiApp>,client:ApiClient,workerClient:HttpHarnessClient;
let timer:ReturnType<typeof setInterval>|undefined,dispatching=false;
beforeEach(async()=>{
 window.history.replaceState(null,'','/');sessionStorage.clear();f=await createHarnessFixture();
 internal=buildHarnessApp(f.service,{internal:{kind:'api',tenant:f.actor.tenant,id:'api'},worker:{kind:'worker',tenant:f.actor.tenant,id:'worker'}});const address=await internal.listen({host:'127.0.0.1',port:0});
 api=buildApiApp({harness:{tenant:new HttpHarnessClient(address,'internal')},auth:new StaticTokenAuthenticator({test:f.actor}),webhooks:{},ssePollMs:20});const publicAddress=await api.listen({host:'127.0.0.1',port:0});client=new ApiClient('test',publicAddress);workerClient=new HttpHarnessClient(address,'worker');
});
afterEach(async()=>{cleanup();clearInterval(timer);while(dispatching)await new Promise(r=>setTimeout(r,10));client?.cancelPending();api?.server.closeAllConnections();await api?.close();internal?.server.closeAllConnections();await internal?.close();await f?.close();});
const mount=()=>render(<App client={client} initialToken="test"/>);
const openProject=async()=>{await userEvent.click(await screen.findByRole('button',{name:/Fixture project/}));await screen.findByRole('heading',{name:'Fixture project'});};
test('UI-01 login requires explicit token and saves only current browser session',async()=>{
 render(<App/>);expect(screen.getByRole('heading',{name:'一个目标，一支长期团队。'})).toBeTruthy();await userEvent.type(screen.getByLabelText('访问令牌'),'explicit-token');await userEvent.click(screen.getByRole('button',{name:/进入工作空间/}));expect(sessionStorage.getItem('harness-token')).toBe('explicit-token');
});
test('UI-02 Superagent undecided routing presents candidate without creating a command',async()=>{
 mount();await screen.findByRole('button',{name:/Fixture project/});const before=(await f.db.query('SELECT count(*)::int AS n FROM commands')).rows[0]?.n;
 await userEvent.type(screen.getByLabelText('想完成什么？'),'补充新的研究方向');await userEvent.click(screen.getByRole('button',{name:/查看项目候选/}));await screen.findByRole('button',{name:'Fixture project ↗'});
 expect((await f.db.query('SELECT count(*)::int AS n FROM commands')).rows[0]?.n).toBe(before);
});
test('UI-03 project message goes through real API/Harness database accepted command',async()=>{
 mount();await openProject();await userEvent.type(screen.getByLabelText('项目消息'),'增加可追溯报告');await userEvent.click(screen.getByRole('button',{name:/发送到项目/}));await screen.findByRole('status');
 const command=(await f.db.query("SELECT * FROM commands WHERE kind='Message'")).rows[0];expect(command?.status).toBe('accepted');expect(command?.payload).toEqual({text:'增加可追溯报告'});
});
test('UI-04 member branches and read-only side chat expose freshness without modifying execution mailbox',async()=>{
 mount();await openProject();await userEvent.click(screen.getByRole('tab',{name:'团队分支'}));expect(await screen.findByText('长期团队与成员分支')).toBeTruthy();expect(screen.getAllByText('零经验 · 可直接分派')).toHaveLength(2);
 const before=(await f.db.query('SELECT count(*)::int AS n FROM mailbox')).rows[0]?.n;
 await userEvent.click(screen.getByRole('button',{name:/只读侧聊/}));await userEvent.type(screen.getByLabelText('询问进度'),'停止训练');await userEvent.click(screen.getByRole('button',{name:'读取快照'}));await screen.findByText(/此侧聊仅读取快照/);
 expect((await f.db.query('SELECT count(*)::int AS n FROM mailbox')).rows[0]?.n).toBe(before);
});
test('UI-05 request execution button creates a real lease, Worker settles, UI submits evidence then user accepts',async()=>{
 await f.plan([fixtureWork]);mount();await openProject();await userEvent.click(screen.getByRole('tab',{name:'工作项'}));
 timer=setInterval(()=>{if(dispatching)return;dispatching=true;void f.service.processOne('ui-scheduler').finally(()=>{dispatching=false;});},15);
 await userEvent.click(screen.getByRole('button',{name:'请求执行'}));
 await waitFor(async()=>{expect((await f.db.query("SELECT * FROM execution_leases WHERE state='queued'")).rowCount).toBe(1);},{timeout:4000});
 const result=await new PiWorker(workerClient,new FakePiEngine(),'worker').runOnce();expect(result?.phase).toBe('succeeded');
 await waitFor(()=>expect(screen.getByRole('button',{name:'接受此项成果'})).toBeTruthy(),{timeout:5000});await userEvent.click(screen.getByRole('button',{name:'接受此项成果'}));
 await waitFor(async()=>{const p=(await f.db.query('SELECT data FROM project_projections')).rows[0]?.data as {workitems:{accepted:boolean}[]};expect(p.workitems[0]?.accepted).toBe(true);},{timeout:4000});
 await userEvent.click(screen.getByRole('tab',{name:'验收'}));await waitFor(()=>expect((screen.getByRole('button',{name:'接受项目交付'}) as HTMLButtonElement).disabled).toBe(false),{timeout:5000});await userEvent.click(screen.getByRole('button',{name:'接受项目交付'}));
 await waitFor(async()=>{expect((await f.db.query('SELECT data FROM project_projections')).rows[0]?.data).toMatchObject({lifecycle:'accepted'});},{timeout:4000});
 expect((await f.db.query('SELECT * FROM members')).rowCount).toBe(2);
});
test('UI-06 approval button creates structured record with current plan digest',async()=>{
 await f.plan([fixtureWork]);mount();await openProject();await userEvent.click(screen.getByRole('tab',{name:'审批'}));await userEvent.click(screen.getByRole('button',{name:'批准当前计划'}));await screen.findByRole('status');
 const row=(await f.db.query('SELECT * FROM approvals')).rows[0];expect(row?.decision).toBe('approved');expect(row?.pm_confirmed).toBe(true);
});
test('UI-07 delayed refresh from previous project cannot replace current project snapshot',async()=>{
 await f.command({kind:'CreateProject',payload:{name:'Second project',team_id:f.team.teamId,user_choice:'new'}},'second');mount();await openProject();
 const original=client.snapshot.bind(client);let release!:()=>void,entered=false;const gate=new Promise<void>(r=>{release=r;});
 client.snapshot=async id=>{const result=await original(id);if(id==='project'){entered=true;await gate;}return result;};
 await userEvent.type(screen.getByLabelText('项目消息'),'一条留在原项目的消息');await userEvent.click(screen.getByRole('button',{name:/发送到项目/}));await waitFor(()=>expect(entered).toBe(true));
 await userEvent.click(screen.getByRole('button',{name:/Second project/}));await screen.findByRole('heading',{name:'Second project'});release();await new Promise(r=>setTimeout(r,30));
 expect(screen.getByRole('heading',{name:'Second project'})).toBeTruthy();expect(screen.queryByRole('heading',{name:'Fixture project'})).toBeNull();
});
test('UI-08 lost command response retains original request key across client reconstruction and blocks changed payload',async()=>{
 await client.me();const nativeFetch=globalThis.fetch;let lost=false;
 globalThis.fetch=async(input,init)=>{const result=await nativeFetch(input,init);if(String(input).endsWith('/v1/projects/project/commands')&&!lost){lost=true;throw new Error('fixture response lost after durable acceptance');}return result;};
 try{await expect(client.submit('project','Message',{text:'stable intent'})).rejects.toThrow('response lost');}finally{globalThis.fetch=nativeFetch;}
 expect(client.pendingRequests).toHaveLength(1);await expect(client.submit('project','Message',{text:'changed'})).rejects.toThrow('受理结果未确认');
 const reconstructed=new ApiClient('test',client.baseUrl);await reconstructed.me();expect(reconstructed.pendingRequests).toHaveLength(1);
 const accepted=await reconstructed.retryPending(reconstructed.pendingRequests[0]!);expect(accepted.status).toBe('accepted');expect((await f.db.query("SELECT * FROM commands WHERE kind='Message'")).rowCount).toBe(1);expect(reconstructed.pendingRequests).toHaveLength(0);
});
test('UI-09 runtime banner distinguishes model, command jobs and fixture project data',async()=>{
 client.capabilities=async()=>({fixture:true,pm:{backend:'fixture-pm',fixture:true,unknownCapabilities:[]},tools:{backend:'command-local'},job:{adapter:'command',runner:'local',dry_run:false,backend:'command-local'},inference:{engine:'pi',model:{provider:'litellm',id:'test-model'}}});
 mount();await openProject();
 expect(await screen.findByText('真实模型 · litellm/test-model')).toBeTruthy();expect(screen.getByText('真实作业后端 · command / local（平台待验证）')).toBeTruthy();expect(screen.getByText('项目系统 · fixture')).toBeTruthy();
 expect(screen.getByText(/项目模型 · fixture\/fixture-model（与 Worker 不匹配）/)).toBeTruthy();
 await userEvent.click(screen.getByRole('tab',{name:'工作项'}));expect(screen.getByRole('heading',{name:'创建作业工作项'})).toBeTruthy();
});
test('UI-10 shows Plane external comments separately without interpreting their HTML',async()=>{
 mount();await openProject();
 await f.service.recordPlaneExternalChange({id:'plane-external-comment',tenant:f.actor.tenant,projectId:f.projectId,workitemId:'work',kind:'comment',data:{comment_id:'comment',comment_html:'<p>人工补充</p>'}});
 await waitFor(()=>expect(screen.getByText('Plane 外部评论 · work：人工补充')).toBeTruthy(),{timeout:5000});
});
