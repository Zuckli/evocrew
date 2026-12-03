/**
 * Real-cluster smoke test for the Slurm adapter (`npm run smoke:slurm`).
 *
 * Without SLURM_SSH_HOST (or without a local `sbatch`) this prints an `unverified` receipt and
 * exits 2 -- that is the expected result on CI and on developer machines, because "no cluster"
 * must never be reported as success. With a cluster configured it submits a 5 second job,
 * watches sacct until a terminal state, cancels whatever is still running, and prints the real
 * receipt. Exit codes: 0 verified, 1 job failed, 2 unverified.
 *
 * SSH mode assumption: SLURM_SCRIPT_ROOT is visible both locally and on the cluster (shared
 * mount), otherwise the cluster cannot read the generated script.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlurmJobAdapter, slurmConfig, type SlurmConfig } from '../packages/adapters/src/slurm.js';
import type { JobObservation } from '../packages/adapters/src/jobs.js';

const env = process.env;
const sleep = (ms:number) => new Promise<void>(done => { setTimeout(done, ms); });
const emit = (value:Record<string,unknown>) => process.stdout.write(`${JSON.stringify(value)}\n`);
const unverified = (reason:string, detail:Record<string,unknown> = {}):never => {
  emit({ status:'unverified', reason, checked_at:new Date().toISOString(), ...detail });
  process.exit(2);
};
const terminal = (state:string) => state === 'succeeded' || state === 'failed' || state === 'stopped';

async function main():Promise<void> {
  const host = env.SLURM_SSH_HOST?.trim() ?? '';
  const runner:'local' | 'ssh' = host ? 'ssh' : 'local';
  if (host && (!env.SLURM_SSH_USER?.trim() || !env.SLURM_SSH_KEY_PATH?.trim())) {
    unverified('ssh_config_incomplete', { runner, missing:['SLURM_SSH_USER', 'SLURM_SSH_KEY_PATH'].filter(key => !env[key]) });
  }
  if (!host) {
    const probe = spawnSync(env.SLURM_BIN_DIR ? join(env.SLURM_BIN_DIR, 'sbatch') : 'sbatch', ['--version'], { encoding:'utf8' });
    if (probe.error || probe.status !== 0) {
      unverified('slurm_cli_missing', { runner, detail:'set SLURM_SSH_HOST for a remote cluster, or put sbatch on PATH' });
    }
  }

  const work = await mkdtemp(join(tmpdir(), 'harness-slurm-smoke-'));
  const scriptRoot = env.SLURM_SCRIPT_ROOT?.trim() || join(work, 'scripts');
  const outputRoot = env.SLURM_OUTPUT_ROOT?.trim() || join(work, 'outputs');
  const script = join(scriptRoot, `slurm-smoke-${Date.now()}.sh`);
  const requestKey = `smoke-${randomUUID()}`;
  const jobName = `smoke-${randomUUID().slice(0, 8)}`;
  const cleanupScript = async () => {
    if (env.SLURM_SCRIPT_ROOT?.trim()) await rm(script, { force:true }).catch(() => {});
    else await rm(work, { recursive:true, force:true }).catch(() => {});
  };

  try {
    await mkdir(scriptRoot, { recursive:true });
    await mkdir(outputRoot, { recursive:true });
    await writeFile(script, '#!/bin/sh\nsleep 5\n', { mode:0o700 });
    await chmod(script, 0o700);

    const config:SlurmConfig = slurmConfig({ ...env, SLURM_RUNNER:runner, SLURM_SCRIPT_ROOT:scriptRoot, SLURM_OUTPUT_ROOT:outputRoot });
    // Local verification of the smoke path itself runs against scripts/fake-slurm.
    if (env.FAKE_SLURM_DIR?.trim()) config.env = { ...config.env, FAKE_SLURM_DIR:env.FAKE_SLURM_DIR.trim() };
    const jobs = new SlurmJobAdapter(env.SLURM_SMOKE_LEDGER?.trim() || join(work, 'ledger.json'), config);
    const submission = { tenant:'smoke', requestKey, specDigest:'sha256:smoke', leaseId:`lease-${jobName}`, payload:{ script, jobName } };
    const submitted = await jobs.submit(submission);
    if (!submitted.externalJobId || submitted.state === 'unknown') {
      await cleanupScript();
      unverified('submit_not_confirmed', { runner, job_name:jobName, submitted });
    }

    let observed:JobObservation = submitted;
    const deadline = Date.now() + Number(env.SLURM_SMOKE_TIMEOUT_MS ?? 120000);
    const interval = Number(env.SLURM_SMOKE_INTERVAL_MS ?? 3000);
    while (Date.now() < deadline && !terminal(observed.state)) {
      await sleep(interval);
      const next = await jobs.observe({ tenant:'smoke', requestKey, externalJobId:submitted.externalJobId });
      if (!next) break;
      observed = next;
    }

    if (!terminal(observed.state)) {
      // Never leave a stray job behind, but the cancel itself cannot make this run verified.
      const stopped = await jobs.stop({ tenant:'smoke', externalJobId:submitted.externalJobId, requestKey:`${requestKey}-cleanup` }).catch(() => null);
      await cleanupScript();
      unverified('terminal_not_observed', { runner, job_name:jobName, job_id:submitted.externalJobId, observed, cleanup:stopped });
    }

    await cleanupScript();
    emit({
      status: observed.state === 'succeeded' ? 'verified' : 'failed',
      runner,
      job_name:jobName,
      job_id:submitted.externalJobId,
      submitted_at:submitted.observedAt,
      final_state:observed.state,
      observed_at:observed.observedAt,
      source_revision:observed.sourceRevision,
      lease_state:observed.lease.state,
      script,
      output_root:outputRoot,
    });
    process.exit(observed.state === 'succeeded' ? 0 : 1);
  } catch (error) {
    await cleanupScript();
    unverified('adapter_error', { runner, job_name:jobName, error:(error as Error).message });
  }
}

await main();