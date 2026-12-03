import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { appendEvent, appendOutbox, id, lockScope, type Audit, type DbRow, type PoolClient } from '@harness/db';
import { ProjectWorkspaceVfs } from '@harness/adapters';
import { digest } from '../../../packages/db/src/repository.js';
import { DomainError, nextEffect, requireRule, parseSnapshot, hasUnpairedToolCalls, validateDag, validateFence, type Fence, type LogicalEffect } from '@harness/domain';
import type { ContextManifest, ExecutionLease, ManifestFailureTelemetry, ManifestPersonaSnapshot, ManifestProjectContext, ProjectProjection, SnapshotRef, WorkerEvent } from '@harness/contracts';
import { CommandHarness } from './commands.js';
import { isReservedSystemWorkitem, LEADER_DELIVER_WORKITEM_ID, TEAM_DREAM_WORKITEM_ID, WORKER_FAIL_REFLECT_PREFIX, WORKER_REFLECT_PREFIX } from './leader/activation.js';
import { canUnlockLeaderSteering, hasGenuineUserMessageWake } from './leader/steering.js';
import { buildTeamDreamDigest } from './leader/team-dream.js';
import { defaultAttemptStreamHub } from './stream-hub.js';

/**
 * 执行租约 TTL 上限。worker 侧 LEASE_TTL_MS 与它对齐：租约只用来判「worker 还在不在」，
 * 不承担「一次 attempt 该跑多久」——那是 Pi 的事（无墙钟上限）。定得太小会把还在干活的
 * attempt 判死（历史故障：抓一页 400KB 财报期间被判 lease_expired）。
 */
export const MAX_LEASE_TTL_MS = 600000;

export class ExecutionHarness extends CommandHarness {
  readonly vfs = new ProjectWorkspaceVfs(resolve(process.env.VFS_ROOT ?? process.env.DATA_DIR ?? '.data'));

  async assign(a: Audit, projectId: string, input: { member_id: string; workitem_id: string; work_revision: number; holder: string; leader_epoch: number; request_id: string }): Promise<DbRow> {
    return this.db.transaction(async c => {
      const policies = await this.lockPolicies(c, a.tenant, projectId);
      const lane = await this.assertLeader(c, a, projectId, input.holder, input.leader_epoch);
      const project = await this.project(c, a.tenant, projectId), data = project.data;
      requireRule(!project.stale_reason && Date.now() - new Date(String(project.observed_at)).getTime() < this.policyFreshnessMs, 'project_stale');
      requireRule(data.lifecycle === 'active', 'project_not_active');
      const work = data.workitems.find(w => w.id === input.workitem_id);
      requireRule(work && work.revision === input.work_revision, 'work_revision_conflict');
      requireRule(['ready', 'in_progress'].includes(work.state), 'work_not_executable');
      validateDag(Object.fromEntries(data.workitems.map(w => [w.id, w.dependencies])));
      requireRule(work.dependencies.every(key => data.workitems.find(w => w.id === key)?.accepted), 'dependencies_unaccepted');
      const policyVersion = policies.project.mode === null ? policies.global.version : policies.project.version;
      // Reserved internal workitems (`__leader_plan__`, `__leader_deliver__`, `__reflect__:*`) carry no external side-effect slots and are never gated by user execution approval.
      if (!isReservedSystemWorkitem(work.id)) {
        await this.checkAuthorization(c, a, projectId, {
          planDigest: data.plan_digest,
          policyVersion,
          globalEpoch: policies.global.epoch,
          projectEpoch: policies.project.epoch,
          action: 'execute',
          target: work.id,
          inScope: true,
          withinBudget: true,
          platformAllowed: true,
          resourceLeaseValid: true,
        });
      }
      await lockScope(c, a.tenant, `assign:${projectId}:${input.workitem_id}`);
      const duplicate = await c.query("SELECT a.* FROM attempts a WHERE a.tenant_id=$1 AND a.recovery_cursor->>'request_id'=$2", [a.tenant, input.request_id]);
      if (duplicate.rows[0]) {
        requireRule(duplicate.rows[0].recovery_cursor.project_id === projectId && duplicate.rows[0].recovery_cursor.workitem_id === work.id, 'assignment_key_conflict');
        return duplicate.rows[0];
      }
      const prior = await c.query('SELECT * FROM bindings WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3 ORDER BY generation DESC LIMIT 1 FOR UPDATE', [a.tenant, projectId, work.id]);
      let b = prior.rows[0];
      if (b) {
        requireRule(b.state !== 'quiescing', 'binding_quiescing');
        const isReassignmentOnReleased =
          b.state === 'released' &&
          b.member_id !== input.member_id &&
          (Number(b.work_revision) < work.revision || project.data.workspace_mode === 'sandbox_v1');
        if (isReassignmentOnReleased) {
          b = undefined;
        } else if (b.state !== 'released' && b.member_id !== input.member_id && project.data.workspace_mode === 'sandbox_v1') {
          const liveWritable = (await c.query('SELECT 1 FROM attempts WHERE tenant_id=$1 AND binding_id=$2 AND writable LIMIT 1', [a.tenant, b.id])).rowCount;
          if (!liveWritable) {
            await c.query("UPDATE bindings SET state='released', revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released'", [a.tenant, b.id, b.generation]);
            b = undefined;
          }
        }
      }
      if (b) {
        requireRule(b.member_id === input.member_id, 'recovery_original_member_required');
        if (b.state !== 'released') {
          const live = (await c.query("SELECT * FROM attempts WHERE tenant_id=$1 AND binding_id=$2 AND writable AND phase='created' ORDER BY epoch DESC LIMIT 1", [a.tenant, b.id])).rows[0];
          if (live) return live;
        }
        await this.assertConcurrencyBudget(c, a.tenant);
        if (b.state === 'released') {
          requireRule(Number(b.work_revision) <= work.revision, 'reopen_revision_required');
          const busy = await c.query("SELECT id FROM bindings WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'", [a.tenant, b.member_id]);
          requireRule(!busy.rowCount, 'recovery_waiting_original_member');
          const newB = { ...b, generation: Number(b.generation) + 1, state: 'reserved', work_revision: work.revision };
          await this.repo.reserve(a, { id: String(newB.id), memberId: String(newB.member_id), projectId, workitemId: work.id, workRevision: work.revision, generation: newB.generation, role: newB.role as 'member' | 'leader', state: 'reserved' }, c);
          b = newB;
        } else {
          await c.query('UPDATE bindings SET work_revision=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$4', [a.tenant, b.id, work.revision, b.generation]);
          b = { ...b, work_revision: work.revision };
        }
      } else {
        await this.assertConcurrencyBudget(c, a.tenant);
        const m = (await c.query("SELECT m.*, t.lifecycle AS team_lifecycle FROM members m JOIN teams t ON t.tenant_id=m.tenant_id AND t.id=m.team_id WHERE m.tenant_id=$1 AND m.id=$2 FOR UPDATE OF m", [a.tenant, input.member_id])).rows[0];
        requireRule(m && m.lifecycle === 'active' && m.team_lifecycle === 'active', 'member_not_found');
        let memberId = String(m.id), role = m.role as 'member' | 'leader';
        const busy = await c.query("SELECT * FROM bindings WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'", [a.tenant, memberId]);
        const isWorkerReflect = work.id.startsWith(WORKER_REFLECT_PREFIX) || work.id.startsWith(WORKER_FAIL_REFLECT_PREFIX);
        if (role === 'leader') {
          requireRule(m.team_id === project.team_id, 'leader_team_fixed');
          requireRule(lane.slot === 'direct_execution', 'leader_direct_slot_required');
        } else if (!isWorkerReflect && (busy.rowCount || m.team_id !== project.team_id)) {
          memberId = (await this.repo.fork(a, memberId, String(project.team_id), input.request_id, [projectId], c)).id;
          role = 'member';
        } else if (isWorkerReflect && busy.rowCount) {
          throw new DomainError('reflection_member_busy');
        }
        const bindingId = id();
        await this.repo.reserve(a, { id: bindingId, memberId, projectId, workitemId: work.id, workRevision: work.revision, generation: 1, role, state: 'reserved' }, c);
        b = (await c.query('SELECT * FROM bindings WHERE tenant_id=$1 AND id=$2', [a.tenant, bindingId])).rows[0]!;
      }
      for (const action of work.actions ?? []) {
        const existing = (await c.query('SELECT * FROM logical_effects WHERE tenant_id=$1 AND execution_intent_id=$2 AND step_id=$3 AND action_generation=$4', [a.tenant, b.id, action.step_id, action.generation])).rows[0];
        const hash = digest({ action: action.action, target: action.target, args: action.args });
        if (existing) {
          requireRule(existing.payload_digest === hash, 'effect_payload_conflict');
          if (existing.state === 'planned') await c.query('UPDATE logical_effects SET plan_digest=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [a.tenant, existing.id, data.plan_digest]);
          continue;
        }
        const previous = (await c.query('SELECT * FROM logical_effects WHERE tenant_id=$1 AND execution_intent_id=$2 AND step_id=$3 ORDER BY action_generation DESC LIMIT 1', [a.tenant, b.id, action.step_id])).rows[0];
        const effectId = id();
        if (previous) nextEffect(this.effectFrom(previous), { id: effectId, tenantId: a.tenant, executionIntentId: String(b.id), stepId: action.step_id, actionGeneration: action.generation, payloadDigest: hash, target: action.target, state: 'planned', receipt: null, predecessor: String(previous.id) }, { explicitNewAction: true, pmConfirmed: true, authorized: true });
        else requireRule(action.generation === 1, 'effect_generation_invalid');
        const unresolved = await c.query("SELECT id FROM logical_effects WHERE tenant_id=$1 AND target=$2 AND state IN ('admitted','possibly_dispatched','quarantined')", [a.tenant, action.target]);
        requireRule(!unresolved.rowCount, 'conflicting_target_unknown');
        await c.query("INSERT INTO logical_effects(tenant_id,id,project_id,execution_intent_id,step_id,action_generation,predecessor,action,target,payload,payload_digest,plan_digest,state,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'planned',$13,$14)", [a.tenant, effectId, projectId, b.id, action.step_id, action.generation, previous?.id ?? null, action.action, action.target, action.args, hash, data.plan_digest, a.actor, a.correlation]);
      }
      const next = await this.createAttempt(c, a, b, project, Number(lane.epoch), input.request_id);
      await appendEvent(c, a, projectId, 'AssignmentCreated', { binding_id: b.id, member_id: b.member_id, attempt_id: next.id });
      return next;
    });
  }

  async assertConcurrencyBudget(c: PoolClient, tenant: string): Promise<void> {
    await lockScope(c, tenant, 'concurrency:attempt');
    const active = Number((await c.query('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND writable', [tenant])).rows[0]?.n ?? 0);
    requireRule(active < this.maxActiveAttempts, 'concurrency_budget_exhausted');
  }

  effectFrom(r: DbRow): LogicalEffect {
    return { id: String(r.id), tenantId: String(r.tenant_id), executionIntentId: String(r.execution_intent_id), stepId: String(r.step_id), actionGeneration: Number(r.action_generation), payloadDigest: String(r.payload_digest), target: String(r.target), state: r.state as LogicalEffect['state'], receipt: r.receipt, predecessor: r.predecessor as string | null };
  }

  async createAttempt(c: PoolClient, a: Audit, b: DbRow, project: DbRow & { data: ProjectProjection }, leaderEpoch: number, requestId: string): Promise<DbRow> {
    await lockScope(c, a.tenant, `binding:${b.id}`);
    const prior = (await c.query('SELECT * FROM attempts WHERE tenant_id=$1 AND binding_id=$2 ORDER BY epoch DESC LIMIT 1 FOR UPDATE', [a.tenant, b.id])).rows[0];
    const recovering = prior && ['created', 'running'].includes(String(prior.phase)) ? prior : null;
    await c.query("UPDATE attempts SET writable=false,phase=CASE WHEN phase IN ('created','running') THEN 'recovering' ELSE phase END,revision=revision+1 WHERE tenant_id=$1 AND binding_id=$2 AND writable", [a.tenant, b.id]);
    if (prior?.id && project.data.workspace_mode === 'sandbox_v1') {
      await this.vfs.fenceAttemptLayer(String(prior.id)).catch(() => {});
    }
    if (recovering) await this.attemptPhase(c, a, String(b.project_id), recovering, 'recovering', 'attempt_recovered');
    const authority = (await c.query('SELECT epoch FROM authority WHERE tenant_id=$1', [a.tenant])).rows[0];
    requireRule(authority, 'authority_missing');
    const attemptId = id(), epoch = Number(prior?.epoch ?? 0) + 1;
    const policies = await this.lockPolicies(c, a.tenant, String(b.project_id));
    const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, b.member_id])).rows[0];
    requireRule(member, 'member_missing');
    const effects = (await c.query('SELECT * FROM logical_effects WHERE tenant_id=$1 AND execution_intent_id=$2 ORDER BY created_at,id', [a.tenant, b.id])).rows;
    const inputs = b.role === 'leader' ? (await c.query("SELECT id,seq,payload FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND state<>'resolved' ORDER BY seq LIMIT 100", [a.tenant, b.project_id])).rows : [];
    requireRule(project.data.runtime || this.pm.profile.fixture, 'runtime_manifest_unconfigured');
    const assignedWork = project.data.workitems.find(w => w.id === b.workitem_id);
    requireRule(assignedWork, 'workitem_not_found');

    let sandboxExtras: Partial<ContextManifest> = {};
    if (project.data.workspace_mode === 'sandbox_v1') {
      const profileRow = (await c.query('SELECT * FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [a.tenant, b.member_id])).rows[0];
      const skillRows = (await c.query("SELECT slug, name, description, category, supporting_files FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active' ORDER BY pinned DESC, use_count DESC, updated_at DESC", [a.tenant, b.member_id])).rows;
      const personaSnapshot: ManifestPersonaSnapshot = {
        display_name: String(profileRow?.display_name ?? `${b.role === 'leader' ? 'Leader' : 'Worker'} · ${String(b.member_id).slice(0, 8)}`),
        bio: String(profileRow?.bio ?? ''),
        is_blank_slate: Boolean(profileRow?.is_blank_slate ?? (b.role === 'member')),
        specialty_tags: Array.isArray(profileRow?.specialty_tags) ? profileRow.specialty_tags.map(String) : [],
        bounded_memory: String(profileRow?.bounded_memory ?? ''),
        ...(profileRow?.runner_config ? { runner_config: profileRow.runner_config as NonNullable<ManifestPersonaSnapshot['runner_config']> } : {}),
        skills_catalog: skillRows.map(s => ({
          slug: String(s.slug),
          name: String(s.name),
          description: String(s.description),
          category: String(s.category ?? 'general'),
          supporting_file_paths: Object.keys((s.supporting_files ?? {}) as Record<string, unknown>).sort(),
        })),
      };

      const pbRow = (
        await c.query('SELECT playbook_md, shared_assets FROM team_playbooks WHERE tenant_id=$1 AND team_id=$2', [a.tenant, project.team_id])
      ).rows[0];
      const teamPlaybookMd = typeof pbRow?.playbook_md === 'string' && pbRow.playbook_md.trim() ? pbRow.playbook_md.trim() : undefined;
      const rawSharedAssets = (pbRow?.shared_assets && typeof pbRow.shared_assets === 'object' ? pbRow.shared_assets : {}) as Record<string, unknown>;
      const teamSharedAssetEntries = Object.entries(rawSharedAssets)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => ({ name: k, bytes: Buffer.from(String(v), 'utf8') }));
      const teamSharedAssetPaths = teamSharedAssetEntries.map(e => e.name).sort();

      const vfsManifest = await this.vfs.ensureProjectInitialized({
        tenantId: a.tenant,
        projectId: String(b.project_id),
        projectName: project.data.name,
        ...(project.data.description !== undefined ? { description: project.data.description } : {}),
        ...(teamSharedAssetEntries.length ? { teamAssets: teamSharedAssetEntries } : {}),
      });
      const currentRev = vfsManifest.revisions[String(vfsManifest.current_revision)];
      const inputFiles = Object.values(currentRev?.files ?? {})
        .filter(f => f.rel_path.startsWith('inputs/'))
        .map(f => ({ name: f.rel_path.slice('inputs/'.length), bytes: f.byte_length, rel_path: f.rel_path }));

      const activeContracts: NonNullable<ManifestProjectContext['active_contracts']> = [];
      if (assignedWork.meta?.contract_refs?.length) {
        const revDir = this.vfs.revisionPath(a.tenant, String(b.project_id), vfsManifest.current_revision);
        let contractBudget = 4000;
        for (const rawRef of assignedWork.meta.contract_refs.slice(0, 10)) {
          if (contractBudget <= 120) break;
          const cleanRef = rawRef.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
          if (!cleanRef || cleanRef.includes('..')) continue;
          try {
            const fullText = await readFile(join(revDir, ...cleanRef.split('/')), 'utf8');
            const cap = Math.min(contractBudget, 1500);
            const truncated = fullText.length > cap;
            const excerpt = truncated ? fullText.slice(0, cap) : fullText;
            activeContracts.push({ path: cleanRef, excerpt, truncated });
            contractBudget -= excerpt.length;
          } catch {
            /* contract file may not exist or be binary; worker can still check via read/ls */
          }
        }
      }

      const wid = String(b.workitem_id);
      const roleIntent: NonNullable<ContextManifest['role_intent']> =
        wid === LEADER_DELIVER_WORKITEM_ID
          ? 'leader_delivery'
          : wid === TEAM_DREAM_WORKITEM_ID
            ? 'team_dream'
            : wid.startsWith(WORKER_REFLECT_PREFIX)
              ? 'worker_reflection'
              : wid.startsWith(WORKER_FAIL_REFLECT_PREFIX)
                ? 'worker_failure_reflection'
                : b.role === 'leader'
                  ? 'leader_decision'
                  : 'workitem_execution';

      let dreamDigest: ManifestProjectContext['dream_digest'];
      if (roleIntent === 'team_dream') {
        const lastDreamRow = (
          await c.query(
            `SELECT COALESCE(max(seq), 0)::bigint AS seq FROM project_events
             WHERE tenant_id=$1 AND project_id=$2 AND kind IN ('team_dream_completed', 'team_dream_skipped')`,
            [a.tenant, b.project_id],
          )
        ).rows[0];
        dreamDigest = await buildTeamDreamDigest(c, a.tenant, String(b.project_id), String(project.team_id), Number(lastDreamRow?.seq ?? 0));
      }

      let teamPersonas: ManifestProjectContext['team_personas'];
      let currentWorkitems: ManifestProjectContext['current_workitems'];
      let leaderDialogue: ManifestProjectContext['leader_dialogue'];
      if (roleIntent === 'leader_decision') {
        const teamRows = (
          await c.query(
            `SELECT m.id, m.role, p.display_name, p.bio, p.is_blank_slate, p.specialty_tags
             FROM members m
             LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
             WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.lifecycle='active'
             ORDER BY m.role ASC, m.created_at ASC`,
            [a.tenant, project.team_id],
          )
        ).rows;
        const memberIds = teamRows.map(r => String(r.id));
        const allSkills = memberIds.length
          ? (
              await c.query(
                "SELECT member_id, slug, name, description, category, use_count FROM member_skills WHERE tenant_id=$1 AND member_id=ANY($2::text[]) AND status='active' ORDER BY use_count DESC, updated_at DESC",
                [a.tenant, memberIds],
              )
            ).rows
          : [];
        teamPersonas = teamRows.map(r => ({
          member_id: String(r.id),
          display_name: String(r.display_name ?? `${r.role === 'leader' ? 'Leader' : 'Worker'} · ${String(r.id).slice(0, 8)}`),
          role: r.role as 'leader' | 'member',
          is_blank_slate: Boolean(r.is_blank_slate ?? (r.role === 'member')),
          bio: String(r.bio ?? ''),
          specialty_tags: Array.isArray(r.specialty_tags) ? r.specialty_tags.map(String) : [],
          skills: allSkills
            .filter(s => String(s.member_id) === String(r.id))
            .map(s => ({
              slug: String(s.slug),
              name: String(s.name),
              description: String(s.description),
              category: String(s.category ?? 'general'),
              use_count: Number(s.use_count ?? 0),
            })),
        }));

        // `direct_worker` needs the workitem → Worker mapping: the Leader must know which item is whose.
        const assignedRows = (
          await c.query(
            `SELECT DISTINCT ON (b.workitem_id) b.workitem_id, b.member_id, COALESCE(p.display_name, b.member_id) AS display_name
             FROM bindings b
             LEFT JOIN member_profiles p ON p.tenant_id=b.tenant_id AND p.member_id=b.member_id
             WHERE b.tenant_id=$1 AND b.project_id=$2 AND b.role='member'
             ORDER BY b.workitem_id, b.created_at DESC, b.id DESC`,
            [a.tenant, b.project_id],
          )
        ).rows;
        const assigneeByWorkitem = new Map(
          assignedRows.map(row => [String(row.workitem_id), { memberId: String(row.member_id), name: String(row.display_name) }]),
        );
        currentWorkitems = (project.data.workitems ?? [])
          .filter(w => !isReservedSystemWorkitem(w.id) && w.state !== 'superseded' && w.state !== 'cancelled')
          .map(w => {
            const assignee = assigneeByWorkitem.get(w.id);
            // The manifest schema has one free-text slot per item, so the assignment is folded into it.
            const assignment = assignee ? `负责成员：${assignee.name}（${assignee.memberId}）` : null;
            const description = [assignment, w.meta?.description].filter((part): part is string => Boolean(part && part.trim())).join('\n');
            return {
              id: w.id,
              title: w.title,
              state: w.state,
              accepted: Boolean(w.accepted),
              dependencies: [...(w.dependencies ?? [])],
              ...(description ? { description } : {}),
            };
          });

        const dialogueEvents = (
          await c.query(
            `SELECT kind, data, created_at FROM project_events
             WHERE tenant_id=$1 AND project_id=$2
               AND kind IN ('leader_user_message', 'leader.replied', 'plan.recorded')
             ORDER BY seq ASC
             LIMIT 30`,
            [a.tenant, b.project_id],
          )
        ).rows;
        const turns: NonNullable<ManifestProjectContext['leader_dialogue']> = [];
        for (const ev of dialogueEvents) {
          const d = (ev.data ?? {}) as Record<string, unknown>;
          const at = new Date(String(ev.created_at)).toISOString();
          if (ev.kind === 'leader_user_message' && typeof d.text === 'string' && d.text.trim()) {
            turns.push({ role: 'user', text: d.text.trim(), at });
          } else if (ev.kind === 'leader.replied' && typeof d.message === 'string' && d.message.trim()) {
            const qs = Array.isArray(d.questions) ? d.questions.map(String).filter(Boolean) : [];
            const fullText = qs.length > 0 ? `${d.message.trim()}\n提问：${qs.join('；')}` : d.message.trim();
            turns.push({ role: 'leader', text: fullText, at });
          } else if (ev.kind === 'plan.recorded') {
            const cnt = typeof d.planned_workitem_count === 'number' ? d.planned_workitem_count : Number(d.workitem_count ?? 0);
            const rat = typeof d.rationale === 'string' ? d.rationale.trim() : '';
            turns.push({ role: 'leader', text: `【已提交规划（${cnt} 项任务）】${rat}`, at });
          }
        }
        // Fallback to projection messages if no `leader_user_message` events were written (e.g. legacy Message command)
        if (turns.length === 0 && (project.data.messages ?? []).length > 0) {
          for (const msg of (project.data.messages ?? []).slice(-10)) {
            if (msg.text?.trim()) turns.push({ role: 'user', text: msg.text.trim() });
          }
        }
        if (turns.length > 0) leaderDialogue = turns;
      }

      const reflectSourceAttempt =
        wid.startsWith(WORKER_REFLECT_PREFIX) || wid.startsWith(WORKER_FAIL_REFLECT_PREFIX)
          ? wid.split(':')[2]
          : undefined;

      let failureTelemetry: ManifestFailureTelemetry | undefined;
      if (roleIntent === 'worker_failure_reflection' && reflectSourceAttempt) {
        const srcAttempt = (
          await c.query('SELECT phase FROM attempts WHERE tenant_id=$1 AND id=$2', [a.tenant, reflectSourceAttempt])
        ).rows[0];
        const srcEvents = (
          await c.query(
            `SELECT kind, payload FROM worker_events
             WHERE tenant_id=$1 AND attempt_id=$2
               AND kind IN ('budget_exhausted', 'tool.finished', 'message_end', 'agent_settled')
             ORDER BY local_seq ASC`,
            [a.tenant, reflectSourceAttempt],
          )
        ).rows;
        let budgetExh: ManifestFailureTelemetry['budget_exhausted'] = null;
        let errMsg: string | null = null;
        const recentTools: NonNullable<ManifestFailureTelemetry['recent_tools']> = [];
        for (const ev of srcEvents) {
          const p = (ev.payload ?? {}) as Record<string, unknown>;
          if (ev.kind === 'budget_exhausted') {
            budgetExh = {
              limit: String(p.limit ?? 'unknown'),
              value: Number(p.value ?? 0),
              ...(p.used && typeof p.used === 'object' ? { used: p.used as { turns?: number; tool_calls?: number } } : {}),
            };
          } else if (ev.kind === 'tool.finished') {
            recentTools.push({
              tool: String(p.tool ?? 'unknown'),
              outcome: String(p.outcome ?? 'unknown'),
              ...(typeof p.summary === 'string' && p.summary ? { summary: p.summary.slice(0, 200) } : {}),
            });
          } else if (ev.kind === 'message_end' && p.stop_reason === 'error') {
            errMsg = '模型响应异常或上游网关超时 (stop_reason=error)';
          }
        }
        const layerDiff = await this.vfs.diffAttemptLayer(reflectSourceAttempt).catch(() => null);
        const draftFiles = layerDiff
          ? [...layerDiff.added, ...layerDiff.modified]
              .map(f => f.rel_path)
              .filter(rel => rel !== 'PROJECT_BRIEF.md' && !rel.startsWith('inputs/') && !rel.startsWith('team-assets/'))
          : [];
        const srcWorkId = wid.split(':')[1] ?? '';
        const srcWorkObj = project.data.workitems.find(w => w.id === srcWorkId);
        failureTelemetry = {
          failed_attempt_id: reflectSourceAttempt,
          failure_phase: String(srcAttempt?.phase ?? 'failed'),
          budget_exhausted: budgetExh,
          error_message: errMsg,
          recent_tools: recentTools.slice(-8),
          draft_files: draftFiles,
          retry_count: Number(srcWorkObj?.meta?.retry_count ?? 0),
          max_retries: Number(srcWorkObj?.meta?.max_retries ?? 3),
        };
      }

      let carryOverFiles: string[] | undefined;
      const carryAttemptId =
        roleIntent === 'workitem_execution' && assignedWork.meta?.preserve_drafts && assignedWork.meta?.carry_over_attempt_id
          ? assignedWork.meta.carry_over_attempt_id
          : undefined;
      if (carryAttemptId) {
        const diff = await this.vfs.diffAttemptLayer(carryAttemptId).catch(() => null);
        if (diff) {
          carryOverFiles = [...diff.added, ...diff.modified]
            .map(f => f.rel_path)
            .filter(rel => rel !== 'PROJECT_BRIEF.md' && !rel.startsWith('inputs/') && !rel.startsWith('team-assets/'));
        }
      }

      const liveBusinessItems = (project.data.workitems ?? []).filter(
        w => !isReservedSystemWorkitem(w.id) && w.state !== 'cancelled' && w.state !== 'superseded',
      );
      const serializedInputs = inputs.map(m => ({ id: String(m.id), seq: String(m.seq), text: JSON.stringify(m.payload) }));
      // Steering tools are only unlocked by a genuine user message on a plan-confirmed project: an
      // unconfirmed sandbox plan must never expose `direct_worker` / `broadcast_team_notice` (§6.4.6).
      const userWake =
        roleIntent === 'leader_decision' &&
        hasGenuineUserMessageWake(serializedInputs, liveBusinessItems.length) &&
        canUnlockLeaderSteering(project.data);

      const projectContext: ManifestProjectContext = {
        ...(project.data.description !== undefined ? { description: project.data.description } : {}),
        vfs_revision: vfsManifest.current_revision,
        input_files: inputFiles,
        ...(teamPersonas ? { team_personas: teamPersonas } : {}),
        ...(currentWorkitems ? { current_workitems: currentWorkitems } : {}),
        ...(leaderDialogue ? { leader_dialogue: leaderDialogue } : {}),
        ...(assignedWork.meta?.description ? { workitem_description: assignedWork.meta.description } : {}),
        ...(assignedWork.meta?.acceptance_criteria ? { acceptance_criteria: assignedWork.meta.acceptance_criteria } : {}),
        ...(reflectSourceAttempt ? { reflection_source_attempt_id: reflectSourceAttempt } : {}),
        ...(failureTelemetry ? { failure_telemetry: failureTelemetry } : {}),
        ...(carryAttemptId ? { carry_over_attempt_id: carryAttemptId } : {}),
        ...(carryOverFiles?.length ? { carry_over_files: carryOverFiles } : {}),
        ...(assignedWork.meta?.leader_retry_guidance ? { leader_retry_guidance: assignedWork.meta.leader_retry_guidance } : {}),
        ...(assignedWork.meta?.last_failure_summary ? { last_failure_summary: assignedWork.meta.last_failure_summary } : {}),
        ...(assignedWork.meta?.last_review_feedback ? { last_review_feedback: assignedWork.meta.last_review_feedback } : {}),
        ...(assignedWork.meta?.leader_directive ? { leader_directive: assignedWork.meta.leader_directive } : {}),
        ...(assignedWork.meta?.reopen_mode ? { reopen_mode: assignedWork.meta.reopen_mode } : {}),
        ...(assignedWork.meta?.self_check_broadcast_id ? { self_check_broadcast_id: assignedWork.meta.self_check_broadcast_id } : {}),
        ...(assignedWork.meta?.is_final_delivery || wid === LEADER_DELIVER_WORKITEM_ID ? { is_final_delivery: true } : {}),
        ...(roleIntent === 'leader_decision' ? { has_user_message_wake: userWake } : {}),
        ...(project.data.team_broadcasts?.length ? { team_broadcasts: project.data.team_broadcasts } : {}),
        ...(teamPlaybookMd ? { team_playbook: teamPlaybookMd } : {}),
        ...(teamSharedAssetPaths.length ? { team_shared_assets: teamSharedAssetPaths } : {}),
        ...(activeContracts.length ? { active_contracts: activeContracts } : {}),
        ...(dreamDigest ? { dream_digest: dreamDigest } : {}),
      };

      sandboxExtras = {
        workspace_mode: 'sandbox_v1',
        role_intent: roleIntent,
        persona_snapshot: personaSnapshot,
        project_context: projectContext,
        extension_versions: { controlled_tools: '1', workspace_sandbox: '1', hermes_persona: '1', anysearch: '1' },
      };
    }

    const manifest: ContextManifest = {
      schema_version: 1,
      id: id(),
      tenant_id: a.tenant,
      project_id: String(b.project_id),
      member_id: String(b.member_id),
      binding_id: String(b.id),
      binding_generation: Number(b.generation),
      attempt_id: attemptId,
      role: b.role as 'leader' | 'member',
      workitem: assignedWork,
      authority_epoch: String(authority.epoch),
      leader_epoch: leaderEpoch,
      attempt_epoch: epoch,
      plan_digest: project.data.plan_digest,
      work_revision: Number(b.work_revision),
      memory_ref: member.memory_head as string | null,
      pi_version: '1.4.0',
      extension_versions: { controlled_tools: '1' },
      model: project.data.runtime?.model ?? { provider: 'fixture', id: 'fixture-model' },
      tools: [...new Set(effects.map(e => String(e.action)))],
      action_slots: effects.map(e => ({ effect_id: String(e.id), action: String(e.action), target: String(e.target), args: e.payload as Record<string, unknown>, payload_digest: String(e.payload_digest), state: String(e.state), receipt: e.receipt })),
      policy_version: policies.project.mode === null ? policies.global.version : policies.project.version,
      global_epoch: policies.global.epoch,
      project_epoch: policies.project.epoch,
      mailbox_inputs: inputs.map(m => ({ id: String(m.id), seq: String(m.seq), text: JSON.stringify(m.payload) })),
      reconciled_effects_highwater: digest(effects.map(e => [e.id, e.revision])),
      ...sandboxExtras,
    };

    await c.query('INSERT INTO context_manifests(tenant_id,id,digest,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6)', [a.tenant, manifest.id, digest(manifest), manifest, a.actor, a.correlation]);
    // Bound Leader session snapshot accumulation: keep thread continuity for normal interactive chat (< 8 turns),
    // but reset snapshot tree on marathon projects (>= 8 generations) so 100+ stale turns never rot planning context.
    const resetLeaderSnapshot =
      (String(b.workitem_id) === '__leader_plan__' && Number(prior?.snapshot_generation ?? 0) >= 8) ||
      String(b.workitem_id) === TEAM_DREAM_WORKITEM_ID;
    const inheritedSnapshotRef = resetLeaderSnapshot ? null : (prior?.snapshot_ref ?? null);
    const inheritedSnapshotGen = resetLeaderSnapshot ? 0 : Number(prior?.snapshot_generation ?? 0);
    const result = await c.query("INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,predecessor,epoch,authority_epoch,assigned_by_leader_epoch,phase,context_manifest_ref,recovery_cursor,snapshot_ref,snapshot_generation,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'created',$9,$10,$11,$12,$13,$14) RETURNING *", [a.tenant, attemptId, b.id, b.generation, prior?.id ?? null, epoch, authority.epoch, leaderEpoch, manifest.id, { request_id: requestId, project_id: b.project_id, workitem_id: b.workitem_id }, inheritedSnapshotRef, inheritedSnapshotGen, a.actor, a.correlation]);
    await c.query('INSERT INTO execution_leases(tenant_id,id,attempt_id,capabilities,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6)', [a.tenant, id(), attemptId, JSON.stringify(manifest.tools), a.actor, a.correlation]);
    await appendOutbox(c, a, attemptId, epoch, 'AttemptCreated', { attempt_id: attemptId });
    await this.attemptPhase(c, a, String(b.project_id), result.rows[0]!, 'created', 'attempt_created');
    return result.rows[0]!;
  }

  async claimExecution(tenant: string, worker: string, ttlMs: number): Promise<ExecutionLease | null> {
    requireRule(ttlMs > 0 && ttlMs <= MAX_LEASE_TTL_MS, 'invalid_ttl');
    return this.db.transaction(async c => {
      const candidates = (await c.query("SELECT l.id,b.id AS binding_id,b.project_id,b.workitem_id,b.work_revision,b.role,a.context_manifest_ref,a.assigned_by_leader_epoch FROM execution_leases l JOIN attempts a ON a.tenant_id=l.tenant_id AND a.id=l.attempt_id JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE l.tenant_id=$1 AND a.writable AND b.state<>'released' AND (l.state='queued' OR l.state='active' AND l.deadline<=clock_timestamp()) ORDER BY l.created_at,l.id LIMIT 50", [tenant])).rows;
      let candidate: DbRow | undefined, needsContextRefresh = false;
      for (const row of candidates) {
        const policies = await this.lockPolicies(c, tenant, String(row.project_id));
        const reservedSystem = isReservedSystemWorkitem(String(row.workitem_id));
        if (policies.global.barrier || policies.project.barrier || (!reservedSystem && (!policies.global.fresh || !policies.project.fresh))) continue;
        const p = await this.project(c, tenant, String(row.project_id)), work = p.data.workitems.find(w => w.id === row.workitem_id);
        const context = (await c.query('SELECT data FROM context_manifests WHERE tenant_id=$1 AND id=$2', [tenant, row.context_manifest_ref])).rows[0]?.data as ContextManifest;
        const planDigestValid = p.data.workspace_mode === 'sandbox_v1' || p.data.plan_digest === context.plan_digest;
        if (p.stale_reason || Date.now() - new Date(String(p.observed_at)).getTime() > this.policyFreshnessMs || p.data.lifecycle !== 'active' || !work || !['ready', 'in_progress'].includes(work.state) || work.revision !== row.work_revision || !planDigestValid || !work.dependencies.every(dep => p.data.workitems.find(w => w.id === dep)?.accepted)) continue;
        if (row.role === 'leader') {
          const lane = (await c.query('SELECT * FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [tenant, row.project_id])).rows[0];
          if (lane?.holder && new Date(String(lane.lease_deadline)).getTime() > Date.now() && (lane.slot !== 'direct_execution' || lane.epoch !== row.assigned_by_leader_epoch)) continue;
        }
        const version = policies.project.mode === null ? policies.global.version : policies.project.version;
        if (!reservedSystem) {
          try {
            await this.checkAuthorization(c, { tenant, actor: 'lease-admission', correlation: id() }, String(row.project_id), {
              planDigest: context.plan_digest,
              policyVersion: version,
              globalEpoch: policies.global.epoch,
              projectEpoch: policies.project.epoch,
              action: 'execute',
              target: work.id,
              inScope: true,
              withinBudget: true,
              platformAllowed: true,
              resourceLeaseValid: true,
            });
          } catch (error) {
            if (error instanceof DomainError) continue;
            throw error;
          }
        }
        candidate = row;
        needsContextRefresh = context.policy_version !== version || context.global_epoch !== policies.global.epoch || context.project_epoch !== policies.project.epoch;
        break;
      }
      if (!candidate) return null;
      await lockScope(c, tenant, `binding:${candidate.binding_id}`);
      const found = await c.query("SELECT l.* FROM execution_leases l JOIN attempts a ON a.tenant_id=l.tenant_id AND a.id=l.attempt_id WHERE l.tenant_id=$1 AND l.id=$2 AND a.writable AND (l.state='queued' OR l.state='active' AND l.deadline<=clock_timestamp()) FOR UPDATE OF l SKIP LOCKED", [tenant, candidate.id]);
      let lease = found.rows[0];
      if (!lease) return null;
      const old = (await c.query('SELECT * FROM attempts WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, lease.attempt_id])).rows[0]!;
      const b = (await c.query("SELECT * FROM bindings WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released' FOR UPDATE", [tenant, old.binding_id, old.binding_generation])).rows[0];
      requireRule(b, 'binding_not_active');
      let assignedLeaderEpoch = Number(old.assigned_by_leader_epoch);
      if (b.role === 'leader') {
        const lane = (await c.query('SELECT * FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2 FOR UPDATE', [tenant, b.project_id])).rows[0];
        requireRule(lane, 'leader_lane_missing');
        const valid = lane.epoch === old.assigned_by_leader_epoch && lane.slot === 'direct_execution' && new Date(String(lane.lease_deadline)).getTime() > Date.now();
        if (!valid) {
          if (lane.holder && new Date(String(lane.lease_deadline)).getTime() > Date.now()) return null;
          const nextLane = (await c.query("UPDATE leader_sessions SET holder=$3,slot='direct_execution',epoch=epoch+1,lease_deadline=clock_timestamp()+$4*interval '1 millisecond',revision=revision+1 WHERE tenant_id=$1 AND project_id=$2 RETURNING epoch", [tenant, b.project_id, `leader-recovery:${worker}`, ttlMs])).rows[0]!;
          assignedLeaderEpoch = Number(nextLane.epoch);
        }
      }
      if (lease.state === 'active' || assignedLeaderEpoch !== Number(old.assigned_by_leader_epoch) || needsContextRefresh) {
        await c.query("UPDATE execution_leases SET state='expired' WHERE tenant_id=$1 AND id=$2", [tenant, lease.id]);
        const project = await this.project(c, tenant, String(b.project_id));
        const next = await this.createAttempt(c, { tenant, actor: 'lease-recovery', correlation: id() }, b, project, assignedLeaderEpoch, `lease-recovery:${lease.id}:${lease.claim_generation}`);
        lease = (await c.query('SELECT * FROM execution_leases WHERE tenant_id=$1 AND attempt_id=$2', [tenant, next.id])).rows[0]!;
      }
      if (b.role === 'leader') await c.query("UPDATE leader_sessions SET lease_deadline=clock_timestamp()+$4*interval '1 millisecond' WHERE tenant_id=$1 AND project_id=$2 AND epoch=$3 AND slot='direct_execution'", [tenant, b.project_id, assignedLeaderEpoch, ttlMs]);
      const r = await c.query("UPDATE execution_leases SET state='active',worker_id=$3,deadline=clock_timestamp()+$4*interval '1 millisecond',claim_generation=claim_generation+1 WHERE tenant_id=$1 AND id=$2 RETURNING *", [tenant, lease.id, worker, ttlMs]);
      const result = r.rows[0]!;
      const claimed = (await c.query("UPDATE attempts SET phase='running',runtime_ref=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *", [tenant, result.attempt_id, worker])).rows[0]!;
      await this.attemptPhase(c, { tenant, actor: worker, correlation: id() }, String(b.project_id), claimed, 'running', 'lease_claimed');
      await c.query("UPDATE bindings SET state='active',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3", [tenant, b.id, b.generation]);
      const manifest = (await c.query('SELECT m.data,m.digest,a.snapshot_ref FROM attempts a JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref WHERE a.tenant_id=$1 AND a.id=$2', [tenant, result.attempt_id])).rows[0]!;
      return { id: String(result.id), worker_id: worker, claim_generation: Number(result.claim_generation), deadline: new Date(String(result.deadline)).toISOString(), manifest: manifest.data as ContextManifest, manifest_digest: String(manifest.digest), snapshot_ref: manifest.snapshot_ref as SnapshotRef | null };
    });
  }

  async ownedLease(c: PoolClient, tenant: string, worker: string, leaseId: string, generation: number): Promise<{ lease: DbRow; attempt: DbRow; binding: DbRow; manifest: ContextManifest }> {
    const scope = (await c.query('SELECT a.binding_id FROM execution_leases l JOIN attempts a ON a.tenant_id=l.tenant_id AND a.id=l.attempt_id WHERE l.tenant_id=$1 AND l.id=$2', [tenant, leaseId])).rows[0];
    requireRule(scope, 'execution_lease_fenced');
    await lockScope(c, tenant, `binding:${scope.binding_id}`);
    const lease = (await c.query("SELECT * FROM execution_leases WHERE tenant_id=$1 AND id=$2 AND worker_id=$3 AND claim_generation=$4 AND state='active' AND deadline>clock_timestamp() FOR UPDATE", [tenant, leaseId, worker, generation])).rows[0];
    requireRule(lease, 'execution_lease_fenced');
    const attempt = (await c.query('SELECT * FROM attempts WHERE tenant_id=$1 AND id=$2 AND writable FOR UPDATE', [tenant, lease.attempt_id])).rows[0];
    requireRule(attempt, 'attempt_fenced');
    const binding = (await c.query("SELECT * FROM bindings WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released'", [tenant, attempt.binding_id, attempt.binding_generation])).rows[0];
    requireRule(binding, 'binding_fenced');
    const authority = (await c.query('SELECT epoch FROM authority WHERE tenant_id=$1', [tenant])).rows[0];
    requireRule(authority?.epoch === attempt.authority_epoch, 'authority_fenced');
    const manifest = (await c.query('SELECT data FROM context_manifests WHERE tenant_id=$1 AND id=$2', [tenant, attempt.context_manifest_ref])).rows[0]?.data as ContextManifest;
    return { lease, attempt, binding, manifest };
  }

  async renewExecution(tenant: string, worker: string, leaseId: string, generation: number, ttlMs: number): Promise<string> {
    requireRule(ttlMs > 0 && ttlMs <= MAX_LEASE_TTL_MS, 'invalid_ttl');
    return this.db.transaction(async c => {
      const owned = await this.ownedLease(c, tenant, worker, leaseId, generation), m = owned.manifest;
      await this.checkExecutionFence(c, tenant, owned, { authorityEpoch: m.authority_epoch, leaderEpoch: m.leader_epoch, attemptEpoch: m.attempt_epoch, bindingGeneration: m.binding_generation });
      if (owned.binding.role === 'leader') await c.query("UPDATE leader_sessions SET lease_deadline=clock_timestamp()+$4*interval '1 millisecond' WHERE tenant_id=$1 AND project_id=$2 AND epoch=$3 AND slot='direct_execution'", [tenant, owned.binding.project_id, m.leader_epoch, ttlMs]);
      const r = await c.query("UPDATE execution_leases SET deadline=clock_timestamp()+$3*interval '1 millisecond' WHERE tenant_id=$1 AND id=$2 RETURNING deadline", [tenant, leaseId, ttlMs]);
      return new Date(String(r.rows[0]?.deadline)).toISOString();
    });
  }

  async ingestEvents(tenant: string, worker: string, leaseId: string, generation: number, batchId: string, events: WorkerEvent[]): Promise<number> {
    requireRule(events.length <= 100, 'event_batch_too_large');
    let notifySignal: { tenant: string; project_id: string; attempt_id: string } | null = null;
    const highwater = await this.db.transaction(async c => {
      const owned = await this.ownedLease(c, tenant, worker, leaseId, generation);
      const { attempt, binding, manifest } = owned;
      await this.checkExecutionFence(c, tenant, owned, { authorityEpoch: manifest.authority_epoch, leaderEpoch: manifest.leader_epoch, attemptEpoch: manifest.attempt_epoch, bindingGeneration: manifest.binding_generation });
      let high = Number(attempt.event_highwater);
      let wroteNew = false;
      for (const event of events) {
        requireRule(Number.isSafeInteger(event.local_seq) && event.local_seq > 0, 'invalid_event_sequence');
        const hash = digest(event);
        if (event.local_seq <= high) {
          const old = (await c.query('SELECT payload_digest FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND local_seq=$3', [tenant, attempt.id, event.local_seq])).rows[0];
          requireRule(old?.payload_digest === hash, 'event_sequence_conflict');
          continue;
        }
        requireRule(event.local_seq === high + 1, 'event_sequence_gap');
        await c.query('INSERT INTO worker_events(tenant_id,attempt_id,local_seq,batch_id,payload_digest,kind,payload) VALUES($1,$2,$3,$4,$5,$6,$7)', [tenant, attempt.id, event.local_seq, batchId, hash, event.kind, event.payload]);
        if (
          [
            'agent_settled',
            'ArtifactCandidate',
            'ExecutionFailed',
            'tool.started',
            'tool.finished',
            'skill.managed',
            'deliverable.submitted',
            'delivery.published',
            'failure.reported',
            'failure_recovery.decided',
            'leader.replied',
            'leader.plan_kept',
            'worker_directive.issued',
            'team_broadcast.published',
            'worker.steered',
            'team_playbook.managed',
            'fork.consolidated',
            'team_dream.completed',
          ].includes(event.kind)
        ) {
          await appendEvent(c, { tenant, actor: worker, correlation: batchId }, String(binding.project_id), event.kind, { attempt_id: attempt.id, ...event.payload });
        }
        high = event.local_seq;
        wroteNew = true;
      }
      await c.query('UPDATE attempts SET event_highwater=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [tenant, attempt.id, high]);
      if (wroteNew) {
        notifySignal = { tenant, project_id: String(binding.project_id), attempt_id: String(attempt.id) };
        await c.query("SELECT pg_notify('harness_attempt_stream', $1)", [JSON.stringify(notifySignal)]);
      }
      return high;
    });
    if (notifySignal) defaultAttemptStreamHub.publishLocal(notifySignal);
    return highwater;
  }

  async settle(tenant: string, worker: string, leaseId: string, generation: number, input: { snapshot: SnapshotRef; expected_snapshot_generation: number; aborted: boolean; evidence: string[]; mailbox_highwater: string }): Promise<void> {
    const published = (await this.db.query("SELECT a.snapshot_ref,a.recovery_cursor,a.phase FROM execution_leases l JOIN attempts a ON a.tenant_id=l.tenant_id AND a.id=l.attempt_id WHERE l.tenant_id=$1 AND l.id=$2 AND l.worker_id=$3 AND l.claim_generation=$4 AND l.state='settled'", [tenant, leaseId, worker, generation])).rows[0];
    if (published) {
      requireRule(digest(published.snapshot_ref) === digest(input.snapshot) && digest((published.recovery_cursor as { evidence: string[] }).evidence) === digest([...input.evidence, `snapshot:${input.snapshot.key}`]), 'settle_replay_conflict');
      return;
    }
    const bytes = await this.objects.get(input.snapshot);
    const snapshot = parseSnapshot(bytes);
    requireRule(!hasUnpairedToolCalls(snapshot), 'snapshot_unpaired_tool_calls');
    let notifySignal: { tenant: string; project_id: string; attempt_id: string } | null = null;
    await this.db.transaction(async c => {
      const owned = await this.ownedLease(c, tenant, worker, leaseId, generation);
      const { attempt, binding, manifest } = owned;
      await this.checkExecutionFence(c, tenant, owned, { authorityEpoch: manifest.authority_epoch, leaderEpoch: manifest.leader_epoch, attemptEpoch: manifest.attempt_epoch, bindingGeneration: manifest.binding_generation });
      requireRule(snapshot.attempt_id === attempt.id && snapshot.manifest_digest === digest(manifest) && snapshot.mailbox_highwater === input.mailbox_highwater && input.mailbox_highwater === (manifest.mailbox_inputs.at(-1)?.seq ?? '0'), 'snapshot_context_mismatch');

      for (const reference of input.evidence) {
        if (reference.startsWith('plan:')) {
          const planDigest = reference.slice(5);
          const proposed = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='plan.proposed' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(proposed.some(row => String((row.payload as { digest?: string }).digest ?? '') === planDigest), 'plan_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('deliverable:')) {
          const delivDigest = reference.slice('deliverable:'.length);
          const submitted = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='deliverable.submitted' ORDER BY local_seq DESC LIMIT 10", [tenant, attempt.id])).rows;
          requireRule(submitted.some(row => String((row.payload as { digest?: string }).digest ?? '') === delivDigest), 'deliverable_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('reflection:')) {
          const refDigest = reference.slice('reflection:'.length);
          const completed = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='reflection.completed' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(completed.some(row => String((row.payload as { digest?: string }).digest ?? '') === refDigest), 'reflection_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('delivery:')) {
          const pubDigest = reference.slice('delivery:'.length);
          const publishedRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='delivery.published' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(publishedRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === pubDigest), 'delivery_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('failure_report:')) {
          const failDigest = reference.slice('failure_report:'.length);
          const failRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='failure.reported' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(failRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === failDigest), 'failure_report_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('failure_decision:')) {
          const decDigest = reference.slice('failure_decision:'.length);
          const decRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='failure_recovery.decided' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(decRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === decDigest), 'failure_decision_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('leader_reply:')) {
          const replyDigest = reference.slice('leader_reply:'.length);
          const replyRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='leader.replied' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(replyRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === replyDigest), 'leader_reply_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('plan_kept:')) {
          const keptDigest = reference.slice('plan_kept:'.length);
          const keptRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='leader.plan_kept' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(keptRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === keptDigest), 'plan_kept_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('worker_directive:')) {
          const dirDigest = reference.slice('worker_directive:'.length);
          const dirRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='worker_directive.issued' ORDER BY local_seq DESC LIMIT 10", [tenant, attempt.id])).rows;
          requireRule(dirRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === dirDigest), 'worker_directive_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('team_broadcast:')) {
          const bcDigest = reference.slice('team_broadcast:'.length);
          const bcRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='team_broadcast.published' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(bcRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === bcDigest), 'team_broadcast_evidence_not_recorded');
          continue;
        }
        if (reference.startsWith('team_dream:')) {
          const dreamDig = reference.slice('team_dream:'.length);
          const dreamRows = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='team_dream.completed' ORDER BY local_seq DESC LIMIT 5", [tenant, attempt.id])).rows;
          requireRule(dreamRows.some(row => String((row.payload as { digest?: string }).digest ?? '') === dreamDig), 'team_dream_evidence_not_recorded');
          continue;
        }
        requireRule(reference.startsWith('effect:'), 'evidence_reference_invalid');
        const confirmed = (await c.query("SELECT id FROM logical_effects WHERE tenant_id=$1 AND id=$2 AND execution_intent_id=$3 AND state='confirmed'", [tenant, reference.slice(7), binding.id])).rows[0];
        requireRule(confirmed, 'evidence_not_confirmed');
      }

      requireRule(input.expected_snapshot_generation === Number(attempt.snapshot_generation) && input.snapshot.generation === input.expected_snapshot_generation + 1, 'snapshot_revision_conflict');
      const settled = (await c.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='agent_settled' ORDER BY local_seq DESC LIMIT 1", [tenant, attempt.id])).rows[0];
      requireRule(settled && Boolean(settled.payload.aborted) === input.aborted, 'agent_not_settled');
      const a = { tenant, actor: worker, correlation: String(attempt.correlation_id) };
      const finalPhase = input.aborted ? 'cancelled' : settled.payload.stop_reason === 'error' ? 'failed' : 'succeeded';
      await c.query('UPDATE attempts SET phase=$3,writable=false,snapshot_ref=$4,snapshot_generation=$5,recovery_cursor=$6,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [tenant, attempt.id, finalPhase, input.snapshot, input.snapshot.generation, { mailbox_highwater: input.mailbox_highwater, evidence: [...input.evidence, `snapshot:${input.snapshot.key}`] }]);
      await c.query("UPDATE execution_leases SET state='settled' WHERE tenant_id=$1 AND id=$2", [tenant, leaseId]);

      let shouldAutoReleaseBinding =
        binding.role === 'leader' ||
        String(binding.workitem_id) === LEADER_DELIVER_WORKITEM_ID ||
        String(binding.workitem_id).startsWith(WORKER_REFLECT_PREFIX) ||
        String(binding.workitem_id).startsWith(WORKER_FAIL_REFLECT_PREFIX);
      if (!shouldAutoReleaseBinding && binding.role === 'member') {
        const projData = (await c.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, binding.project_id])).rows[0]?.data as ProjectProjection | undefined;
        const wi = (projData?.workitems ?? []).find(w => w.id === String(binding.workitem_id));
        if (wi?.accepted === true && wi.state === 'done') {
          const otherWritable = (await c.query('SELECT 1 FROM attempts WHERE tenant_id=$1 AND binding_id=$2 AND writable LIMIT 1', [tenant, binding.id])).rowCount;
          if (!otherWritable) shouldAutoReleaseBinding = true;
        }
      }
      const releasedLeaderBinding = shouldAutoReleaseBinding
        ? (await c.query("UPDATE bindings SET state='released',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released'", [tenant, binding.id, binding.generation])).rowCount === 1
        : false;
      if (binding.role === 'leader') {
        await c.query("UPDATE leader_sessions SET holder=NULL,slot=NULL,lease_deadline=NULL,revision=revision+1 WHERE tenant_id=$1 AND project_id=$2 AND epoch=$3 AND slot='direct_execution'", [tenant, binding.project_id, manifest.leader_epoch]);
      }
      const settledData = { attempt_id: attempt.id, aborted: input.aborted, evidence: input.evidence, released_binding: releasedLeaderBinding, attempt_phase: finalPhase, lease_state: 'settled' };
      await this.mailbox(c, a, String(binding.project_id), 'ExecutionSettled', settledData, 'attempt', String(attempt.id));
      await appendEvent(c, a, String(binding.project_id), 'ExecutionSettled', settledData);
      await this.attemptPhase(c, a, String(binding.project_id), attempt, finalPhase, input.aborted ? 'execution_aborted' : settled.payload.stop_reason === 'error' ? 'execution_failed' : 'execution_succeeded');
      notifySignal = { tenant, project_id: String(binding.project_id), attempt_id: String(attempt.id) };
      await c.query("SELECT pg_notify('harness_attempt_stream', $1)", [JSON.stringify(notifySignal)]);
    });
    if (notifySignal) defaultAttemptStreamHub.publishLocal(notifySignal);
  }

  async attemptPhase(c: PoolClient, a: Audit, projectId: string, attempt: DbRow, phase: string, reasonCode: string): Promise<void> {
    const workitemId = (attempt.recovery_cursor as { workitem_id?: string } | null)?.workitem_id ?? null;
    await appendEvent(c, a, projectId, 'run.phase_changed', { attempt_id: String(attempt.id), epoch: Number(attempt.epoch), workitem_id: workitemId, phase, reason_code: reasonCode });
  }

  async checkExecutionFence(c: PoolClient, tenant: string, owned: Awaited<ReturnType<ExecutionHarness['ownedLease']>>, input: Fence): Promise<void> {
    const { binding, attempt, manifest } = owned;
    const p = await this.project(c, tenant, String(binding.project_id));
    const work = p.data.workitems.find(w => w.id === binding.workitem_id);
    const lane = (await c.query('SELECT * FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [tenant, binding.project_id])).rows[0];
    if (binding.role === 'leader') requireRule(input.leaderEpoch === manifest.leader_epoch && manifest.leader_epoch === Number(attempt.assigned_by_leader_epoch), 'leader_fenced');
    const planDigestValid =
      p.data.workspace_mode === 'sandbox_v1'
        ? Boolean(work && !['cancelled', 'superseded'].includes(work.state))
        : p.data.plan_digest === manifest.plan_digest;
    validateFence(
      input,
      { authorityEpoch: String(attempt.authority_epoch), bindingGeneration: Number(binding.generation), attemptEpoch: Number(attempt.epoch), leaderEpoch: Number(lane?.epoch ?? 0) },
      binding.role as 'member' | 'leader',
      {
        lease: binding.role !== 'leader' || (!!lane?.holder && new Date(String(lane.lease_deadline)).getTime() > Date.now()),
        binding: attempt.writable === true,
        plan: !p.stale_reason && Date.now() - new Date(String(p.observed_at)).getTime() < this.policyFreshnessMs && planDigestValid && work?.revision === binding.work_revision && p.data.lifecycle === 'active',
        dependencies: !!work?.dependencies.every(dep => {
          const dw = p.data.workitems.find(w => w.id === dep);
          return Boolean(dw?.accepted || dw?.meta?.reopen_mode === 'broadcast_self_check');
        }),
        policy: true,
      },
    );
  }
}
