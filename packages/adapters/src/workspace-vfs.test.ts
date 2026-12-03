import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ProjectWorkspaceVfs } from './workspace-vfs.js';

let root = '';
let vfs: ProjectWorkspaceVfs;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-vfs-test-'));
  vfs = new ProjectWorkspaceVfs(root);
});

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test('VFS initializes rev-1, materializes attachments into inputs/, isolates CoW attempt layers, commits deliverables, and fences stale attempts', async () => {
  const mat = await vfs.materializeProjectInputs({
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    projectName: 'Q4 营收分析',
    description: '读取附件 CSV 并生成汇总报告与图表脚本。',
    attachments: [
      { asset_id: 'asset-1', name: 'sales_q4.csv', bytes: Buffer.from('region,amount\nCN,1200\nUS,950\n') },
    ],
  });
  expect(mat.revision).toBe(2);

  // Parallel attempts get isolated CoW layers pinned to rev-2
  const layerA = await vfs.mountAttemptLayer({
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    attemptId: 'attempt-a',
    workitemId: 'wi-clean',
  });
  const layerB = await vfs.mountAttemptLayer({
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    attemptId: 'attempt-b',
    workitemId: 'wi-zombie',
  });

  expect(await readFile(join(layerA.layerPath, 'inputs', 'sales_q4.csv'), 'utf8')).toContain('CN,1200');
  expect(await readFile(join(layerA.layerPath, 'PROJECT_BRIEF.md'), 'utf8')).toContain('Q4 营收分析');

  // Worker A writes deliverable; Worker B writes conflicting file
  await writeFile(join(layerA.layerPath, 'summary_report.md'), '# Q4 Summary\nTotal: 2150\n', 'utf8');
  await writeFile(join(layerB.layerPath, 'zombie.txt'), 'should never land in VFS', 'utf8');

  // Layer B does not see Layer A's file
  const diffA = await vfs.diffAttemptLayer('attempt-a');
  expect(diffA.added.map(f => f.rel_path)).toEqual(['summary_report.md']);

  // Fence Layer B -> commit rejected
  await vfs.fenceAttemptLayer('attempt-b');
  await expect(
    vfs.commitAttemptDeliverables({
      tenantId: 'tenant-a',
      projectId: 'proj-1',
      attemptId: 'attempt-b',
      workitemId: 'wi-zombie',
    }),
  ).rejects.toThrow('vfs_attempt_layer_fenced');

  // Leader accepts Layer A -> commits to rev-3
  const committed = await vfs.commitAttemptDeliverables({
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    attemptId: 'attempt-a',
    workitemId: 'wi-clean',
  });
  expect(committed.revision).toBe(3);
  expect(committed.deliverables).toHaveLength(1);
  expect(committed.deliverables[0]?.vfs_path).toBe('deliverables/wi-clean/summary_report.md');

  // Subsequent dependent attempt C sees both inputs/ and upstream deliverable!
  const layerC = await vfs.mountAttemptLayer({
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    attemptId: 'attempt-c',
    workitemId: 'wi-downstream',
  });
  expect(layerC.meta.base_revision).toBe(3);
  expect(await readFile(join(layerC.layerPath, 'deliverables', 'wi-clean', 'summary_report.md'), 'utf8')).toContain('Total: 2150');
  expect(await readFile(join(layerC.layerPath, 'summary_report.md'), 'utf8')).toContain('Total: 2150');
});

test('VFS writes deliverables/* in place without Russian-doll nesting and detects concurrent write conflicts', async () => {
  await vfs.ensureProjectInitialized({ tenantId: 'tenant-a', projectId: 'proj-2', projectName: '合流项目' });

  // Upstream T1 writes deliverables/00-main.md
  const layer1 = await vfs.mountAttemptLayer({ tenantId: 'tenant-a', projectId: 'proj-2', attemptId: 'att-1', workitemId: 't1' });
  await writeFile(join(layer1.layerPath, 'deliverables', '00-main.md'), '# Baseline v1\n', 'utf8');
  const c1 = await vfs.commitAttemptDeliverables({ tenantId: 'tenant-a', projectId: 'proj-2', attemptId: 'att-1', workitemId: 't1' });
  expect(c1.deliverables[0]?.vfs_path).toBe('deliverables/t1/00-main.md');

  // Downstream T1b mounts rev-2, sees deliverables/00-main.md directly, and upgrades it in place
  const layer2 = await vfs.mountAttemptLayer({ tenantId: 'tenant-a', projectId: 'proj-2', attemptId: 'att-2', workitemId: 't1b' });
  const staleConcurrentLayer = await vfs.mountAttemptLayer({ tenantId: 'tenant-a', projectId: 'proj-2', attemptId: 'att-stale', workitemId: 't1c' });
  expect(await readFile(join(layer2.layerPath, 'deliverables', '00-main.md'), 'utf8')).toBe('# Baseline v1\n');

  await writeFile(join(layer2.layerPath, 'deliverables', '00-main.md'), '# Baseline v2 (upgraded)\n', 'utf8');
  const c2 = await vfs.commitAttemptDeliverables({ tenantId: 'tenant-a', projectId: 'proj-2', attemptId: 'att-2', workitemId: 't1b' });
  expect(c2.deliverables[0]?.vfs_path).toBe('deliverables/t1b/00-main.md');

  // Reader on rev-3 sees upgraded v2 in place at deliverables/00-main.md
  const layer3 = await vfs.mountAttemptLayer({ tenantId: 'tenant-a', projectId: 'proj-2', attemptId: 'att-3', workitemId: 't11' });
  expect(await readFile(join(layer3.layerPath, 'deliverables', '00-main.md'), 'utf8')).toBe('# Baseline v2 (upgraded)\n');

  // Stale concurrent layer (pinned at rev-2) modifying the same file fails with vfs_concurrent_write_conflict
  await writeFile(join(staleConcurrentLayer.layerPath, 'deliverables', '00-main.md'), '# Conflicting edit\n', 'utf8');
  await expect(
    vfs.commitAttemptDeliverables({ tenantId: 'tenant-a', projectId: 'proj-2', attemptId: 'att-stale', workitemId: 't1c' }),
  ).rejects.toThrow('vfs_concurrent_write_conflict');
});
