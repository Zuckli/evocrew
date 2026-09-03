import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '@harness/contracts';
import { DomainError, requireRule } from '@harness/domain';
import type { HarnessClient } from './client.js';

/**
 * WBS-6.4 public surfaces: members, experience and assets.
 *
 * These are thin proxies. Every authorization decision that could leak existence happens in the
 * harness (it knows teams, lifecycle and the memory ledger), and the public layer only forwards the
 * caller's project scope as `projects=`. Consequently a foreign tenant, an out-of-scope project and a
 * missing id all surface as the same 404 from the harness — never a 403 that confirms a record exists.
 */
export interface SurfaceContext {
  actor(request: FastifyRequest): Actor;
  harness(request: FastifyRequest): HarnessClient;
  requestKey(request: FastifyRequest): string;
}

const string = z.string().min(1).max(300);
const limit = z.coerce.number().int().min(1).max(100).default(50);
const cursor = z.string().min(1).max(500).optional();
const projects = z.string().max(8000).optional();
const sources = z.string().max(4000).optional();

/** Sentinel for a caller with no projects: an empty list must never degrade into "unrestricted". */
const NO_PROJECT = '__no_project__';
/** The caller's project allow-list in the shape the harness expects (`*` = the whole tenant). */
const scope = (a: Actor): string => a.projects.includes('*') ? '*' : a.projects.length > 0 ? a.projects.join(',') : NO_PROJECT;

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : '';
}

export function registerQuerySurfaces(app: FastifyInstance, context: SurfaceContext): void {
  const teamParams = z.object({ teamId: string }).strict();
  const memberParams = z.object({ memberId: string }).strict();
  const memoryParams = z.object({ memoryId: string }).strict();
  const projectParams = z.object({ id: string }).strict();
  const assetParams = z.object({ id: string, assetId: string }).strict();
  const tokenParams = z.object({ token: z.string().min(1).max(200) }).strict();

  // Static path must be registered before `/v1/teams/:teamId/*` so "directory" is not captured as a team id.
  app.get('/v1/teams/directory', async request =>
    context.harness(request).request('GET', '/internal/teams/directory'),
  );

  app.get('/v1/teams/:teamId', async request => {
    const { teamId } = teamParams.parse(request.params);
    return context.harness(request).request('GET', `/internal/teams/${encodeURIComponent(teamId)}`);
  });

  app.post('/v1/teams/:teamId/archive', async request => {
    const { teamId } = teamParams.parse(request.params);
    const body = z.object({ reason: z.string().max(2000).nullish() }).strict().parse(request.body ?? {});
    const key = request.headers['idempotency-key'];
    return context.harness(request).request('POST', `/internal/teams/${encodeURIComponent(teamId)}/archive`, {
      actor: { tenant: context.actor(request).tenant, id: context.actor(request).id },
      reason: body.reason ?? null,
      ...(typeof key === 'string' && key.length > 0 ? { idempotency_key: z.string().min(1).max(200).parse(key) } : {}),
    });
  });

  app.get('/v1/teams/:teamId/members', async request => {
    const { teamId } = teamParams.parse(request.params);
    const q = z.object({ limit, cursor, projects }).strict().parse(request.query);
    return context.harness(request).request('GET', `/internal/teams/${encodeURIComponent(teamId)}/members${query({
      limit: q.limit, cursor: q.cursor, projects: q.projects ?? scope(context.actor(request)),
    })}`);
  });

  app.post('/v1/teams/:teamId/members', async (request, reply) => {
    const { teamId } = teamParams.parse(request.params);
    const body = z.object({ member_id: string.optional(), parent_member_id: string.nullish() }).strict().parse(request.body ?? {});
    const row = await context.harness(request).request<Record<string, unknown>>('POST', `/internal/teams/${encodeURIComponent(teamId)}/members`, {
      actor: { tenant: context.actor(request).tenant, id: context.actor(request).id }, idempotency_key: context.requestKey(request),
      ...(body.member_id !== undefined ? { member_id: body.member_id } : {}),
      ...(body.parent_member_id !== undefined ? { parent_member_id: body.parent_member_id } : {}),
      projects: scope(context.actor(request)),
    });
    return reply.code(row.idempotent_replay === true ? 200 : 201).send(row);
  });

  app.post('/v1/members/:memberId/lifecycle', async request => {
    const { memberId } = memberParams.parse(request.params);
    const body = z.object({ action: z.enum(['suspend', 'retire']), reason: z.string().min(1).max(2000).optional() }).strict().parse(request.body);
    // The body may omit the key; a caller that wants replay safety supplies it and the harness honours it.
    const key = request.headers['idempotency-key'];
    return context.harness(request).request('POST', `/internal/members/${encodeURIComponent(memberId)}/lifecycle`, {
      actor: { tenant: context.actor(request).tenant, id: context.actor(request).id }, action: body.action, reason: body.reason ?? null,
      ...(typeof key === 'string' && key.length > 0 ? { idempotency_key: z.string().min(1).max(200).parse(key) } : {}),
      projects: scope(context.actor(request)),
    });
  });

  app.get('/v1/members/:memberId/memory', async request => {
    const { memberId } = memberParams.parse(request.params);
    const q = z.object({
      scope: z.enum(['member', 'team']).optional(), state: z.string().max(500).optional(), sources,
      as_member_id: string.optional(), limit, cursor, projects,
    }).strict().parse(request.query);
    return context.harness(request).request('GET', `/internal/members/${encodeURIComponent(memberId)}/memory${query({
      scope: q.scope, state: q.state, sources: q.sources, as_member_id: q.as_member_id, limit: q.limit, cursor: q.cursor,
      projects: q.projects ?? scope(context.actor(request)),
    })}`);
  });

  app.get('/v1/memory/:memoryId', async request => {
    const { memoryId } = memoryParams.parse(request.params);
    const q = z.object({ sources, as_member_id: string.optional(), projects }).strict().parse(request.query);
    return context.harness(request).request('GET', `/internal/memory/${encodeURIComponent(memoryId)}${query({
      sources: q.sources, as_member_id: q.as_member_id, projects: q.projects ?? scope(context.actor(request)),
    })}`);
  });

  app.get('/v1/projects/:id/assets', async request => {
    const { id } = projectParams.parse(request.params);
    const q = z.object({ limit, cursor, projects }).strict().parse(request.query);
    return context.harness(request).request('GET', `/internal/projects/${encodeURIComponent(id)}/assets${query({
      limit: q.limit, cursor: q.cursor, projects: q.projects ?? scope(context.actor(request)),
    })}`);
  });

  app.get('/v1/projects/:id/assets/:assetId', async request => {
    const { id, assetId } = assetParams.parse(request.params);
    const q = z.object({ projects }).strict().parse(request.query);
    return context.harness(request).request('GET', `/internal/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}${query({
      projects: q.projects ?? scope(context.actor(request)),
    })}`);
  });

  app.get('/v1/projects/:id/assets/:assetId/download', async request => {
    const { id, assetId } = assetParams.parse(request.params);
    const q = z.object({ version: z.coerce.number().int().min(1).optional(), projects }).strict().parse(request.query);
    const ticket = await context.harness(request).request<Record<string, unknown>>('GET',
      `/internal/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/download${query({
        version: q.version, projects: q.projects ?? scope(context.actor(request)),
      })}`);
    // The internal `path` is single-use and never advertised; the public URL wraps the same ticket.
    const { path, ...rest } = ticket;
    requireRule(typeof path === 'string', 'download_unavailable');
    return { ...rest, download_url: path.replace(/^\/internal\/downloads\//, '/v1/downloads/'), one_time: true };
  });

  app.get('/v1/downloads/:token', async (request, reply) => {
    const { token } = tokenParams.parse(request.params);
    const client = context.harness(request);
    if (!client.raw) throw new DomainError('download_unavailable');
    const result = await client.raw('GET', `/internal/downloads/${encodeURIComponent(token)}`);
    if (result.status !== 200) {
      const error = (() => { try { return (JSON.parse(result.body.toString('utf8')) as { error?: string }).error ?? 'download_unavailable'; } catch { return 'download_unavailable'; } })();
      return reply.code(result.status).send({ error });
    }
    return reply.code(200)
      .header('content-type', 'application/octet-stream')
      .header('content-length', String(result.body.byteLength))
      .header('x-asset-sha256', result.headers['x-asset-sha256'] ?? '')
      .header('x-asset-version', result.headers['x-asset-version'] ?? '')
      .send(result.body);
  });

  // WBS-7.1/7.2 Persona, Hermes Skills, Asset Upload & Live Agent Session Stream surfaces
  app.get('/v1/members/:memberId/profile', async request => {
    const { memberId } = memberParams.parse(request.params);
    return context.harness(request).request('GET', `/internal/members/${encodeURIComponent(memberId)}/profile`);
  });

  app.get('/v1/projects/:id/workitems-board', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request('GET', `/internal/projects/${encodeURIComponent(projectId)}/workitems-board`);
  });

  app.get('/v1/projects/:id/workitems/:workitemId/activities', async request => {
    const { id: projectId, workitemId } = z.object({ id: string, workitemId: string }).strict().parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request(
      'GET',
      `/internal/projects/${encodeURIComponent(projectId)}/workitems/${encodeURIComponent(workitemId)}/activities`,
    );
  });

  app.get('/v1/projects/:id/deliverables', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request('GET', `/internal/projects/${encodeURIComponent(projectId)}/deliverables`);
  });

  app.get('/v1/projects/:id/assets/:assetId/preview', async request => {
    const { id, assetId } = assetParams.parse(request.params);
    const q = z.object({ version: z.coerce.number().int().min(1).optional() }).strict().parse(request.query);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(id), 'project_forbidden');
    return context.harness(request).request(
      'GET',
      `/internal/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/preview${query({ version: q.version })}`,
    );
  });

  app.get('/v1/teams/:teamId/personas', async request => {
    const { teamId } = teamParams.parse(request.params);
    return context.harness(request).request('GET', `/internal/teams/${encodeURIComponent(teamId)}/personas`);
  });

  app.get('/v1/members/:memberId/persona', async request => {
    const { memberId } = memberParams.parse(request.params);
    return context.harness(request).request('GET', `/internal/members/${encodeURIComponent(memberId)}/persona`);
  });

  app.post('/v1/members/:memberId/persona', async request => {
    const { memberId } = memberParams.parse(request.params);
    const a = context.actor(request);
    return context.harness(request).request('POST', `/internal/members/${encodeURIComponent(memberId)}/persona`, {
      ...(typeof request.body === 'object' && request.body ? (request.body as Record<string, unknown>) : {}),
      actor: { tenant: a.tenant, id: a.id },
    });
  });

  app.get('/v1/members/:memberId/skills', async request => {
    const { memberId } = memberParams.parse(request.params);
    const includeArchived = String((request.query as { include_archived?: string })?.include_archived ?? '') === 'true';
    return context.harness(request).request('GET', `/internal/members/${encodeURIComponent(memberId)}/skills${includeArchived ? '?include_archived=true' : ''}`);
  });

  app.get('/v1/members/:memberId/skills/:slug', async request => {
    const { memberId, slug } = z.object({ memberId: string, slug: string }).strict().parse(request.params);
    const filePath = (request.query as { file_path?: string })?.file_path;
    return context.harness(request).request(
      'GET',
      `/internal/members/${encodeURIComponent(memberId)}/skills/${encodeURIComponent(slug)}${filePath ? `?file_path=${encodeURIComponent(filePath)}` : ''}`,
    );
  });

  app.post('/v1/members/:memberId/skills/manage', async request => {
    const { memberId } = memberParams.parse(request.params);
    const a = context.actor(request);
    return context.harness(request).request('POST', `/internal/members/${encodeURIComponent(memberId)}/skills/manage`, {
      ...(typeof request.body === 'object' && request.body ? (request.body as Record<string, unknown>) : {}),
      actor: { tenant: a.tenant, id: a.id },
    });
  });

  app.get('/v1/members/:memberId/skill-ledger', async request => {
    const { memberId } = memberParams.parse(request.params);
    const qLimit = Number((request.query as { limit?: string })?.limit ?? 50) || 50;
    return context.harness(request).request('GET', `/internal/members/${encodeURIComponent(memberId)}/skill-ledger?limit=${qLimit}`);
  });

  app.get('/v1/projects/:id/agent-sessions', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    const workitemId = (request.query as { workitem_id?: string })?.workitem_id;
    return context.harness(request).request(
      'GET',
      `/internal/projects/${encodeURIComponent(projectId)}/agent-sessions${workitemId ? `?workitem_id=${encodeURIComponent(workitemId)}` : ''}`,
    );
  });

  app.get('/v1/projects/:id/agent-sessions/:attemptId/events', async request => {
    const { id: projectId, attemptId } = z.object({ id: string, attemptId: string }).strict().parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    const q = z.object({ after: z.string().optional() }).parse(request.query);
    return context.harness(request).request(
      'GET',
      `/internal/projects/${encodeURIComponent(projectId)}/agent-sessions/${encodeURIComponent(attemptId)}/events${query({ after: q.after })}`,
    );
  });

  const pipeSseFromHarness = async (request: FastifyRequest, reply: import('fastify').FastifyReply, internalPath: string) => {
    const client = context.harness(request);
    if (!client.stream) throw new DomainError('harness_unavailable');
    const lastEventId = typeof request.headers['last-event-id'] === 'string' ? request.headers['last-event-id'] : undefined;
    const upstream = await client.stream(internalPath, lastEventId ? { 'last-event-id': lastEventId } : {});
    if (upstream.status !== 200 || !upstream.body) {
      return reply.code(upstream.status || 503).send({ error: 'stream_unavailable' });
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const reader = upstream.body.getReader();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      void reader.cancel().catch(() => {});
      reply.raw.end();
    };
    request.raw.on('close', cleanup);
    void (async () => {
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done || closed) break;
          if (value && value.byteLength > 0) reply.raw.write(Buffer.from(value));
        }
      } catch {
        /* client or upstream disconnected */
      } finally {
        cleanup();
      }
    })();
    return reply;
  };

  app.get('/v1/projects/:id/agent-sessions/stream', async (request, reply) => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    const q = z.object({ once: z.enum(['0', '1']).optional(), after: z.string().optional() }).parse(request.query);
    return pipeSseFromHarness(request, reply, `/internal/projects/${encodeURIComponent(projectId)}/agent-sessions/stream${query({ once: q.once, after: q.after })}`);
  });

  app.get('/v1/projects/:id/agent-sessions/:attemptId/stream', async (request, reply) => {
    const { id: projectId, attemptId } = z.object({ id: string, attemptId: string }).strict().parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    const q = z.object({ once: z.enum(['0', '1']).optional(), after: z.string().optional() }).parse(request.query);
    return pipeSseFromHarness(request, reply, `/internal/projects/${encodeURIComponent(projectId)}/agent-sessions/${encodeURIComponent(attemptId)}/stream${query({ once: q.once, after: q.after })}`);
  });

  // Public Plane manual project intake, context materialization & Plan Confirmation Gate proxies
  app.post('/v1/pm/plane-projects/intake', async (request, reply) => {
    const a = context.actor(request);
    const body = (typeof request.body === 'object' && request.body ? (request.body as Record<string, unknown>) : {});
    const res = await context.harness(request).request<Record<string, unknown>>('POST', '/internal/pm/plane-projects/intake', {
      ...body,
      actor: a,
      idempotency_key: context.requestKey(request),
    });
    return reply.code(res.idempotent_replay === true ? 200 : 201).send(res);
  });

  app.post('/v1/projects/:id/context-ready', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    const body = (typeof request.body === 'object' && request.body ? (request.body as Record<string, unknown>) : {});
    return context.harness(request).request('POST', `/internal/projects/${encodeURIComponent(projectId)}/context-ready`, {
      ...body,
      actor: a,
      idempotency_key: context.requestKey(request),
    });
  });

  app.post('/v1/projects/:id/plan/confirm', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    return context.harness(request).request('POST', `/internal/projects/${encodeURIComponent(projectId)}/plan/confirm`, {
      actor: a,
      idempotency_key: context.requestKey(request),
    });
  });

  app.get('/v1/projects/:id/pm/issue-links', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request('GET', `/internal/projects/${encodeURIComponent(projectId)}/pm/issue-links`);
  });

  app.post('/v1/projects/:id/plan/replan', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    const body = z.object({ feedback: z.string().min(1).max(8000) }).strict().parse(request.body);
    return context.harness(request).request('POST', `/internal/projects/${encodeURIComponent(projectId)}/plan/replan`, {
      actor: a,
      idempotency_key: context.requestKey(request),
      feedback: body.feedback,
    });
  });

  app.get('/v1/projects/:id/leader/messages', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request('GET', `/internal/projects/${encodeURIComponent(projectId)}/leader/messages`);
  });

  app.post('/v1/projects/:id/leader/messages', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    const body = z.object({ text: z.string().min(1).max(8000) }).strict().parse(request.body);
    return context.harness(request).request('POST', `/internal/projects/${encodeURIComponent(projectId)}/leader/messages`, {
      actor: a,
      idempotency_key: context.requestKey(request),
      text: body.text,
    });
  });

  app.post('/v1/projects/:id/execution/pause', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    const body = z.object({ reason: z.string().max(2000).optional() }).strict().parse(request.body ?? {});
    return context.harness(request).request('POST', `/internal/projects/${encodeURIComponent(projectId)}/execution/pause`, {
      actor: a,
      idempotency_key: context.requestKey(request),
      ...(body.reason ? { reason: body.reason } : {}),
    });
  });

  app.post('/v1/projects/:id/execution/resume', async request => {
    const { id: projectId } = projectParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request('POST', `/internal/projects/${encodeURIComponent(projectId)}/execution/resume`, {
      actor: a,
      idempotency_key: context.requestKey(request),
    });
  });

  const workitemParams = z.object({ id: string, wid: string }).strict();

  app.post('/v1/projects/:id/workitems/:wid/pause', async request => {
    const { id: projectId, wid } = workitemParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request(
      'POST',
      `/internal/projects/${encodeURIComponent(projectId)}/workitems/${encodeURIComponent(wid)}/pause`,
      {
        actor: a,
        idempotency_key: context.requestKey(request),
      },
    );
  });

  app.post('/v1/projects/:id/workitems/:wid/resume', async request => {
    const { id: projectId, wid } = workitemParams.parse(request.params);
    const a = context.actor(request);
    requireRule(a.projects.includes('*') || a.projects.includes(projectId), 'project_forbidden');
    return context.harness(request).request(
      'POST',
      `/internal/projects/${encodeURIComponent(projectId)}/workitems/${encodeURIComponent(wid)}/resume`,
      {
        actor: a,
        idempotency_key: context.requestKey(request),
      },
    );
  });

  // Public asset upload proxies (/v1/assets/* -> /internal/assets/*)
  app.post('/v1/assets/intents', async (request, reply) => {
    const res = await context.harness(request).request('POST', '/internal/assets/intents', request.body);
    return reply.code(201).send(res);
  });
  app.post('/v1/assets/intents/:intentId/transfer', async (request, reply) => {
    const { intentId } = z.object({ intentId: string }).strict().parse(request.params);
    const res = await context.harness(request).request('POST', `/internal/assets/intents/${encodeURIComponent(intentId)}/transfer`, request.body ?? {});
    return reply.code(201).send(res);
  });
  app.post('/v1/assets/:intentId/complete', async (request, reply) => {
    const { intentId } = z.object({ intentId: string }).strict().parse(request.params);
    const res = await context.harness(request).request('POST', `/internal/assets/${encodeURIComponent(intentId)}/complete`, {});
    return reply.code(201).send(res);
  });
  app.post('/v1/assets/transfers/:transferId/verify', async (request, reply) => {
    const { transferId } = z.object({ transferId: string }).strict().parse(request.params);
    return context.harness(request).request('POST', `/internal/assets/transfers/${encodeURIComponent(transferId)}/verify`, {});
  });
  app.put('/v1/assets/:intentId/chunks/:index', async (request, reply) => {
    const { intentId, index } = z.object({ intentId: string, index: z.string().regex(/^\d{1,4}$/) }).strict().parse(request.params);
    const client = context.harness(request);
    if (!client.raw) throw new DomainError('harness_unavailable');
    const buf = Buffer.isBuffer(request.body) ? request.body : Buffer.from(String(request.body ?? ''), 'utf8');
    const res = await client.raw('PUT', `/internal/assets/${encodeURIComponent(intentId)}/chunks/${encodeURIComponent(index)}`, buf, 'application/octet-stream');
    let parsed: unknown = {};
    try { parsed = JSON.parse(res.body.toString('utf8')); } catch { parsed = { error: 'upload_failed' }; }
    return reply.code(res.status).send(parsed);
  });
}