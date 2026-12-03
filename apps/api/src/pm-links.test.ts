import { afterEach, beforeEach, expect, test } from 'vitest';
import type { ProjectProjection } from '@harness/contracts';
import { createHarnessFixture } from '../../harness/src/testing.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import { HarnessHttpError, type HarnessClient } from './client.js';

let f: Awaited<ReturnType<typeof createHarnessFixture>>;
let internal: ReturnType<typeof buildHarnessApp>;
let foreignInternal: ReturnType<typeof buildHarnessApp>;
let api: ReturnType<typeof buildApiApp>;
const user = { authorization: 'Bearer user' };

async function linkPlane(planeProjectId: string, projectId = 'project'): Promise<void> {
  const row = (await f.db.query('SELECT data,team_id,source_revision FROM project_projections WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, projectId])).rows[0]!;
  await f.service.repo.observeProject(f.a, projectId, String(row.team_id), Number(row.source_revision), row.data as ProjectProjection, { backend: 'plane', workspace: 'ws', id: projectId, plane_project_id: planeProjectId });
}

beforeEach(async () => {
  f = await createHarnessFixture();
  internal = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: f.actor.tenant, id: 'api' } });
  foreignInternal = buildHarnessApp(f.service, { foreign: { kind: 'api', tenant: 'foreign-tenant', id: 'api' } });
  const client = (app: ReturnType<typeof buildHarnessApp>, token: string): HarnessClient => ({
    async request<T>(method: 'GET' | 'POST', path: string, body?: unknown) {
      const response = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { payload: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }) });
      const data = response.json();
      if (response.statusCode >= 400) throw new HarnessHttpError(response.statusCode, data);
      return data as T;
    },
  });
  api = buildApiApp({
    harness: { tenant: client(internal, 'internal'), 'foreign-tenant': client(foreignInternal, 'foreign') },
    auth: new StaticTokenAuthenticator({
      user: f.actor,
      limited: { ...f.actor, id: 'limited', projects: ['project'] },
      other: { ...f.actor, id: 'other', projects: [] },
      foreign: { ...f.actor, id: 'foreign', tenant: 'foreign-tenant', projects: ['*'] },
    }),
    webhooks: {},
    ssePollMs: 20,
  });
});

afterEach(async () => { await api.close(); await foreignInternal.close(); await internal.close(); await f.close(); });

test('PM-01 projection native ref persists a unique plane id and both link directions resolve', async () => {
  await linkPlane('plane-uuid');
  const column = (await f.db.query('SELECT plane_project_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, 'project'])).rows[0];
  expect(column?.plane_project_id).toBe('plane-uuid');
  const forward = await api.inject({ url: '/v1/pm/links?plane_project_id=plane-uuid', headers: user });
  expect(forward.statusCode).toBe(200);
  expect(forward.json()).toEqual({ linked: true, project_id: 'project', plane_project_id: 'plane-uuid', run_summary_url: '/v1/projects/project/run-summary' });
  const reverse = await api.inject({ url: '/v1/pm/links/project', headers: user });
  expect(reverse.statusCode).toBe(200);
  expect(reverse.json()).toEqual({ project_id: 'project', plane_project_id: 'plane-uuid' });
});

test('PM-02 unlinked projects answer linked:false and a missing reverse mapping is 404', async () => {
  const forward = await api.inject({ url: '/v1/pm/links?plane_project_id=unknown-uuid', headers: user });
  expect(forward.statusCode).toBe(200);
  expect(forward.json()).toEqual({ linked: false });
  expect((await api.inject({ url: '/v1/pm/links/project', headers: user })).statusCode).toBe(404);
  const project = await api.inject({ url: '/v1/projects/project', headers: user });
  expect(project.statusCode).toBe(200);
  expect(project.json().plane_view).toBeNull();
});

test('PM-03 linked project projection exposes plane_view with plane route', async () => {
  await linkPlane('plane-uuid');
  const project = await api.inject({ url: '/v1/projects/project', headers: user });
  expect(project.statusCode).toBe(200);
  expect(project.json().plane_view).toMatchObject({ plane_project_id: 'plane-uuid', url: '/projects/plane-uuid/agent/' });
});

test('PM-04 cross-tenant lookups do not reveal mapping existence', async () => {
  await linkPlane('plane-uuid');
  const forward = await api.inject({ url: '/v1/pm/links?plane_project_id=plane-uuid', headers: { authorization: 'Bearer foreign' } });
  expect(forward.statusCode).toBe(200);
  expect(forward.json()).toEqual({ linked: false });
  expect((await api.inject({ url: '/v1/pm/links/project', headers: { authorization: 'Bearer foreign' } })).statusCode).toBe(404);
});

test('PM-05 actor without project access sees no link and cannot resolve the reverse mapping', async () => {
  await linkPlane('plane-uuid');
  const forward = await api.inject({ url: '/v1/pm/links?plane_project_id=plane-uuid', headers: { authorization: 'Bearer other' } });
  expect(forward.statusCode).toBe(200);
  expect(forward.json()).toEqual({ linked: false });
  expect((await api.inject({ url: '/v1/pm/links/project', headers: { authorization: 'Bearer other' } })).statusCode).toBe(403);
  expect((await api.inject({ url: '/v1/pm/links?plane_project_id=plane-uuid', headers: { authorization: 'Bearer limited' } })).json()).toMatchObject({ linked: true });
});

test('PM-06 duplicate plane_project_id is rejected by the unique constraint', async () => {
  await f.command({ kind: 'CreateProject', payload: { name: 'Second project', team_id: f.team.teamId, user_choice: 'new' } }, 'project-2');
  await linkPlane('plane-uuid', 'project');
  await expect(linkPlane('plane-uuid', 'project-2')).rejects.toMatchObject({ code: '23505' });
  expect((await f.db.query('SELECT count(*)::int AS n FROM project_projections WHERE tenant_id=$1 AND plane_project_id=$2', [f.actor.tenant, 'plane-uuid'])).rows[0]?.n).toBe(1);
});