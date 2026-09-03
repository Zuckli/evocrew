import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PlaneHttpClient, planeConfig, type PlaneHttpConfig } from '../packages/adapters/src/plane-http.js';
import { PlaneNativeClient } from '../packages/adapters/src/plane-native.js';
import { PlaneWriteVerifier, type PlaneMirrorRecord, type PlaneWriteVerifyResult } from '../packages/adapters/src/plane-write-verify.js';

/**
 * Plane 写通真实链路（WBS-5.9）。
 *
 * 本脚本**默认拒绝执行**：没有 `PLANE_WRITE_OPT_IN=1` 就打印拒绝 JSON 并 `exit 2`。本轮任务没有、
 * 也不会对真实 Plane 发起写请求（见 `docs/operations/plane-write-through.md`）。
 *
 * 三重闸门：
 * 1. `PLANE_WRITE_OPT_IN=1`；
 * 2. `PLANE_WRITE_WORKSPACE=<workspace slug>`，且必须与 `PLANE_WORKSPACE_SLUG` 一致；
 * 3. 默认 dry-run，只有显式 `--apply` 才写。dry-run 只打印将要执行的操作序列，不建客户端、不发请求。
 *
 * 只操作 `harness_probe_` 前缀对象；结束时删除并在报告里列出被删除的 id。
 */

const REFUSAL = 'real-plane write requires PLANE_WRITE_OPT_IN=1 and an explicit target workspace';
const WORKSPACE_REFUSAL = 'real-plane write requires PLANE_WRITE_WORKSPACE naming the target workspace (must equal PLANE_WORKSPACE_SLUG)';
const PREFIX = 'harness_probe_';

const args = process.argv.slice(2);
const apply = args.includes('--apply') && !args.includes('--dry-run');

/** 退出码 2 = 拒绝执行（未达成 opt-in / workspace 闸门），不是失败。 */
function refuse(reason: string): never {
 process.stdout.write(`${JSON.stringify({ status: 'refused', reason })}\n`);
 process.exit(2);
}

class ProbeFailure extends Error {
 constructor(readonly stage: string, readonly reason: string, readonly httpStatus: number | null = null) {
  super(reason);
  this.name = 'ProbeFailure';
 }
}

const nonceOf = (): string => `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
const probeIdentifier = (nonce: string): string => `HPX${nonce.slice(-6).toUpperCase()}`;

interface PlanNames { project: string; issue: string; updated: string }
const namesFor = (nonce: string): PlanNames => ({ project: `${PREFIX}project_${nonce}`, issue: `${PREFIX}issue_${nonce}`, updated: `${PREFIX}issue_${nonce}_updated` });

/** dry-run 输出：操作序列本身就是全部输出，不含凭据、不含 base URL。 */
function planFor(workspace: string, nonce: string): Record<string, unknown> {
 const names = namesFor(nonce);
 return {
  status: 'dry_run',
  mode: 'dry_run',
  workspace,
  prefix: PREFIX,
  nonce,
  steps: [
   { step: 1, op: 'create_project', method: 'POST', mutates: true, verify: 'read_back', name: names.project, identifier: probeIdentifier(nonce) },
   { step: 2, op: 'create_issue', method: 'POST', mutates: true, verify: 'read_back', name: names.issue },
   { step: 3, op: 'apply_protected_write', field: 'name', value: names.updated, method: 'PATCH', mutates: true, verify: 'read_back' },
   { step: 4, op: 'delete_issue', method: 'DELETE', mutates: true, guard: `name startsWith ${PREFIX}` },
   { step: 5, op: 'delete_owned_project', method: 'DELETE', mutates: true, guard: `name startsWith ${PREFIX} and external_source=harness` },
  ],
  cleanup: { deletes: ['issue', 'project'], reports_deleted_ids: true },
 };
}

const issuePath = (native: PlaneNativeClient, projectId: string, issueId: string): string =>
 `${native.base}/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}/`;

const confirmed = <T extends { status: string }>(result: T, stage: string): T => {
 if (result.status !== 'confirmed') throw new ProbeFailure(stage, 'plane_write_not_confirmed', (result as { http_status?: number | null }).http_status ?? null);
 return result;
};

async function run(config: PlaneHttpConfig, nonce: string): Promise<Record<string, unknown>> {
 const names = namesFor(nonce);
 const evidenceDir = resolve(process.env.PLANE_WRITE_DATA_DIR ?? '.data/plane-write-e2e', nonce);
 await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
 const native = new PlaneNativeClient(new PlaneHttpClient(config), resolve(evidenceDir, 'requests.json'));
 const mirror: PlaneMirrorRecord[] = [];
 const verifier = new PlaneWriteVerifier(native, { save: async record => { mirror.push(record); } });
 const created: { kind: string; id: string; name: string }[] = [];
 const deletions: { kind: string; id: string; http_status: number | null; confirmed: boolean }[] = [];
 let write: PlaneWriteVerifyResult | null = null;
 let projectId: string | null = null;
 let issueId: string | null = null;

 let failure: { stage: string; reason: string; http_status: number | null } | null = null;
try {
  const project = confirmed(await native.createProject(`probe-project-${nonce}`, { name: names.project, identifier: probeIdentifier(nonce), description: `harness probe ${nonce}; deleted at end of run` }), 'create_project');
  if (project.status !== 'confirmed') throw new ProbeFailure('create_project', 'unreachable');
  projectId = project.value.id;
  created.push({ kind: 'project', id: project.value.id, name: names.project });

  const issue = confirmed(await native.createIssue(`probe-issue-${nonce}`, project.value.id, { name: names.issue, description_html: `<p>harness probe ${nonce}</p>` }), 'create_issue');
  if (issue.status !== 'confirmed') throw new ProbeFailure('create_issue', 'unreachable');
  issueId = issue.value.id;
  created.push({ kind: 'issue', id: issue.value.id, name: names.issue });

  write = await verifier.applyProtectedWrite({
   request_key: `probe-update-${nonce}`,
   kind: 'issue_update',
   project_id: project.value.id,
   issue_id: issue.value.id,
   source_revision: 1,
   expected_fields: { name: names.updated },
   // Baseline must come from the same read path the verifier compares against: creation responses
   // and GETs do not always serialise `updated_at` identically.
   expected_revision: await (async () => {
    const fresh = await native.getIssue(project.value.id, issue.value.id);
    return fresh.status === 'confirmed' && typeof fresh.value.updated_at === 'string' ? fresh.value.updated_at : '';
   })(),
  });
  // unconfirmed 时绝不当成功：差异保留在报告里，本地镜像也不会被更新。
  if (write.outcome !== 'confirmed') throw new ProbeFailure('apply_protected_write', write.reason ?? 'plane_write_not_confirmed', write.http_status);
  return {
   status: 'passed',
   mode: 'applied',
   workspace: config.workspace,
   nonce,
   prefix: PREFIX,
   created,
   write: { outcome: write.outcome, reason: write.reason, dispatched: write.dispatched, mirror_updated: write.mirror_updated, diff: write.diff, baseline_revision: write.baseline?.revision ?? null, observed_at: write.observed_at },
   mirror,
   deletions,
   evidence_dir: evidenceDir,
  };
 } catch (error) {
  // The report must not claim success when the write step failed.
  failure = error instanceof ProbeFailure
   ? { stage: error.stage, reason: error.reason, http_status: error.httpStatus }
   : { stage: 'unknown', reason: 'plane_write_e2e_failed', http_status: null };
  throw error;
 } finally {
  // 清理：只删 `harness_probe_` 前缀对象，删除前重新读取名字做守卫。
  if (issueId && projectId) {
   const current = await native.getIssue(projectId, issueId);
   if (current.status === 'confirmed' && String(current.value.name).startsWith(PREFIX)) {
    // Cleanup must survive throttling: 429 means nothing was deleted, so retry with Retry-After.
    let response = await native.http.request('DELETE', issuePath(native, projectId, issueId));
    for (let attempt = 0; response.status === 429 && attempt < 4; attempt++) {
      const retryAfter = Number(response.headers.get('retry-after'));
      await new Promise<void>(resolve => setTimeout(resolve, Number.isFinite(retryAfter) ? Math.max(0, retryAfter * 1000) : 1000 * 2 ** attempt));
      response = await native.http.request('DELETE', issuePath(native, projectId, issueId));
    }
    deletions.push({ kind: 'issue', id: issueId, http_status: response.status, confirmed: response.status >= 200 && response.status < 300 });
   }
  }
  if (projectId) {
   const current = await native.getProject(projectId);
   if (current.status === 'confirmed' && String(current.value.name).startsWith(PREFIX)) {
    const removed = await native.deleteOwnedProject(`probe-project-${nonce}`, projectId);
    deletions.push({ kind: 'project', id: projectId, http_status: removed.http_status, confirmed: removed.status === 'confirmed' });
   }
  }
  // 清理结果与残留一起进报告；残留即为「仍然存在的 probe 对象 id」。
  const residual: string[] = [];
  for (const entry of created) {
   const read = entry.kind === 'project' ? await native.getProject(entry.id) : projectId ? await native.getIssue(projectId, entry.id) : null;
   if (read && read.status === 'confirmed') residual.push(entry.id);
  }
  const report = {
   status: failure ? 'failed' : residual.length === 0 && deletions.every(entry => entry.confirmed) ? 'passed' : 'cleanup_failed',
   mode: 'applied',
   workspace: config.workspace,
   nonce,
   prefix: PREFIX,
   created,
   deletions,
   residual,
   ...(failure ? { failure } : {}),
   evidence_dir: evidenceDir,
  };
  await writeFile(resolve(evidenceDir, 'report.json'), `${JSON.stringify({ report, write }, null, 2)}\n`, { mode: 0o600 });
  if (report.status === 'cleanup_failed') {
   process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
   process.exit(3);
  }
  if (report.status === 'failed') {
   process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
   process.exit(1);
  }
 }
}

async function main(): Promise<void> {
 // 闸门 1、2 在读取任何 Plane 配置之前完成，保证默认路径不会触碰网络。
 if (process.env.PLANE_WRITE_OPT_IN !== '1') refuse(REFUSAL);
 if (!process.env.PLANE_WRITE_WORKSPACE) refuse(WORKSPACE_REFUSAL);
 let config: PlaneHttpConfig;
 try {
  config = await planeConfig();
 } catch {
  process.stdout.write(`${JSON.stringify({ status: 'failed', stage: 'configuration', reason: 'plane_config_invalid' })}\n`);
  process.exitCode = 1;
  return;
 }
 if (process.env.PLANE_WRITE_WORKSPACE !== config.workspace) refuse('PLANE_WRITE_WORKSPACE does not match PLANE_WORKSPACE_SLUG');
 const nonce = nonceOf();
 if (!apply) {
  // 默认 dry-run：只打印操作序列，不建客户端、不发请求。
  process.stdout.write(`${JSON.stringify(planFor(config.workspace, nonce), null, 2)}\n`);
  return;
 }
 try {
  const report = await run(config, nonce);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
 } catch (error) {
  // 不序列化 cause、响应体、请求头、环境变量或凭据。
  const safe = error instanceof ProbeFailure ? { stage: error.stage, reason: error.reason, http_status: error.httpStatus } : { stage: 'unknown', reason: 'plane_write_e2e_failed', http_status: null };
  process.stdout.write(`${JSON.stringify({ status: 'failed', ...safe })}\n`);
  process.exitCode = 1;
 }
}

await main();