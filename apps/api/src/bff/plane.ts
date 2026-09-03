import { z } from 'zod';

/** Identity derived from a live Plane browser session. */
export interface PlaneIdentity {
  user_id: string;
  workspace_slug: string;
  projects: readonly string[];
  can_approve: boolean;
  role: 'user' | 'operator';
}

export interface PlaneSessionVerifier {
  /** Resolves the live identity or `null` when Plane says the session is not valid. Throws when Plane is unavailable. */
  verify(sessionId: string): Promise<PlaneIdentity | null>;
}

const idSchema = z.union([z.string().min(1), z.number().int().nonnegative()]);
const projectRefSchema = z.union([z.string().min(1), z.object({ id: idSchema }).passthrough()]);
const meSchema = z.object({
  id: idSchema,
  workspace_slug: z.string().min(1).optional(),
  workspace: z.object({ slug: z.string().min(1) }).passthrough().optional(),
  projects: z.array(projectRefSchema).optional(),
  can_approve: z.boolean().optional(),
  role: z.enum(['user', 'operator']).optional(),
}).passthrough();
const projectListSchema = z.union([
  z.object({ results: z.array(projectRefSchema) }).passthrough(),
  z.array(projectRefSchema),
]);
const workspaceMembershipSchema = z.object({
  slug: z.string().min(1).optional(),
  role: z.number().int().optional(),
  owner: idSchema.optional(),
}).passthrough();
const workspaceListSchema = z.union([
  z.array(workspaceMembershipSchema),
  z.object({ results: z.array(workspaceMembershipSchema) }).passthrough(),
]);
const workspaceMemberMeSchema = z.object({
  role: z.number().int().optional(),
}).passthrough();

const projectIds = (refs: readonly unknown[]): string[] => {
  const ids = refs.map(ref => (typeof ref === 'string' ? ref : String((ref as { id: string | number }).id)));
  const unique = [...new Set(ids)];
  if (unique.includes('*')) throw new Error('Plane returned a wildcard project scope');
  return unique;
};

/**
 * Plane CE workspace roles (see Plane `ROLE` constants):
 * Guest=5, Viewer=10, Member=15, Admin=20.
 * Members and above may confirm Agent Team plans / approvals in this harness.
 */
const PLANE_ROLE_MEMBER = 15;

const canApproveFromRole = (role: number | undefined, userId: string, ownerId: string | number | undefined): boolean => {
  if (ownerId !== undefined && String(ownerId) === userId) return true;
  return typeof role === 'number' && role >= PLANE_ROLE_MEMBER;
};

export class HttpPlaneSessionVerifier implements PlaneSessionVerifier {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 3000,
    /** Workspace slug for project-scope lookup; Plane CE does not return it from `/api/users/me/`. */
    private readonly workspaceSlug: string | null = null,
  ) {}

  private async get(path: string, sessionId: string): Promise<Response> {
    return this.fetchImpl(new URL(path, this.baseUrl), {
      headers: { cookie: `session-id=${sessionId}`, accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private async resolveCanApprove(sessionId: string, workspaceSlug: string, userId: string, explicit?: boolean): Promise<boolean> {
    if (explicit === true) return true;

    // Preferred: membership of the mapped workspace (`role` is authoritative on Plane CE).
    const meMember = await this.get(`/api/workspaces/${encodeURIComponent(workspaceSlug)}/workspace-members/me/`, sessionId);
    if (meMember.ok) {
      const parsed = workspaceMemberMeSchema.safeParse(await meMember.json());
      if (parsed.success && canApproveFromRole(parsed.data.role, userId, undefined)) return true;
    } else if (meMember.status === 401 || meMember.status === 403) {
      return false;
    }

    // Fallback: `/api/users/me/workspaces/` also carries `role` + `owner` (Plane CE 1.4.3).
    const workspaces = await this.get('/api/users/me/workspaces/', sessionId);
    if (workspaces.status === 401 || workspaces.status === 403) return false;
    if (!workspaces.ok) throw new Error(`plane_workspace_membership_failed:${workspaces.status}`);
    const parsed = workspaceListSchema.parse(await workspaces.json());
    const list = Array.isArray(parsed) ? parsed : parsed.results;
    const match = list.find(item => item.slug === workspaceSlug);
    return canApproveFromRole(match?.role, userId, match?.owner);
  }

  async verify(sessionId: string): Promise<PlaneIdentity | null> {
    if (!sessionId) return null;
    // Verified against Plane CE 1.4.3: there is no `/auth/me`; the session-cookie identity endpoint
    // is `/api/users/me/`, and project scope comes from `/api/workspaces/<slug>/projects/`.
    // `/api/users/me/` does **not** include `can_approve`; that flag is derived from workspace role.
    const response = await this.get('/api/users/me/', sessionId);
    if (response.status === 401 || response.status === 403 || response.status === 404) return null;
    if (!response.ok) throw new Error(`plane_session_check_failed:${response.status}`);
    const me = meSchema.parse(await response.json());
    const workspaceSlug = this.workspaceSlug ?? me.workspace_slug ?? me.workspace?.slug;
    if (!workspaceSlug) throw new Error('plane_identity_missing_workspace');
    let refs = me.projects;
    if (!refs) {
      const list = await this.get(`/api/workspaces/${encodeURIComponent(workspaceSlug)}/projects/`, sessionId);
      if (list.status === 401 || list.status === 403) return null;
      if (!list.ok) throw new Error(`plane_project_membership_failed:${list.status}`);
      const parsed = projectListSchema.parse(await list.json());
      refs = Array.isArray(parsed) ? parsed : parsed.results;
    }
    const userId = String(me.id);
    const canApprove = await this.resolveCanApprove(sessionId, workspaceSlug, userId, me.can_approve);
    return {
      user_id: userId,
      workspace_slug: workspaceSlug,
      projects: projectIds(refs),
      can_approve: canApprove,
      role: me.role === 'operator' ? 'operator' : 'user',
    };
  }
}
