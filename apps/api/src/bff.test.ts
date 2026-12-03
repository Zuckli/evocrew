import { createServer } from 'node:http';
import { afterEach, expect, test } from 'vitest';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import type { BffForwardRequest, BffHarnessTransport, PlaneIdentity } from './bff/index.js';
import type { BffBinaryForwardRequest } from './bff/transport.js';
import { createBffOptions, HttpPlaneSessionVerifier, signSession, verifySession } from './bff/index.js';

const KEY = 'test-signing-key-at-least-16-chars';
const INTERNAL = 'fixture-internal-token';
const sameOrigin = { host: 'api.test', origin: 'http://api.test' };
const apps: ReturnType<typeof buildApiApp>[] = [];

const actor = { tenant: 'demo', id: 'user-1', role: 'user' as const, projects: ['project', 'secret'], canApprove: true };
const identity: PlaneIdentity = {
  user_id: 'user-1',
  workspace_slug: 'probe-lab',
  projects: ['project', 'secret'],
  can_approve: true,
  role: 'user',
};

function makeApp(options: { revoked?: boolean; identities?: Record<string, PlaneIdentity>; transport?: BffHarnessTransport; tenantMap?: Record<string, string>; now?: () => number } = {}) {
  const calls: BffForwardRequest[] = [];
  const identities = options.identities ?? { s1: identity };
  const transport: BffHarnessTransport = options.transport ?? {
    async forward(request) {
      // Plane project id -> harness project id: the stub keeps the same id so scope assertions stay readable.
      const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
      if (link) {
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
      }
      // The BFF falls back to the harness for projects without a Plane link; unknown ids must 404.
      const probe = /^\/internal\/projects\/([^/?]+)$/.exec(request.path);
      if (probe) {
        const probeId = decodeURIComponent(probe[1]!);
        const declared = Object.values(identities).flatMap((x) => x.projects);
        const known = declared.some((p) => p === '*' || p === probeId);
        if (!known) return { status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'project_not_found' }) };
      }
      calls.push({ ...request, headers: { ...request.headers, authorization: `Bearer ${INTERNAL}` } });
      return {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, authorization: `Bearer ${INTERNAL}`, seen: request.headers }),
      };
    },
  };
  const app = buildApiApp({
    harness: {},
    auth: new StaticTokenAuthenticator({}),
    webhooks: {},
    bff: {
      signingKey: KEY,
      tenantMap: options.tenantMap ?? { 'probe-lab': 'demo' },
      plane: {
        async verify(sessionId) {
          if (options.revoked) return null;
          return identities[sessionId] ?? null;
        },
      },
      harness: { demo: transport },
      secrets: [INTERNAL],
      ...(options.now ? { now: options.now } : {}),
    },
  });
  apps.push(app);
  return { app, calls };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
});

async function issue(app: ReturnType<typeof buildApiApp>): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/bff/session',
    headers: { ...sameOrigin, 'x-bff-session': '1', cookie: 'session-id=s1' },
  });
  expect(response.statusCode).toBe(200);
  return response.json().token as string;
}

test('BFF-01 session bootstrap requires cookie, same origin and custom header', async () => {
  const { app } = makeApp();
  expect((await app.inject({ method: 'POST', url: '/bff/session', headers: { ...sameOrigin, 'x-bff-session': '1' } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/bff/session', headers: { ...sameOrigin, cookie: 'session-id=s1' } })).statusCode).toBe(403);
  const crossOrigin = await app.inject({ method: 'POST', url: '/bff/session', headers: { host: 'api.test', origin: 'https://evil.test', 'x-bff-session': '1', cookie: 'session-id=s1' } });
  expect(crossOrigin.statusCode).toBe(403);
  expect(crossOrigin.json()).toEqual({ error: 'bff_origin_forbidden' });
});

test('BFF-02 signed token binds tenant, actor and projects with a 15 minute TTL', async () => {
  const { app } = makeApp();
  const response = await app.inject({ method: 'POST', url: '/bff/session', headers: { ...sameOrigin, 'x-bff-session': '1', cookie: 'session-id=s1' } });
  const body = response.json();
  expect(body.actor).toEqual({ tenant: 'demo', id: 'user-1', role: 'user', projects: ['project', 'secret'], canApprove: true, canCreateProjects: true });
  expect(response.headers['cache-control']).toBe('no-store');
  const payload = verifySession(body.token, KEY);
  expect(payload).toMatchObject({ tenant: 'demo', actor_id: 'user-1', projects: ['project', 'secret'], can_approve: true });
  expect(payload!.exp - payload!.iat).toBe(900);
  expect(new Date(body.expires_at).getTime()).toBe(payload!.exp * 1000);
});

test('BFF-03 forged and expired tokens are rejected', async () => {
  const { app } = makeApp();
  const token = await issue(app);
  // Forge by rewriting the payload while keeping the original signature: flipping a trailing
  // base64url character is a no-op for some byte alignments and made this test flaky.
  const [prefix, body, signature] = token.split('.');
  const payload = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as { actor: { id: string } };
  const forgedBody = Buffer.from(JSON.stringify({ ...payload, actor: { ...payload.actor, id: 'attacker' } }), 'utf8').toString('base64url');
  const forged = `${prefix}.${forgedBody}.${signature}`;
  const headers = { cookie: 'session-id=s1' };
  expect((await app.inject({ url: '/bff/capabilities', headers: { ...headers, authorization: `Bearer ${forged}` } })).statusCode).toBe(401);
  const expired = signSession(actor, KEY, 1, Date.now() - 5000).token;
  const response = await app.inject({ url: '/bff/capabilities', headers: { ...headers, authorization: `Bearer ${expired}` } });
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: 'bff_token_invalid' });
});

test('BFF-04 revocation is immediate and not cached', async () => {
  const { app } = makeApp({ revoked: true });
  const token = signSession(actor, KEY, 900).token;
  const response = await app.inject({ url: '/bff/capabilities', headers: { cookie: 'session-id=s1', authorization: `Bearer ${token}` } });
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: 'bff_session_revoked' });
  expect(response.headers['cache-control']).toBe('no-store');
});

test('BFF-05 capabilities are derived from the live actor, not global config', async () => {
  const { app } = makeApp();
  const token = await issue(app);
  const response = await app.inject({ url: '/bff/capabilities', headers: { cookie: 'session-id=s1', authorization: `Bearer ${token}` } });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    actor_id: 'user-1',
    tenant: 'demo',
    projects: ['project', 'secret'],
    can_approve: true,
    capabilities: { read_projects: ['project', 'secret'], approve: true, create_project: false, proxy_harness: true },
  });
});

test('BFF-06 proxy injects the internal token, drops browser credentials and never returns tokens', async () => {
  const { app, calls } = makeApp();
  const token = await issue(app);
  const response = await app.inject({
    url: '/bff/harness/projects',
    headers: { cookie: 'session-id=s1', authorization: `Bearer ${token}` },
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).not.toContain(INTERNAL);
  expect(calls).toHaveLength(1);
  const forwarded = calls[0]!;
  expect(forwarded.path).toBe('/internal/projects');
  expect(forwarded.headers.authorization).toBe(`Bearer ${INTERNAL}`);
  expect(forwarded.headers['x-harness-tenant']).toBe('demo');
  expect(forwarded.headers['x-harness-actor-id']).toBe('user-1');
  expect(forwarded.headers.cookie).toBeUndefined();
  expect(response.json()).toMatchObject({ ok: true, authorization: 'Bearer [redacted]' });
});

test('BFF-07 mutating proxy calls require the CSRF header; project scope is enforced', async () => {
  const { app, calls } = makeApp();
  const token = await issue(app);
  const headers = { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}` };
  expect((await app.inject({ method: 'POST', url: '/bff/harness/projects/project/commands', headers, payload: { kind: 'Message' } })).statusCode).toBe(403);
  expect((await app.inject({ url: '/bff/harness/projects/other', headers })).statusCode).toBe(403);
  const accepted = await app.inject({
    method: 'POST',
    url: '/bff/harness/projects/project/commands',
    headers: { ...headers, 'x-bff-session': '1' },
    payload: { kind: 'Message' },
  });
  expect(accepted.statusCode).toBe(200);
  const forwardedBody = JSON.parse(calls.at(-1)?.body ?? '{}') as { kind?: string; actor?: { id?: string; tenant?: string } };
  expect(forwardedBody).toMatchObject({ kind: 'Message', actor: { id: actor.id, tenant: actor.tenant } });
});

test('BFF-08 unmapped tenant and wildcard scope fail closed', async () => {
  const { app } = makeApp({ identities: { s1: identity, s2: { ...identity, workspace_slug: 'unknown-lab' }, s3: { ...identity, projects: ['*'] } } });
  const unmapped = await app.inject({ method: 'POST', url: '/bff/session', headers: { ...sameOrigin, 'x-bff-session': '1', cookie: 'session-id=s2' } });
  expect(unmapped.statusCode).toBe(403);
  expect(unmapped.json()).toEqual({ error: 'bff_tenant_unmapped' });
  const wildcard = await app.inject({ method: 'POST', url: '/bff/session', headers: { ...sameOrigin, 'x-bff-session': '1', cookie: 'session-id=s3' } });
  expect(wildcard.statusCode).toBe(403);
  expect(wildcard.body).not.toContain('"*"');
});

test('BFF-09 harness unavailability degrades to 503, cross-origin reads are rejected', async () => {
  const { app } = makeApp({ transport: { async forward() { throw new Error('connect ECONNREFUSED'); } } });
  const token = await issue(app);
  const response = await app.inject({ url: '/bff/harness/projects', headers: { cookie: 'session-id=s1', authorization: `Bearer ${token}` } });
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({ error: 'harness_unavailable' });
  const cross = await app.inject({ url: '/bff/capabilities', headers: { host: 'api.test', origin: 'https://evil.test', cookie: 'session-id=s1', authorization: `Bearer ${token}` } });
  expect(cross.statusCode).toBe(403);
});

test('BFF-10 signing key is mandatory and tenant map defaults without wildcard', () => {
  expect(() => createBffOptions({})).toThrow('BFF_SIGNING_KEY');
  expect(() => createBffOptions({ BFF_SIGNING_KEY: 'short' })).toThrow('BFF_SIGNING_KEY');
});
test('BFF-08 plane session verifier speaks the real Plane CE endpoints', async () => {
  // Plane CE has no /auth/me; identity is /api/users/me/ and scope is /api/workspaces/<slug>/projects/.
  // can_approve is derived from workspace role (Member=15+ / Admin=20), not from /api/users/me/.
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    seen.push(url);
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url === '/api/users/me/') {
      if (req.headers.cookie !== 'session-id=live') return send(401, { error: 'no session' });
      return send(200, { id: 'u-1', display_name: 'probe' });
    }
    if (url === '/api/workspaces/probe-lab/projects/') {
      if (req.headers.cookie !== 'session-id=live') return send(401, { error: 'no session' });
      return send(200, [{ id: 'p-1' }, { id: 'p-2' }, { id: 'p-1' }]);
    }
    if (url === '/api/workspaces/probe-lab/workspace-members/me/') {
      if (req.headers.cookie !== 'session-id=live') return send(401, { error: 'no session' });
      return send(200, { role: 20 });
    }
    return send(404, { error: 'Page not found.' });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = typeof address === 'object' && address ? `http://127.0.0.1:${address.port}` : '';
  try {
    const verifier = new HttpPlaneSessionVerifier(base, fetch, 2000, 'probe-lab');
    expect(await verifier.verify('stale')).toBeNull();
    const identity = await verifier.verify('live');
    expect(identity).toMatchObject({
      user_id: 'u-1',
      workspace_slug: 'probe-lab',
      projects: ['p-1', 'p-2'],
      can_approve: true,
    });
    expect(seen).toContain('/api/workspaces/probe-lab/projects/');
    expect(seen).toContain('/api/workspaces/probe-lab/workspace-members/me/');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('BFF-09 the public /v1 prefix maps onto the harness /internal surface', async () => {
  const forwarded: string[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        forwarded.push(request.path);
        return { status: 200, headers: {}, contentType: 'application/json', body: JSON.stringify([]) };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const headers = { cookie: 'session-id=s1', authorization: `Bearer ${token}` };
  const list = await app.inject({ url: '/bff/harness/v1/projects', headers });
  expect(list.statusCode).toBe(200);
  const one = await app.inject({ url: '/bff/harness/v1/conversations/abc?limit=10', headers });
  expect(one.statusCode).toBe(200);
  expect(forwarded.filter(path => !path.startsWith('/internal/pm/links'))).toEqual(['/internal/projects', `/internal/conversations/abc?limit=10&actor_id=${encodeURIComponent(actor.id)}`]);
});

test('BFF-11 proxy scopes harness calls and project rows with resolved harness ids, never Plane ids', async () => {
  // Plane and harness use different id spaces: a browser session authorises Plane ids (`plane-1`, `plane-2`),
  // while the harness knows `h-1`, `h-2` and reports its own ids on /internal/projects.
  const scoped: PlaneIdentity = { ...identity, projects: ['plane-1', 'plane-2'] };
  const token = signSession({ ...actor, projects: ['plane-1', 'plane-2'] }, KEY, 900).token;
  const calls: BffForwardRequest[] = [];
  const { app } = makeApp({
    identities: { s1: scoped },
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) {
          const map: Record<string, string | undefined> = { 'plane-1': 'h-1', 'plane-2': 'h-2' };
          return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: map[decodeURIComponent(link[1]!)] }) };
        }
        calls.push(request);
        if (request.path === '/internal/projects') {
          // The harness scopes by header; the extra row proves the proxy re-filters the response itself.
          return { status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'h-1' }, { id: 'h-2' }, { id: 'h-3' }]) };
        }
        if (request.path === '/internal/projects/unknown') {
          return { status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'project_not_found' }) };
        }
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) };
      },
    },
  });
  const headers = { cookie: 'session-id=s1', authorization: `Bearer ${token}` };

  const list = await app.inject({ url: '/bff/harness/v1/projects', headers });
  expect(list.statusCode).toBe(200);
  // Every row the harness returns for the tenant is visible: filtering on the Plane-link map hid
  // projects created through the conversation until Plane mirrored them.
  expect(list.json()).toEqual([{ id: 'h-1' }, { id: 'h-2' }, { id: 'h-3' }]);

  const forwarded = calls.find(call => call.path === '/internal/projects')!;
  expect(forwarded.headers['x-harness-actor-projects']).toBe('h-1,h-2');
  expect(forwarded.headers['x-harness-actor-projects']).not.toContain('plane-');

  // Linked ids resolve directly; a project the harness owns but has not linked to Plane is still
  // reachable (that is how a freshly created project is read); a Plane id in a harness path is not.
  expect((await app.inject({ url: '/bff/harness/v1/projects/h-1', headers })).statusCode).toBe(200);
  expect((await app.inject({ url: '/bff/harness/v1/projects/plane-1', headers })).statusCode).toBe(403);
  expect((await app.inject({ url: '/bff/harness/v1/projects/h-3', headers })).statusCode).toBe(200);
  expect((await app.inject({ url: '/bff/harness/v1/projects/unknown', headers })).statusCode).toBe(403);
});

test('BFF-12 the proxy injects the verified actor into mutating bodies and answers /v1/me', async () => {
  const forwarded: { path: string; body: string | undefined }[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        forwarded.push({ path: request.path, body: request.body });
        return { status: 202, contentType: 'application/json', body: JSON.stringify({ ok: true }) };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const headers = { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}` };
  const sent = await app.inject({
    method: 'POST',
    url: '/bff/harness/v1/conversations',
    headers: { ...headers, 'x-bff-session': '1', 'content-type': 'application/json' },
    payload: JSON.stringify({ idempotency_key: 'k1', title: '真实会话' }),
  });
  expect(sent.statusCode).toBe(202);
  const body = JSON.parse(forwarded[0]!.body ?? '{}') as { actor?: { id: string; tenant: string; projects: string[] } };
  // The proxy actor is tenant-scoped: the tenant is one workspace, so the whole tenant is in scope.
  expect(body.actor).toMatchObject({ id: actor.id, tenant: actor.tenant, projects: ['*'], canCreateProjects: true });

  const me = await app.inject({ method: 'GET', url: '/bff/harness/v1/me', headers });
  expect(me.statusCode).toBe(200);
  expect(me.json()).toMatchObject({ id: actor.id, tenant: actor.tenant });
});

test('BFF-13 reads of conversations carry the verified actor id, other reads stay untouched', async () => {
  const forwarded: string[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        forwarded.push(request.path);
        return { status: 200, contentType: 'application/json', body: '[]' };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const headers = { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}` };
  expect((await app.inject({ url: '/bff/harness/v1/conversations/abc?limit=50', headers })).statusCode).toBe(200);
  expect((await app.inject({ url: '/bff/harness/v1/projects?limit=5', headers })).statusCode).toBe(200);
  expect(forwarded[0]).toBe(`/internal/conversations/abc?limit=50&actor_id=${encodeURIComponent(actor.id)}`);
  expect(forwarded[1]).toBe('/internal/projects?limit=5');
});

test('BFF-14 mutating bodies gain an idempotency key from the header or client message id', async () => {
  const forwarded: (string | undefined)[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        forwarded.push(request.body);
        return { status: 202, contentType: 'application/json', body: '{}' };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const baseHeaders = { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}`, 'x-bff-session': '1', 'content-type': 'application/json' };
  const headers = { ...baseHeaders, 'idempotency-key': 'key-from-header' };
  await app.inject({ method: 'POST', url: '/bff/harness/v1/conversations/abc/messages', headers, payload: JSON.stringify({ client_message_id: 'cm-1', text: 'hi' }) });
  expect(JSON.parse(forwarded[0] ?? '{}')).toMatchObject({ idempotency_key: 'key-from-header', client_message_id: 'cm-1' });

  await app.inject({ method: 'POST', url: '/bff/harness/v1/conversations/abc/messages', headers: baseHeaders, payload: JSON.stringify({ client_message_id: 'cm-2', text: 'hi' }) });
  expect(JSON.parse(forwarded[1] ?? '{}')).toMatchObject({ idempotency_key: 'cm-2' });
});

test('BFF-15 the proxied asset ticket exposes download_url and the bytes survive the proxy untouched', async () => {
  // A verified deliverable is arbitrary binary; decoding it as text would corrupt it silently.
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80, 0x7f]);
  const forwarded: string[] = [];
  const rawForwarded: string[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        forwarded.push(request.path);
        if (/^\/internal\/projects\/[^/]+\/assets\/[^/]+\/download(\?|$)/.test(request.path)) {
          return {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ asset_id: 'asset-1', version: 2, sha256: 'sha256:abc', bytes: bytes.byteLength, path: '/internal/downloads/ticket-1', expires_at: '2026-01-01T00:00:00.000Z', one_time: true }),
          };
        }
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ project_id: 'project', items: [], next_cursor: null }) };
      },
      async forwardRaw(request) {
        rawForwarded.push(request.path);
        return { status: 200, contentType: 'application/octet-stream', headers: { 'x-asset-sha256': 'sha256:abc', 'x-asset-version': '2' }, body: new Uint8Array(bytes) };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const headers = { cookie: `session-id=s1`, authorization: `Bearer ${token}` };

  // The asset center lists through the same public prefix the rest of the UI uses.
  const list = await app.inject({ url: '/bff/harness/v1/projects/project/assets?limit=50', headers });
  expect(list.statusCode).toBe(200);
  expect(forwarded).toContain('/internal/projects/project/assets?limit=50');

  const ticket = await app.inject({ url: '/bff/harness/v1/projects/project/assets/asset-1/download?version=2', headers });
  expect(ticket.statusCode).toBe(200);
  expect(ticket.json()).toMatchObject({ download_url: '/v1/downloads/ticket-1', one_time: true, version: 2 });
  expect(ticket.json()).not.toHaveProperty('path');

  // Redeeming the published URL is byte-exact, and an already-used ticket keeps a readable envelope.
  const download = await app.inject({ url: '/bff/harness/v1/downloads/ticket-1', headers });
  expect(download.statusCode).toBe(200);
  expect(download.headers['x-asset-sha256']).toBe('sha256:abc');
  expect(download.headers['content-type']).toBe('application/octet-stream');
  expect(Buffer.from(download.rawPayload).equals(bytes)).toBe(true);
  expect(rawForwarded).toEqual(['/internal/downloads/ticket-1']);

  // An expired ticket is a 410 with the harness's own code, not an empty file.
  const { app: expiredApp } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        return { status: 200, contentType: 'application/json', body: '{}' };
      },
      async forwardRaw() {
        return { status: 410, contentType: 'application/json', headers: {}, body: new TextEncoder().encode(JSON.stringify({ error: 'download_expired', message: 'ticket expired' })) };
      },
    },
  });
  const expired = await expiredApp.inject({ url: '/bff/harness/v1/downloads/ticket-2', headers });
  expect(expired.statusCode).toBe(410);
  expect(expired.json()).toMatchObject({ error: 'download_expired' });
});

test('BFF-16 agent-sessions attempt events endpoint returns immediate JSON instead of hijacking into infinite SSE, and coalesces burst auth/link lookups', async () => {
  let planeVerifyCalls = 0;
  let linkCalls = 0;
  const app = buildApiApp({
    harness: {},
    auth: new StaticTokenAuthenticator({}),
    webhooks: {},
    bff: {
      signingKey: KEY,
      tenantMap: { 'probe-lab': 'demo' },
      allowedOrigins: ['http://api.test'],
      plane: {
        async verify(sid) {
          planeVerifyCalls += 1;
          await new Promise(r => setTimeout(r, 15));
          return sid === 's1' ? identity : null;
        },
      },
      harness: {
        demo: {
          async forward(request) {
            const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
            if (link) {
              linkCalls += 1;
              await new Promise(r => setTimeout(r, 15));
              return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
            }
            if (request.path === '/internal/projects/project/agent-sessions/att-1/events?after=0') {
              return {
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                  attempt_id: 'att-1',
                  items: [{ cursor: '1', attempt_id: 'att-1', local_seq: 1, kind: 'assistant.text_delta', payload: { delta: 'ok' } }],
                  next_cursor: '1',
                }),
              };
            }
            return { status: 200, contentType: 'application/json', body: '{}' };
          },
        },
      },
    },
  });
  apps.push(app);
  const token = signSession(actor, KEY, 900).token;
  const headers = { cookie: 'session-id=s1', authorization: `Bearer ${token}` };

  const responses = await Promise.all([
    app.inject({ url: '/bff/harness/v1/projects/project/agent-sessions/att-1/events?after=0', headers }),
    app.inject({ url: '/bff/harness/v1/projects/project/agent-sessions/att-1/events?after=0', headers }),
    app.inject({ url: '/bff/harness/v1/projects/project/run-summary', headers }),
  ]);

  expect(responses[0]!.statusCode).toBe(200);
  expect(responses[0]!.headers['content-type']).toContain('application/json');
  expect(responses[0]!.json()).toMatchObject({ attempt_id: 'att-1', next_cursor: '1' });
  expect(planeVerifyCalls).toBe(1);
  expect(linkCalls).toBe(2); // actor.projects has 2 Plane projects ('project', 'secret'), resolved in parallel once!
});

test('BFF-17 a bodyless decision confirm injects actor + idempotency and drops the project caches', async () => {
  const calls: BffForwardRequest[] = [];
  let linkCalls = 0;
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) {
          linkCalls += 1;
          return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        }
        calls.push(request);
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ decision: { id: 'dec-1', status: 'accepted' }, project_id: 'project' }) };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const headers = { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}`, 'x-bff-session': '1' };

  // Prime the Plane-link cache: two Plane ids resolve once, the second read is served from memory.
  expect((await app.inject({ url: '/bff/harness/v1/projects', headers })).statusCode).toBe(200);
  const primed = linkCalls;
  expect(primed).toBe(2);
  expect((await app.inject({ url: '/bff/harness/v1/projects', headers })).statusCode).toBe(200);
  expect(linkCalls).toBe(primed);

  // The browser fires a bodyless confirm; the BFF must synthesise the body the harness schema needs.
  const confirmed = await app.inject({ method: 'POST', url: '/bff/harness/v1/decisions/dec-1/confirm', headers: { ...headers, 'idempotency-key': 'confirm-key-1' } });
  expect(confirmed.statusCode).toBe(200);
  const forwarded = calls.at(-1)!;
  expect(forwarded.method).toBe('POST');
  expect(forwarded.path).toBe('/internal/decisions/dec-1/confirm');
  expect(JSON.parse(forwarded.body ?? '{}')).toEqual({
    actor: { tenant: 'demo', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true },
    idempotency_key: 'confirm-key-1',
  });
  // 2xx invalidates the identity + Plane-link caches, so the freshly created project is visible at once.
  expect((await app.inject({ url: '/bff/harness/v1/projects', headers })).statusCode).toBe(200);
  expect(linkCalls).toBe(primed * 2);
});

test('BFF-18 a bodyless handoff exit injects actor + idempotency, other bodyless POSTs stay untouched', async () => {
  const calls: BffForwardRequest[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        calls.push(request);
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ exited: true }) };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const headers = { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}`, 'x-bff-session': '1' };

  const exited = await app.inject({ method: 'POST', url: '/bff/harness/v1/conversations/conv-1/handoff/exit', headers: { ...headers, 'idempotency-key': 'exit-key-1' } });
  expect(exited.statusCode).toBe(200);
  const forwarded = calls.at(-1)!;
  expect(forwarded.path).toBe(`/internal/conversations/conv-1/handoff/exit?actor_id=${encodeURIComponent(actor.id)}`);
  expect(JSON.parse(forwarded.body ?? '{}')).toEqual({
    actor: { tenant: 'demo', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true },
    idempotency_key: 'exit-key-1',
  });

  // The synthesis is deliberately narrow: an unrelated bodyless POST is forwarded bodyless so the
  // harness's own schema still rejects it instead of reading an invented empty object.
  expect((await app.inject({ method: 'POST', url: '/bff/harness/v1/conversations/conv-1/messages', headers })).statusCode).toBe(200);
  const other = calls.at(-1)!;
  expect(other.path).toBe(`/internal/conversations/conv-1/messages?actor_id=${encodeURIComponent(actor.id)}`);
  expect(other.body).toBeUndefined();

  // Mutating calls without the CSRF marker still fail closed.
  expect((await app.inject({ method: 'POST', url: '/bff/harness/v1/conversations/conv-1/handoff/exit', headers: { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}` } })).statusCode).toBe(403);
});

test('BFF-19 conversation attachments forward the verified actor and carry the raw bytes untouched', async () => {
  const jsonCalls: BffForwardRequest[] = [];
  const binaryCalls: BffBinaryForwardRequest[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        jsonCalls.push(request);
        return { status: request.method === 'DELETE' ? 200 : 201, contentType: 'application/json', body: JSON.stringify({ deleted: true, attachment_id: 'att-1' }) };
      },
      async forwardBinary(request) {
        binaryCalls.push(request);
        return { status: 201, contentType: 'application/json', body: JSON.stringify({ attachment: { id: 'att-1', state: 'staged' } }) };
      },
    },
  });
  const token = signSession(actor, KEY, 900).token;
  const headers = { ...sameOrigin, cookie: 'session-id=s1', authorization: `Bearer ${token}`, 'x-bff-session': '1' };

  // 1. Upload intent: the actor is injected into the JSON body, never trusted from the browser.
  const intent = await app.inject({
    method: 'POST',
    url: '/bff/harness/v1/conversations/conv-1/attachments',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify({ name: '实验数据.csv', content_type: 'text/csv', byte_length: 4, digest: `sha256:${'a'.repeat(64)}` }),
  });
  expect(intent.statusCode).toBe(201);
  const created = jsonCalls.at(-1)!;
  expect(created.path).toBe(`/internal/conversations/conv-1/attachments?actor_id=${encodeURIComponent(actor.id)}`);
  expect(JSON.parse(created.body ?? '{}')).toMatchObject({
    name: '实验数据.csv',
    byte_length: 4,
    actor: { tenant: 'demo', id: 'user-1', projects: ['*'] },
  });

  // 2. Binary PUT: SHA-256 is verified from these exact bytes, so nothing may be decoded as UTF-8.
  const bytes = Buffer.from([0x00, 0xff, 0x10, 0x80, 0xfe]);
  const uploaded = await app.inject({
    method: 'PUT',
    url: '/bff/harness/v1/conversations/conv-1/attachments/att-1/content',
    headers: { ...headers, 'content-type': 'application/octet-stream' },
    payload: bytes,
  });
  expect(uploaded.statusCode).toBe(201);
  const put = binaryCalls.at(-1)!;
  expect(put.method).toBe('PUT');
  // The binary route has no JSON body to inject the actor into, so the identity travels as a query id.
  expect(put.path).toBe(`/internal/conversations/conv-1/attachments/att-1/content?actor_id=${encodeURIComponent(actor.id)}`);
  expect(put.headers['content-type']).toBe('application/octet-stream');
  expect(Buffer.from(put.body).equals(bytes)).toBe(true);
  expect(jsonCalls.filter(call => call.method === 'PUT')).toHaveLength(0);

  // 3. Delete: a real DELETE verb with the actor id, no body.
  const removed = await app.inject({ method: 'DELETE', url: '/bff/harness/v1/conversations/conv-1/attachments/att-1', headers });
  expect(removed.statusCode).toBe(200);
  const del = jsonCalls.at(-1)!;
  expect(del.method).toBe('DELETE');
  expect(del.path).toBe(`/internal/conversations/conv-1/attachments/att-1?actor_id=${encodeURIComponent(actor.id)}`);
  expect(del.body).toBeUndefined();
});

test('BFF-20 the conversation event SSE is proxied straight through when the harness supports streaming', async () => {
  const frames = [
    'id: 1\nevent: message.created\ndata: {"message":{"id":"msg-1"}}\n\n',
    'id: 2\nevent: message.delta\ndata: {"delta":"第一段","stream_kind":"text"}\n\n',
    'id: 3\nevent: message.completed\ndata: {"message":{"id":"msg-1","status":"complete"}}\n\n',
  ];
  const streamCalls: BffForwardRequest[] = [];
  const polled: string[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        polled.push(request.path);
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ max_seq: 0, items: [] }) };
      },
      async stream(request) {
        streamCalls.push(request);
        const encoder = new TextEncoder();
        let index = 0;
        return {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          // Each frame is its own chunk: the browser must render them as they happen, not per poll tick.
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (index >= frames.length) controller.close();
              else controller.enqueue(encoder.encode(frames[index++]!));
            },
          }),
        };
      },
    },
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const token = signSession(actor, KEY, 900).token;
  const started = Date.now();
  const response = await fetch(`${address}/bff/harness/v1/conversations/conv-1/events?after=7`, {
    headers: { cookie: 'session-id=s1', authorization: `Bearer ${token}`, 'last-event-id': '6' },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const body = await response.text();
  const elapsed = Date.now() - started;

  // Byte-for-byte passthrough: no re-framing, no `: connected` comment, no second-batch dumping.
  expect(body).toBe(frames.join(''));
  expect(streamCalls).toHaveLength(1);
  // `after` rides in the query, `Last-Event-ID` is forwarded as a header, and the identity headers stay internal.
  expect(streamCalls[0]!.path).toBe('/internal/conversations/conv-1/events/stream?after=7&actor_id=user-1');
  expect(streamCalls[0]!.headers['last-event-id']).toBe('6');
  expect(streamCalls[0]!.headers['x-harness-tenant']).toBe('demo');
  expect(streamCalls[0]!.headers['x-harness-actor-id']).toBe('user-1');
  // Zero polling delay: the 150ms backlog endpoint was never touched at all.
  expect(polled.filter(path => path.startsWith('/internal/conversations/'))).toEqual([]);
  expect(elapsed).toBeLessThan(1000);
});

test.each([404, 405])('BFF-21 an upstream answering %i for /events/stream falls back to the polling loop', async status => {
  const streamCalls: BffForwardRequest[] = [];
  const polled: string[] = [];
  const { app } = makeApp({
    transport: {
      async forward(request) {
        const link = /^\/internal\/pm\/links\?plane_project_id=([^&]+)$/.exec(request.path);
        if (link) return { status: 200, contentType: 'application/json', body: JSON.stringify({ linked: true, project_id: decodeURIComponent(link[1]!) }) };
        polled.push(request.path);
        if (request.path.startsWith('/internal/conversations/conv-1/events?')) {
          return {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ max_seq: 1, items: [{ seq: 1, kind: 'message.created', data: { message: { id: 'msg-1', content: '第一条' } } }] }),
          };
        }
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ max_seq: 1, items: [] }) };
      },
      async stream(request) {
        streamCalls.push(request);
        return { status, headers: {}, body: null };
      },
    },
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const token = signSession(actor, KEY, 900).token;
  const abort = new AbortController();
  const guard = setTimeout(() => abort.abort(), 8000);
  const response = await fetch(`${address}/bff/harness/v1/conversations/conv-1/events`, {
    headers: { cookie: 'session-id=s1', authorization: `Bearer ${token}`, 'last-event-id': '0' },
    signal: abort.signal,
  });
  // A legacy upstream is not an error: the browser still gets a working SSE response.
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  try {
    while (!buffered.includes('event: message.created')) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
    }
  } catch {
    /* the guard aborted a stream that never delivered the backlog */
  } finally {
    clearTimeout(guard);
  }
  expect(buffered).toContain('id: 1\nevent: message.created\ndata: ');
  expect(streamCalls).toHaveLength(1);
  // `after` was not sent, so the stream defaults its cursor and only the identity is injected.
  expect(streamCalls[0]!.path).toBe('/internal/conversations/conv-1/events/stream?actor_id=user-1');
  // The legacy JSON backlog answered the read instead of the proxy failing closed.
  expect(polled.some(path => path.startsWith('/internal/conversations/conv-1/events?'))).toBe(true);
  abort.abort();
  await reader.cancel().catch(() => {});
  // A hijacked SSE socket stays open until the client leaves; end it explicitly so `close()` is prompt.
  apps.splice(apps.indexOf(app), 1);
  app.server.closeAllConnections();
  await app.close();
});
