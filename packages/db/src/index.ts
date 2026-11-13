import pg, { type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from '@harness/domain';
export type { PoolClient } from 'pg';
export const id = (): string => randomUUID();
export type DbRow = Record<string, unknown>;
export function planeProjectIdOf(nativeRef: unknown): string | null {
  if (!nativeRef || typeof nativeRef !== 'object') return null;
  const value = (nativeRef as Record<string, unknown>).plane_project_id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}
export function schemaName(value: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) throw new Error('invalid schema identifier');
  return value;
}
export class Database {
  readonly pool: pg.Pool;
  readonly schema: string;
  constructor(url: string, schema = 'harness', max = 10, readonly migrationDirectory?:string) {
    this.schema = schemaName(schema);
    this.pool = new pg.Pool({ connectionString: url, max, options: `-c search_path=${this.schema},public` });
  }
  async transaction<T>(run: (tx: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { await c.query('BEGIN'); const result = await run(c); await c.query('COMMIT'); return result; }
    catch (error) { await c.query('ROLLBACK'); throw error; }
    finally { c.release(); }
  }
  async query<T extends QueryResultRow = DbRow>(sql: string, values: unknown[] = []): Promise<QueryResult<T>> { return this.pool.query<T>(sql, values); }
  /** Migrations are discovered from the migration directory; `target` stops at that version (0 = drop everything). */
  async migrate(direction: 'up' | 'down' = 'up', target?: number): Promise<void> {
    const directory=this.migrationDirectory?resolve(this.migrationDirectory):fileURLToPath(new URL('../migrations/',import.meta.url));
    const available=await discoverMigrations(directory);
    const latest=available[available.length-1]!;
    if(target!==undefined&&(!Number.isInteger(target)||target<0||target>latest))throw new Error('migration_target_invalid');
    await this.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`migrate:${this.schema}`]);
      await c.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
      await c.query(`SET LOCAL search_path TO "${this.schema}", public`);
      const exists = await c.query('SELECT to_regclass($1) AS name',[`${this.schema}.schema_migrations`]);
      const versions=exists.rows[0]?.name?(await c.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r=>Number(r.version)):[];
      const known=new Set(available);
      if(versions.some(v=>!known.has(v)))throw new Error('database_schema_newer_than_runtime');
      const sequence=direction==='up'?available.filter(v=>target===undefined||v<=target):[...available].reverse().filter(v=>target===undefined||v>target);
      for(const version of sequence) {
        if(direction==='up'&&versions.includes(version)||direction==='down'&&!versions.includes(version))continue;
        const name=`${String(version).padStart(3,'0')}_${direction}.sql`;
        await c.query(await readFile(resolve(directory,name),'utf8'));
      }
    });
  }
  async close(): Promise<void> { await this.pool.end(); }
}
async function discoverMigrations(directory: string): Promise<number[]> {
  const names=await readdir(directory);
  const up=new Set<number>(),down=new Set<number>();
  for(const name of names){const matched=/^(\d{3})_(up|down)\.sql$/.exec(name);if(!matched)continue;const version=Number(matched[1]);(matched[2]==='up'?up:down).add(version);}
  const versions=[...up].sort((a,b)=>a-b);
  if(!versions.length)throw new Error('no_migrations_discovered');
  versions.forEach((version,index)=>{if(version!==index+1)throw new Error('migration_version_gap');if(!down.has(version))throw new Error(`migration_pair_missing:${version}`);});
  if(down.size!==up.size)throw new Error('migration_pair_missing');
  return versions;
}
export async function lockScope(c: PoolClient, tenant: string, scope: string): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([tenant,scope])]);
}
const revisionTables = new Set(['members','bindings','attempts','commands','project_projections','logical_effects','job_handles','asset_transfers','approvals']);
export async function updateRevision(c: PoolClient, table: string, tenant: string, recordId: string, revision: number, data: DbRow, generation?:number): Promise<DbRow> {
  if (!revisionTables.has(table)) throw new Error('unsupported revision table');
  if(table==='bindings'&&(!Number.isSafeInteger(generation)||Number(generation)<1))throw new DomainError('binding_generation_required');
  const keys = Object.keys(data);
  if (!keys.length || keys.some(k => !/^[a-z_]+$/.test(k) || ['tenant_id','id','revision'].includes(k)||table==='bindings'&&k==='generation')) throw new Error('invalid update columns');
  const result = await c.query(`UPDATE ${table} SET ${keys.map((k,i) => `"${k}"=$${i+4}`).join(',')}, revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$3${table==='bindings'?` AND generation=$${keys.length+4}`:''} RETURNING *`,[tenant,recordId,revision,...keys.map(k=>data[k]),...(table==='bindings'?[generation]:[])]);
  if (result.rowCount !== 1) throw new DomainError('revision_conflict');
  return result.rows[0] as DbRow;
}
export interface Audit { tenant: string; actor: string; correlation: string }
/**
 * Recursively strips NUL bytes (`\u0000`) from strings, object keys, arrays, and plain objects.
 * PostgreSQL `text`/`jsonb` reject `\u0000` with SQLSTATE `22P05`; external PDF extracts or bash
 * stdout containing NUL bytes must never poison event batches or abort active worker leases.
 */
export function sanitizePgJson<T>(value: T): T {
  if (typeof value === 'string') {
    return (value.includes('\u0000') ? value.replace(/\u0000/g, '') : value) as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const clean = sanitizePgJson(item);
      if (clean !== item) changed = true;
      return clean;
    });
    return (changed ? next : value) as T;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const cleanKey = k.includes('\u0000') ? k.replace(/\u0000/g, '') : k;
        const cleanVal = sanitizePgJson(v);
        if (cleanKey !== k || cleanVal !== v) changed = true;
        out[cleanKey] = cleanVal;
      }
      return (changed ? out : value) as T;
    }
  }
  return value;
}
export async function appendOutbox(c: PoolClient, a: Audit, aggregate: string, revision: number, kind: string, payload: unknown): Promise<string> {
  const key=id(); await c.query('INSERT INTO outbox(tenant_id,id,aggregate_id,aggregate_revision,kind,payload,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[a.tenant,key,aggregate,revision,kind,sanitizePgJson(payload),a.actor,a.correlation]); return key;
}
export async function appendEvent(c: PoolClient, a: Audit, project: string, kind: string, data: unknown): Promise<string> {
  const result = await c.query('INSERT INTO project_events(tenant_id,project_id,kind,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING seq',[a.tenant,project,kind,sanitizePgJson(data),a.actor,a.correlation]); return String(result.rows[0]?.seq);
}
export async function claimOutbox(db: Database, owner: string, ttlMs = 30000): Promise<DbRow | null> {
  return db.transaction(async c => {
    const r = await c.query(`WITH ready AS (SELECT tenant_id,id FROM outbox WHERE (state='pending' OR state='claimed' AND claim_until<=clock_timestamp()) AND available_at<=clock_timestamp() AND (next_retry_at IS NULL OR next_retry_at<=clock_timestamp()) ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
      UPDATE outbox o SET state='claimed',claimed_by=$1,claim_until=clock_timestamp()+$2*interval '1 millisecond',claim_generation=o.claim_generation+1,attempt_count=o.attempt_count+1 FROM ready r WHERE o.tenant_id=r.tenant_id AND o.id=r.id RETURNING o.*`,[owner,ttlMs]);
    return r.rows[0] ?? null;
  });
}
export async function finishOutbox(db: Database, row: DbRow, owner: string, state: 'done' | 'unknown' | 'pending' | 'dead', error: string | null = null): Promise<void> {
  const r = await db.query(`UPDATE outbox SET state=$5,last_error=$6,next_retry_at=CASE WHEN $5='pending' THEN clock_timestamp()+LEAST(300000,power(2,LEAST(attempt_count,16))*100)*interval '1 millisecond' ELSE NULL END WHERE tenant_id=$1 AND id=$2 AND claimed_by=$3 AND claim_generation=$4 AND claim_until>clock_timestamp() AND state='claimed'`,[row.tenant_id,row.id,owner,row.claim_generation,state,error]);
  if (r.rowCount !== 1) throw new DomainError('outbox_claim_fenced');
}
export * from './member-names.js';
export * from './persona.js';

