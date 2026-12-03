import type { Database } from '@harness/db';

export interface PlaneLink { project_id: string; plane_project_id: string }

const linkOf = (row: Record<string, unknown> | undefined): PlaneLink | null =>
  row && typeof row.plane_project_id === 'string' && row.plane_project_id.length > 0
    ? { project_id: String(row.id), plane_project_id: row.plane_project_id }
    : null;

/** Resolves a Plane project UUID to the Harness project within one tenant. Missing or unlinked rows are simply absent. */
export async function linkByPlaneProjectId(db: Database, tenant: string, planeProjectId: string): Promise<PlaneLink | null> {
  const row = (await db.query('SELECT id,plane_project_id FROM project_projections WHERE tenant_id=$1 AND plane_project_id=$2', [tenant, planeProjectId])).rows[0];
  return linkOf(row);
}

/** Resolves a Harness project to its Plane project UUID inside the same tenant; null when no mapping exists. */
export async function linkByProjectId(db: Database, tenant: string, projectId: string): Promise<PlaneLink | null> {
  const row = (await db.query('SELECT id,plane_project_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
  return linkOf(row);
}