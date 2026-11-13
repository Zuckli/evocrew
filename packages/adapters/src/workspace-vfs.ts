import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { DomainError, requireRule } from '@harness/domain';

const execFileAsync = promisify(execFile);

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'controlled-agent', '.pi', '.work_tmp']);
const IGNORED_FILES = new Set(['.DS_Store']);

export interface VfsFileSnapshot {
  readonly rel_path: string;
  readonly sha256: string;
  readonly byte_length: number;
}

export interface ProjectVfsRevision {
  readonly revision: number;
  readonly reason: string;
  readonly workitem_id: string | null;
  readonly source_attempt_id: string | null;
  readonly created_at: string;
  readonly files: Record<string, VfsFileSnapshot>;
}

export interface ProjectVfsManifest {
  readonly schema_version: 1;
  readonly tenant_id: string;
  readonly project_id: string;
  readonly current_revision: number;
  readonly revisions: Record<string, ProjectVfsRevision>;
}

export interface AttemptLayerMeta {
  readonly schema_version: 1;
  readonly tenant_id: string;
  readonly project_id: string;
  readonly attempt_id: string;
  readonly workitem_id: string;
  readonly base_revision: number;
  readonly base_files: Record<string, VfsFileSnapshot>;
  readonly mounted_at: string;
  readonly cow_strategy: 'apfs_clone' | 'fs_copy';
  fenced: boolean;
  committed_at: string | null;
  committed_revision: number | null;
}

export interface LayerDiff {
  readonly base_revision: number;
  readonly added: VfsFileSnapshot[];
  readonly modified: VfsFileSnapshot[];
  readonly deleted: string[];
}

export interface MaterializeInputFile {
  readonly asset_id?: string;
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface CommittedDeliverable {
  readonly rel_path: string;
  readonly vfs_path: string;
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly byte_length: number;
}

function assertSafeSegment(value: string, code: string): string {
  requireRule(typeof value === 'string' && SAFE_ID.test(value) && !value.includes('..'), code);
  return value;
}

function sanitizeFileName(name: string): string {
  const base = name.trim().replace(/[\\/]+/g, '_').replace(/^\.+/, '');
  const cleaned = base.replace(/[^\p{L}\p{N}._ -]+/gu, '_').trim();
  return cleaned.slice(0, 120) || 'attachment.bin';
}

function sanitizeTeamAssetRelPath(name: string): string {
  const norm = name.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (norm && !norm.includes('..') && /^[A-Za-z0-9._/-]{1,160}$/.test(norm)) {
    return norm;
  }
  return sanitizeFileName(name);
}

function sha256Bytes(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function stripDeliverablesArchivePrefix(relPath: string, safeWorkitem: string): string {
  const ownPrefix = `deliverables/${safeWorkitem}/`;
  if (relPath.startsWith(ownPrefix)) return relPath.slice(ownPrefix.length);
  const nestedDeliverables = /^deliverables\/[^/]+\/deliverables\/(.+)$/.exec(relPath);
  if (nestedDeliverables?.[1]) return nestedDeliverables[1];
  if (relPath.startsWith('deliverables/')) return relPath.slice('deliverables/'.length);
  return relPath;
}

async function cloneDirectoryCow(sourceDir: string, targetDir: string): Promise<'apfs_clone' | 'fs_copy'> {
  await mkdir(dirname(targetDir), { recursive: true });
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('/bin/cp', ['-cR', sourceDir, targetDir]);
      return 'apfs_clone';
    } catch {
      await rm(targetDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  await cp(sourceDir, targetDir, { recursive: true, errorOnExist: false, force: true });
  return 'fs_copy';
}

async function scanDirectoryFiles(rootDir: string): Promise<Record<string, VfsFileSnapshot>> {
  const result: Record<string, VfsFileSnapshot> = {};
  const walk = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(join(current, entry.name));
        continue;
      }
      if (!entry.isFile() || IGNORED_FILES.has(entry.name)) continue;
      const fullPath = join(current, entry.name);
      const rel = relative(rootDir, fullPath).split(sep).join(posix.sep);
      const bytes = await readFile(fullPath);
      result[rel] = { rel_path: rel, sha256: sha256Bytes(bytes), byte_length: bytes.byteLength };
    }
  };
  await walk(rootDir);
  return result;
}

async function writeJsonAtomic(targetPath: string, data: unknown): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${randomUUID()}`;
  await writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
  await rename(tempPath, targetPath);
}

/**
 * Single-host Project VFS + Per-Attempt CoW Write Layer (`docs/ideas/2026-11-13-team-project-sandbox-workspace.md` §6).
 *
 * - Project truth lives under `<root>/vfs/<tenant>/<projectId>/rev-<n>/` (immutable once published).
 * - Each execution attempt works inside an isolated CoW clone `<root>/layers/<attemptId>/`.
 * - Only Leader acceptance commits deliverable files into `rev-<n+1>/deliverables/<workitemId>/`; fenced attempts cannot commit.
 */
export class ProjectWorkspaceVfs {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private projectRoot(tenantId: string, projectId: string): string {
    return join(
      this.root,
      'vfs',
      assertSafeSegment(tenantId, 'vfs_tenant_invalid'),
      assertSafeSegment(projectId, 'vfs_project_invalid'),
    );
  }

  private manifestPath(tenantId: string, projectId: string): string {
    return join(this.projectRoot(tenantId, projectId), 'manifest.json');
  }

  revisionPath(tenantId: string, projectId: string, revision: number): string {
    requireRule(Number.isSafeInteger(revision) && revision >= 1, 'vfs_revision_invalid');
    return join(this.projectRoot(tenantId, projectId), `rev-${revision}`);
  }

  layerPath(attemptId: string): string {
    return join(this.root, 'layers', assertSafeSegment(attemptId, 'vfs_attempt_invalid'));
  }

  private layerMetaPath(attemptId: string): string {
    return join(this.root, 'layers', `${assertSafeSegment(attemptId, 'vfs_attempt_invalid')}.meta.json`);
  }

  async readManifest(tenantId: string, projectId: string): Promise<ProjectVfsManifest | null> {
    try {
      const raw = await readFile(this.manifestPath(tenantId, projectId), 'utf8');
      return JSON.parse(raw) as ProjectVfsManifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * Initializes `rev-1` for a project if it does not exist yet.
   */
  async ensureProjectInitialized(input: {
    tenantId: string;
    projectId: string;
    projectName?: string;
    description?: string;
    teamAssets?: readonly MaterializeInputFile[];
  }): Promise<ProjectVfsManifest> {
    const existing = await this.readManifest(input.tenantId, input.projectId);
    if (existing) return existing;

    const rev1 = this.revisionPath(input.tenantId, input.projectId, 1);
    await mkdir(join(rev1, 'inputs'), { recursive: true });
    await mkdir(join(rev1, 'deliverables'), { recursive: true });
    await mkdir(join(rev1, 'team-assets'), { recursive: true });

    const brief = [
      `# ${input.projectName?.trim() || input.projectId}`,
      '',
      `- Project ID: \`${input.projectId}\``,
      `- Tenant: \`${input.tenantId}\``,
      '',
      '## 项目描述',
      '',
      input.description?.trim() || '（暂无项目描述）',
      '',
    ].join('\n');
    await writeFile(join(rev1, 'PROJECT_BRIEF.md'), brief, 'utf8');

    for (const asset of input.teamAssets ?? []) {
      const rel = sanitizeTeamAssetRelPath(asset.name);
      const dest = join(rev1, 'team-assets', ...rel.split('/'));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, asset.bytes);
    }

    const files = await scanDirectoryFiles(rev1);
    const createdAt = new Date().toISOString();
    const manifest: ProjectVfsManifest = {
      schema_version: 1,
      tenant_id: input.tenantId,
      project_id: input.projectId,
      current_revision: 1,
      revisions: {
        '1': {
          revision: 1,
          reason: 'init',
          workitem_id: null,
          source_attempt_id: null,
          created_at: createdAt,
          files,
        },
      },
    };
    await writeJsonAtomic(this.manifestPath(input.tenantId, input.projectId), manifest);
    return manifest;
  }

  /**
   * Materializes updated project brief and verified attachments into `inputs/` as a new VFS revision.
   */
  async materializeProjectInputs(input: {
    tenantId: string;
    projectId: string;
    projectName?: string;
    description?: string;
    attachments: readonly MaterializeInputFile[];
    teamAssets?: readonly MaterializeInputFile[];
  }): Promise<{ manifest: ProjectVfsManifest; revision: number; path: string }> {
    const base = await this.ensureProjectInitialized({
      tenantId: input.tenantId,
      projectId: input.projectId,
      ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.teamAssets !== undefined ? { teamAssets: input.teamAssets } : {}),
    });
    const nextRev = base.current_revision + 1;
    const prevDir = this.revisionPath(input.tenantId, input.projectId, base.current_revision);
    const nextDir = this.revisionPath(input.tenantId, input.projectId, nextRev);
    await rm(nextDir, { recursive: true, force: true }).catch(() => {});
    await cloneDirectoryCow(prevDir, nextDir);

    if (input.projectName !== undefined || input.description !== undefined) {
      const brief = [
        `# ${input.projectName?.trim() || input.projectId}`,
        '',
        `- Project ID: \`${input.projectId}\``,
        `- Tenant: \`${input.tenantId}\``,
        `- VFS Revision: \`${nextRev}\``,
        '',
        '## 项目描述',
        '',
        input.description?.trim() || '（暂无项目描述）',
        '',
      ].join('\n');
      await writeFile(join(nextDir, 'PROJECT_BRIEF.md'), brief, 'utf8');
    }

    await mkdir(join(nextDir, 'inputs'), { recursive: true });
    const usedNames = new Set<string>();
    for (const file of input.attachments) {
      let safeName = sanitizeFileName(file.name);
      if (usedNames.has(safeName) && file.asset_id) {
        safeName = `${file.asset_id.slice(0, 8)}_${safeName}`;
      }
      usedNames.add(safeName);
      await writeFile(join(nextDir, 'inputs', safeName), file.bytes);
    }

    if (input.teamAssets?.length) {
      await mkdir(join(nextDir, 'team-assets'), { recursive: true });
      for (const file of input.teamAssets) {
        const rel = sanitizeTeamAssetRelPath(file.name);
        const dest = join(nextDir, 'team-assets', ...rel.split('/'));
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, file.bytes);
      }
    }

    const files = await scanDirectoryFiles(nextDir);
    const updated: ProjectVfsManifest = {
      ...base,
      current_revision: nextRev,
      revisions: {
        ...base.revisions,
        [String(nextRev)]: {
          revision: nextRev,
          reason: 'materialize_inputs',
          workitem_id: null,
          source_attempt_id: null,
          created_at: new Date().toISOString(),
          files,
        },
      },
    };
    await writeJsonAtomic(this.manifestPath(input.tenantId, input.projectId), updated);
    return { manifest: updated, revision: nextRev, path: nextDir };
  }

  /**
   * Mounts an isolated CoW write layer pinned to a specific VFS revision for one execution attempt.
   * When `seedFromAttemptId` is specified (e.g. same-worker retry preserving intermediate research/drafts),
   * non-protected added/modified files from the prior attempt's write layer are copied into the new layer
   * on top of the latest VFS baseline (`inputs/`, `deliverables/` from upstream, `PROJECT_BRIEF.md` stay authoritative).
   */
  async mountAttemptLayer(input: {
    tenantId: string;
    projectId: string;
    attemptId: string;
    workitemId: string;
    pinnedRevision?: number;
    seedFromAttemptId?: string;
  }): Promise<{ layerPath: string; meta: AttemptLayerMeta; carriedOverFiles?: string[] }> {
    const existingMeta = await this.readLayerMeta(input.attemptId);
    const layerDir = this.layerPath(input.attemptId);
    if (existingMeta) {
      requireRule(!existingMeta.fenced, 'vfs_attempt_layer_fenced');
      return { layerPath: layerDir, meta: existingMeta };
    }

    const manifest = await this.ensureProjectInitialized({ tenantId: input.tenantId, projectId: input.projectId });
    const rev = input.pinnedRevision ?? manifest.current_revision;
    const revInfo = manifest.revisions[String(rev)];
    requireRule(Boolean(revInfo), 'vfs_revision_not_found');

    const sourceDir = this.revisionPath(input.tenantId, input.projectId, rev);
    await rm(layerDir, { recursive: true, force: true }).catch(() => {});
    const strategy = await cloneDirectoryCow(sourceDir, layerDir);

    const carriedOverFiles: string[] = [];
    if (input.seedFromAttemptId && input.seedFromAttemptId !== input.attemptId) {
      const seedMeta = await this.readLayerMeta(input.seedFromAttemptId).catch(() => null);
      if (seedMeta && seedMeta.tenant_id === input.tenantId && seedMeta.project_id === input.projectId) {
        const seedDiff = await this.diffAttemptLayer(input.seedFromAttemptId).catch(() => null);
        if (seedDiff) {
          const seedDir = this.layerPath(input.seedFromAttemptId);
          for (const item of [...seedDiff.added, ...seedDiff.modified]) {
            if (
              item.rel_path === 'PROJECT_BRIEF.md' ||
              item.rel_path.startsWith('inputs/') ||
              item.rel_path.startsWith('team-assets/')
            ) {
              continue;
            }
            const srcFile = join(seedDir, ...item.rel_path.split('/'));
            const st = await lstat(srcFile).catch(() => null);
            if (!st || !st.isFile() || st.isSymbolicLink()) continue;
            const destFile = join(layerDir, ...item.rel_path.split('/'));
            await mkdir(dirname(destFile), { recursive: true });
            await cp(srcFile, destFile, { force: true });
            carriedOverFiles.push(item.rel_path);
          }
        }
      }
    }

    const meta: AttemptLayerMeta = {
      schema_version: 1,
      tenant_id: input.tenantId,
      project_id: input.projectId,
      attempt_id: input.attemptId,
      workitem_id: input.workitemId,
      base_revision: rev,
      base_files: revInfo!.files,
      mounted_at: new Date().toISOString(),
      cow_strategy: strategy,
      fenced: false,
      committed_at: null,
      committed_revision: null,
    };
    await writeJsonAtomic(this.layerMetaPath(input.attemptId), meta);
    return {
      layerPath: layerDir,
      meta,
      ...(carriedOverFiles.length ? { carriedOverFiles } : {}),
    };
  }

  async readLayerMeta(attemptId: string): Promise<AttemptLayerMeta | null> {
    try {
      const raw = await readFile(this.layerMetaPath(attemptId), 'utf8');
      return JSON.parse(raw) as AttemptLayerMeta;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * Computes exact added/modified/deleted files in an attempt's write layer relative to its pinned VFS revision.
   */
  async diffAttemptLayer(attemptId: string): Promise<LayerDiff> {
    const meta = await this.readLayerMeta(attemptId);
    if (!meta) throw new DomainError('vfs_attempt_layer_not_found');
    const currentFiles = await scanDirectoryFiles(this.layerPath(attemptId));
    const added: VfsFileSnapshot[] = [];
    const modified: VfsFileSnapshot[] = [];
    const deleted: string[] = [];

    for (const [relPath, snap] of Object.entries(currentFiles)) {
      const base = meta.base_files[relPath];
      if (!base) added.push(snap);
      else if (base.sha256 !== snap.sha256 || base.byte_length !== snap.byte_length) modified.push(snap);
    }
    for (const relPath of Object.keys(meta.base_files)) {
      if (!(relPath in currentFiles)) deleted.push(relPath);
    }
    added.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
    modified.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
    deleted.sort();
    return { base_revision: meta.base_revision, added, modified, deleted };
  }

  /**
   * Fences a stale/superseded attempt write layer so late commits can never pollute the project VFS.
   */
  async fenceAttemptLayer(attemptId: string): Promise<void> {
    const meta = await this.readLayerMeta(attemptId);
    if (!meta) return;
    meta.fenced = true;
    await writeJsonAtomic(this.layerMetaPath(attemptId), meta);
  }

  /**
   * Commits accepted deliverable files from an attempt write layer into a new project VFS revision.
   * Only Leader acceptance invokes this; `inputs/` and `PROJECT_BRIEF.md` from base cannot be overwritten by workers.
   */
  async commitAttemptDeliverables(input: {
    tenantId: string;
    projectId: string;
    attemptId: string;
    workitemId: string;
    selectedPaths?: readonly string[];
  }): Promise<{ revision: number; deliverables: CommittedDeliverable[] }> {
    const meta = await this.readLayerMeta(input.attemptId);
    if (!meta) throw new DomainError('vfs_attempt_layer_not_found');
    requireRule(!meta.fenced, 'vfs_attempt_layer_fenced');
    requireRule(meta.tenant_id === input.tenantId && meta.project_id === input.projectId, 'vfs_attempt_project_mismatch');

    const manifest = await this.readManifest(input.tenantId, input.projectId);
    requireRule(Boolean(manifest), 'vfs_project_not_initialized');

    if (meta.committed_revision !== null) {
      const revDir = this.revisionPath(input.tenantId, input.projectId, meta.committed_revision);
      const delivDir = join(revDir, 'deliverables', sanitizeFileName(input.workitemId));
      const scanned = await scanDirectoryFiles(delivDir);
      const deliverables: CommittedDeliverable[] = [];
      for (const snap of Object.values(scanned)) {
        const bytes = await readFile(join(delivDir, snap.rel_path));
        deliverables.push({
          rel_path: snap.rel_path,
          vfs_path: posix.join('deliverables', sanitizeFileName(input.workitemId), snap.rel_path),
          name: posix.basename(snap.rel_path),
          bytes,
          sha256: snap.sha256,
          byte_length: snap.byte_length,
        });
      }
      return { revision: meta.committed_revision, deliverables };
    }

    const diff = await this.diffAttemptLayer(input.attemptId);
    const candidates = [...diff.added, ...diff.modified].filter(
      f => f.rel_path !== 'PROJECT_BRIEF.md' && !f.rel_path.startsWith('inputs/') && !f.rel_path.startsWith('team-assets/'),
    );
    const selectedSet = input.selectedPaths?.length
      ? new Set(input.selectedPaths.map(p => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')))
      : null;
    const matched = selectedSet
      ? candidates.filter(f => selectedSet.has(f.rel_path) || selectedSet.has(posix.basename(f.rel_path)))
      : candidates;
    const toCommit = selectedSet && matched.length > 0 ? matched : candidates;

    // Optimistic concurrency check: reject if another attempt modified the same authoritative path since base_revision
    if (meta.base_revision < manifest!.current_revision) {
      const latestFiles = manifest!.revisions[String(manifest!.current_revision)]?.files ?? {};
      for (const item of toCommit) {
        const baseSnap = meta.base_files[item.rel_path];
        const latestSnap = latestFiles[item.rel_path];
        if ((baseSnap?.sha256 ?? null) !== (latestSnap?.sha256 ?? null) && latestSnap?.sha256 !== item.sha256) {
          throw new DomainError('vfs_concurrent_write_conflict');
        }
      }
    }

    const nextRev = manifest!.current_revision + 1;
    const prevDir = this.revisionPath(input.tenantId, input.projectId, manifest!.current_revision);
    const nextDir = this.revisionPath(input.tenantId, input.projectId, nextRev);
    await rm(nextDir, { recursive: true, force: true }).catch(() => {});
    await cloneDirectoryCow(prevDir, nextDir);

    const layerDir = this.layerPath(input.attemptId);
    const safeWorkitem = sanitizeFileName(input.workitemId);
    const deliverables: CommittedDeliverable[] = [];

    for (const item of toCommit) {
      const srcPath = join(layerDir, ...item.rel_path.split('/'));
      const stat = await lstat(srcPath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const bytes = await readFile(srcPath);
      const innerRel = stripDeliverablesArchivePrefix(item.rel_path, safeWorkitem);
      const vfsRel = posix.join('deliverables', safeWorkitem, innerRel);
      const destPath = join(nextDir, ...vfsRel.split('/'));
      await mkdir(dirname(destPath), { recursive: true });
      await writeFile(destPath, bytes);
      // Always write through at the exact authoritative relative path so shared contracts (`shared/*`),
      // declared `deliverables/<file>` paths, and in-place revisions (`T11b` updating `11-main-report.md`) land in place.
      if (item.rel_path !== vfsRel) {
        const directDest = join(nextDir, ...item.rel_path.split('/'));
        await mkdir(dirname(directDest), { recursive: true });
        await writeFile(directDest, bytes);
      }
      deliverables.push({
        rel_path: item.rel_path,
        vfs_path: vfsRel,
        name: posix.basename(innerRel),
        bytes,
        sha256: sha256Bytes(bytes),
        byte_length: bytes.byteLength,
      });
    }

    const files = await scanDirectoryFiles(nextDir);
    const updatedManifest: ProjectVfsManifest = {
      ...manifest!,
      current_revision: nextRev,
      revisions: {
        ...manifest!.revisions,
        [String(nextRev)]: {
          revision: nextRev,
          reason: 'commit_deliverables',
          workitem_id: input.workitemId,
          source_attempt_id: input.attemptId,
          created_at: new Date().toISOString(),
          files,
        },
      },
    };
    await writeJsonAtomic(this.manifestPath(input.tenantId, input.projectId), updatedManifest);

    meta.committed_at = new Date().toISOString();
    meta.committed_revision = nextRev;
    await writeJsonAtomic(this.layerMetaPath(input.attemptId), meta);

    return { revision: nextRev, deliverables };
  }
}
