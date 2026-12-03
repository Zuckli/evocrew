import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { DomainError, requireRule } from '@harness/domain';
import {
  id,
  PersonaStore,
  type Audit,
  type Database,
  type PlaybookManageOperation,
  type SkillManageInput,
  type TeamAssetOperation,
} from '@harness/db';
import type { ExecutionHarness } from '../execution.js';

const string = z.string().min(1).max(300);
const int = z.number().int().nonnegative();

const skillManageSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    name: z.string().min(1).max(160),
    slug: z.string().min(1).max(64).optional(),
    description: z.string().min(1).max(80).optional(),
    category: z.string().min(1).max(80).optional(),
    tags: z.array(z.string().min(1).max(60)).max(20).optional(),
    content: z.string().min(1).max(64000),
  }),
  z.object({
    action: z.literal('patch'),
    name: z.string().min(1).max(160),
    old_string: z.string().min(1).max(32000).optional(),
    new_string: z.string().max(32000).optional(),
    content: z.string().min(1).max(64000).optional(),
  }),
  z.object({
    action: z.literal('write_file'),
    name: z.string().min(1).max(160),
    file_path: z.string().min(1).max(160),
    file_content: z.string().max(64000),
  }),
  z.object({
    action: z.literal('remove_file'),
    name: z.string().min(1).max(160),
    file_path: z.string().min(1).max(160),
  }),
  z.object({
    action: z.literal('delete'),
    name: z.string().min(1).max(160),
  }),
  z.object({
    action: z.enum(['pin', 'unpin', 'lock', 'unlock', 'archive', 'restore']),
    name: z.string().min(1).max(160),
  }),
]);

const memoryOpSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), content: z.string().min(1).max(2200) }),
  z.object({ action: z.literal('patch'), old_text: z.string().min(1).max(2200), content: z.string().min(1).max(2200) }),
  z.object({ action: z.literal('remove'), old_text: z.string().min(1).max(2200) }),
]);

const playbookOpSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), content: z.string().min(1).max(2000) }),
  z.object({ action: z.literal('patch'), old_text: z.string().min(1).max(2000), content: z.string().min(1).max(2000) }),
  z.object({ action: z.literal('remove'), old_text: z.string().min(1).max(2000) }),
  z.object({ action: z.literal('rewrite'), content: z.string().max(2000) }),
]);

const teamAssetOpSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('write_file'), file_path: z.string().min(1).max(160), file_content: z.string().max(64000) }),
  z.object({ action: z.literal('remove_file'), file_path: z.string().min(1).max(160) }),
]);

function replyError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ZodError) {
    return reply.code(400).send({ error: 'invalid_request', issues: error.issues.map(i => ({ path: i.path, message: i.message })) });
  }
  if (error instanceof DomainError) {
    const code = /not_found/.test(error.code) ? 404 : /fenced|forbidden|locked/.test(error.code) ? 403 : 409;
    return reply.code(code).send({ error: error.code, message: error.message });
  }
  throw error;
}

/**
 * Worker lease-scoped persona & Hermes skill endpoints.
 * Every call verifies `service.ownedLease(...)` so fenced or expired workers cannot mutate member personas.
 */
export function registerLeasePersonaRoutes(
  app: FastifyInstance,
  service: ExecutionHarness,
  resolveWorker: (request: FastifyRequest) => { tenant: string; id: string },
): void {
  const personas = new PersonaStore(service.db);
  const leaseParams = z.object({ id: string }).strict();

  app.post('/internal/leases/:id/persona/skills', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z.object({ claim_generation: int }).strict().parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const skills = await personas.listSkills(worker.tenant, String(owned.binding.member_id));
      return { skills };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/persona/skills/view', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z.object({ claim_generation: int, name: z.string().min(1).max(160), file_path: z.string().min(1).max(160).optional() }).strict().parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      return await personas.viewSkill(worker.tenant, String(owned.binding.member_id), body.name, {
        ...(body.file_path !== undefined ? { filePath: body.file_path } : {}),
        recordUse: true,
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/persona/skills/manage', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z.object({ claim_generation: int, op: skillManageSchema }).strict().parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const rawWorkitemId = String(owned.binding.workitem_id);
      const cleanWorkitemId = rawWorkitemId.startsWith('__reflect__:') ? rawWorkitemId.split(':')[1] ?? rawWorkitemId : rawWorkitemId;
      const auditCtx: Audit = { tenant: worker.tenant, actor: String(owned.binding.member_id), correlation: String(owned.attempt.id) };
      return await personas.manageSkill(auditCtx, String(owned.binding.member_id), body.op as SkillManageInput, {
        projectId: String(owned.binding.project_id),
        workitemId: cleanWorkitemId,
        attemptId: String(owned.attempt.id),
        byAdmin: false,
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/persona/memory/manage', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z.object({ claim_generation: int, operations: z.array(memoryOpSchema).min(1).max(10) }).strict().parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const auditCtx: Audit = { tenant: worker.tenant, actor: String(owned.binding.member_id), correlation: String(owned.attempt.id) };
      return await personas.manageMemory(auditCtx, String(owned.binding.member_id), body.operations);
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/persona/profile', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z
        .object({
          claim_generation: int,
          bio: z.string().max(1000).optional(),
          specialty_tags: z.array(z.string().min(1).max(60)).max(24).optional(),
        })
        .strict()
        .parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const auditCtx: Audit = { tenant: worker.tenant, actor: String(owned.binding.member_id), correlation: String(owned.attempt.id) };
      const updated = await personas.updateProfile(auditCtx, String(owned.binding.member_id), {
        ...(body.bio !== undefined ? { bio: body.bio } : {}),
        ...(body.specialty_tags !== undefined ? { specialty_tags: body.specialty_tags } : {}),
      });
      return {
        display_name: updated.display_name,
        bio: updated.bio,
        specialty_tags: updated.specialty_tags,
        is_blank_slate: updated.is_blank_slate,
      };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/team-personas', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z.object({ claim_generation: int }).strict().parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const proj = (
        await service.db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [worker.tenant, owned.binding.project_id])
      ).rows[0];
      if (!proj) throw new DomainError('project_not_found');
      const items = await personas.listTeamPersonas(worker.tenant, String(proj.team_id));
      return { items };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  // ── Team Dream Leader-scoped endpoints ───────────────────────────────────
  const resolveDreamTeam = async (tenant: string, owned: Awaited<ReturnType<ExecutionHarness['ownedLease']>>): Promise<string> => {
    requireRule(owned.binding.role === 'leader', 'dream_leader_role_required');
    const proj = (
      await service.db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, owned.binding.project_id])
    ).rows[0];
    requireRule(Boolean(proj?.team_id), 'project_not_found');
    return String(proj!.team_id);
  };

  app.post('/internal/leases/:id/dream/skill-view', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z
        .object({
          claim_generation: int,
          member_id: string,
          slug: z.string().min(1).max(160),
          file_path: z.string().min(1).max(160).optional(),
        })
        .strict()
        .parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const teamId = await resolveDreamTeam(worker.tenant, owned);
      const member = (await service.db.query('SELECT team_id FROM members WHERE tenant_id=$1 AND id=$2', [worker.tenant, body.member_id])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      requireRule(String(member.team_id) === teamId, 'dream_cross_team_forbidden');
      return await personas.viewSkill(worker.tenant, body.member_id, body.slug, {
        ...(body.file_path !== undefined ? { filePath: body.file_path } : {}),
        recordUse: false,
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/dream/playbook', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z
        .object({
          claim_generation: int,
          playbook_ops: z.array(playbookOpSchema).max(12).optional(),
          asset_ops: z.array(teamAssetOpSchema).max(12).optional(),
        })
        .strict()
        .parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const teamId = await resolveDreamTeam(worker.tenant, owned);
      const auditCtx: Audit = { tenant: worker.tenant, actor: String(owned.binding.member_id), correlation: String(owned.attempt.id) };
      return await personas.manageTeamPlaybook(auditCtx, teamId, {
        ...(body.playbook_ops ? { playbookOps: body.playbook_ops as PlaybookManageOperation[] } : {}),
        ...(body.asset_ops ? { assetOps: body.asset_ops as TeamAssetOperation[] } : {}),
        projectId: String(owned.binding.project_id),
        attemptId: String(owned.attempt.id),
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/dream/harmonize-skill', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z
        .object({
          claim_generation: int,
          member_id: string,
          slug: z.string().min(1).max(160),
          old_string: z.string().min(1).max(32000).optional(),
          new_string: z.string().max(32000).optional(),
          content: z.string().min(1).max(64000).optional(),
          file_path: z.string().min(1).max(160).optional(),
          file_content: z.string().max(64000).optional(),
          reason: z.string().min(1).max(1000),
        })
        .strict()
        .parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const teamId = await resolveDreamTeam(worker.tenant, owned);
      const auditCtx: Audit = { tenant: worker.tenant, actor: String(owned.binding.member_id), correlation: String(owned.attempt.id) };
      return await personas.harmonizeMemberSkill(auditCtx, {
        teamId,
        memberId: body.member_id,
        slug: body.slug,
        ...(body.old_string !== undefined ? { old_string: body.old_string } : {}),
        ...(body.new_string !== undefined ? { new_string: body.new_string } : {}),
        ...(body.content !== undefined ? { content: body.content } : {}),
        ...(body.file_path !== undefined ? { file_path: body.file_path } : {}),
        ...(body.file_content !== undefined ? { file_content: body.file_content } : {}),
        reason: body.reason,
        projectId: String(owned.binding.project_id),
        attemptId: String(owned.attempt.id),
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/leases/:id/dream/consolidate-fork', async (request, reply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = z
        .object({
          claim_generation: int,
          fork_member_id: string,
          decision: z.enum(['merge_and_retire', 'promote']),
          target_member_id: string.optional(),
          skills_to_merge: z.array(z.string().min(1).max(160)).max(30).optional(),
          merged_skills: z
            .array(
              z.object({
                slug: z.string().min(1).max(160),
                content: z.string().min(1).max(64000),
                supporting_files: z.record(z.string(), z.string().max(64000)).optional(),
              }),
            )
            .max(20)
            .optional(),
          promoted_display_name: z.string().min(1).max(160).optional(),
          promoted_bio: z.string().max(1000).optional(),
          reason: z.string().min(1).max(1000),
        })
        .strict()
        .parse(request.body);
      const owned = await service.db.transaction(c => service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation));
      const teamId = await resolveDreamTeam(worker.tenant, owned);
      const auditCtx: Audit = { tenant: worker.tenant, actor: String(owned.binding.member_id), correlation: String(owned.attempt.id) };
      return await personas.consolidateForkMember(auditCtx, {
        teamId,
        forkMemberId: body.fork_member_id,
        decision: body.decision,
        ...(body.target_member_id !== undefined ? { targetMemberId: body.target_member_id } : {}),
        ...(body.skills_to_merge !== undefined ? { skillsToMerge: body.skills_to_merge } : {}),
        ...(body.merged_skills !== undefined
          ? {
              mergedSkills: body.merged_skills.map(ms => ({
                slug: ms.slug,
                content: ms.content,
                ...(ms.supporting_files !== undefined ? { supporting_files: ms.supporting_files } : {}),
              })),
            }
          : {}),
        ...(body.promoted_display_name !== undefined ? { promotedDisplayName: body.promoted_display_name } : {}),
        ...(body.promoted_bio !== undefined ? { promotedBio: body.promoted_bio } : {}),
        reason: body.reason,
        projectId: String(owned.binding.project_id),
        attemptId: String(owned.attempt.id),
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });
}

/**
 * UI / API query & admin management surfaces for Team Persona Library and Hermes Skills.
 */
export function registerPersonaSurfaces(
  app: FastifyInstance,
  db: Database,
  resolveCaller: (request: FastifyRequest) => Audit,
): void {
  const personas = new PersonaStore(db);
  const teamParams = z.object({ teamId: string }).strict();
  const memberParams = z.object({ memberId: string }).strict();
  const skillParams = z.object({ memberId: string, slug: string }).strict();

  app.get('/internal/teams/:teamId/personas', async (request, reply) => {
    try {
      const principal = resolveCaller(request);
      const { teamId } = teamParams.parse(request.params);
      const team = (await db.query('SELECT * FROM teams WHERE tenant_id=$1 AND id=$2', [principal.tenant, teamId])).rows[0];
      if (!team) throw new DomainError('team_not_found');
      const [items, playbook, recentDreams] = await Promise.all([
        personas.listTeamPersonas(principal.tenant, teamId),
        personas.getTeamPlaybook(principal.tenant, teamId),
        personas.listTeamDreamLedger(principal.tenant, teamId, 10),
      ]);
      return { team_id: teamId, team_name: String(team.name), items, team_playbook: playbook, recent_dreams: recentDreams };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/members/:memberId/persona', async (request, reply) => {
    try {
      const principal = resolveCaller(request);
      const { memberId } = memberParams.parse(request.params);
      return await personas.getPersona(principal.tenant, memberId);
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/members/:memberId/persona', async (request, reply) => {
    try {
      const principal = resolveCaller(request);
      const { memberId } = memberParams.parse(request.params);
      const body = z
        .object({
          actor: z.object({ tenant: string, id: string }).passthrough().optional(),
          display_name: z.string().min(1).max(160).optional(),
          bio: z.string().max(1000).optional(),
          specialty_tags: z.array(z.string().min(1).max(60)).max(24).optional(),
          bounded_memory_ops: z.array(memoryOpSchema).min(1).max(10).optional(),
          runner_config: z
            .object({
              thinking_level: z.enum(['off', 'minimal', 'low', 'medium', 'high']).optional(),
              extensions: z.array(z.string()).optional(),
              enable_self_evolution: z.boolean().optional(),
            })
            .optional(),
        })
        .passthrough()
        .parse(request.body ?? {});
      const auditCtx: Audit = { tenant: principal.tenant, actor: body.actor?.id ?? principal.actor, correlation: id() };
      if (body.bounded_memory_ops) {
        await personas.manageMemory(auditCtx, memberId, body.bounded_memory_ops);
      }
      return await personas.updateProfile(auditCtx, memberId, {
        ...(body.display_name !== undefined ? { display_name: body.display_name } : {}),
        ...(body.bio !== undefined ? { bio: body.bio } : {}),
        ...(body.specialty_tags !== undefined ? { specialty_tags: body.specialty_tags } : {}),
        ...(body.runner_config !== undefined ? { runner_config: body.runner_config } : {}),
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/members/:memberId/skills', async (request, reply) => {
    try {
      const principal = resolveCaller(request);
      const { memberId } = memberParams.parse(request.params);
      const includeArchived = String((request.query as { include_archived?: string })?.include_archived ?? '') === 'true';
      return { member_id: memberId, items: await personas.listSkills(principal.tenant, memberId, { includeArchived }) };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/members/:memberId/skills/:slug', async (request, reply) => {
    try {
      const principal = resolveCaller(request);
      const { memberId, slug } = skillParams.parse(request.params);
      const filePath = (request.query as { file_path?: string })?.file_path;
      return await personas.viewSkill(principal.tenant, memberId, slug, {
        ...(filePath ? { filePath } : {}),
        recordUse: false,
      });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post('/internal/members/:memberId/skills/manage', async (request, reply) => {
    try {
      const principal = resolveCaller(request);
      const { memberId } = memberParams.parse(request.params);
      const body = z
        .object({
          actor: z.object({ tenant: string, id: string }).passthrough().optional(),
          op: skillManageSchema,
        })
        .passthrough()
        .parse(request.body);
      const auditCtx: Audit = { tenant: principal.tenant, actor: body.actor?.id ?? principal.actor, correlation: id() };
      return await personas.manageSkill(auditCtx, memberId, body.op as SkillManageInput, { byAdmin: true });
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/members/:memberId/skill-ledger', async (request, reply) => {
    try {
      const principal = resolveCaller(request);
      const { memberId } = memberParams.parse(request.params);
      const limit = Number((request.query as { limit?: string })?.limit ?? 50) || 50;
      return { member_id: memberId, items: await personas.listSkillLedger(principal.tenant, memberId, limit) };
    } catch (error) {
      return replyError(reply, error);
    }
  });
}
