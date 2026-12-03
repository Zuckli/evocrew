import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { digest, requireRule } from '@harness/domain';
import { FileState } from './file-state.js';
import type { CapabilityProfile } from './ports.js';
import type { JobAdapter, JobCheckpoints, JobObservation, JobState } from './jobs.js';

/**
 * Slurm job backend: `sbatch` / `sacct` / `scancel` with argv-only execution (never a shell),
 * whitelist argument guards, and a durable local ledger. Every value that reaches a command is
 * checked before the first spawn, so a rejected request causes zero external calls.
 */
export type SlurmSubmit = Parameters<JobAdapter['submit']>[0];
export interface SlurmSsh { host:string; user:string; port:number; keyPath:string }
export interface SlurmConfig {
  runner:'local' | 'ssh';
  /** Absolute root directory; job scripts are resolved (realpath) and must stay inside it. */
  scriptRoot:string;
  /** Absolute root directory for `--output` logs and `checkpoint-*.json` discovery. */
  outputRoot:string;
  /** Directory holding sbatch/sacct/scancel. Empty/undefined resolves them through PATH. */
  binDir?:string;
  /** Extra environment variables for the child process (e.g. SLURM_CONF, or FAKE_SLURM_DIR). */
  env?:Record<string,string>;
  timeoutMs?:number;
  maxOutputBytes?:number;
  /** How many independent sacct reads may confirm a stop before reporting stop_unconfirmed. */
  stopPollAttempts?:number;
  stopPollDelayMs?:number;
  dryRun?:boolean;
  ssh?:SlurmSsh;
  log?:(message:string)=>void;
}

const JOB_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const SCRIPT_PATH = /^[A-Za-z0-9._@+=\/-]+$/;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,299}$/;
const terminal = (state:JobState) => state === 'succeeded' || state === 'failed' || state === 'stopped';
const shellQuote = (value:string) => `'${value.replaceAll("'", "'\\''")}'`;
const sleep = (ms:number) => new Promise<void>(done => { setTimeout(done, ms); });

/** Pure Slurm state -> harness state table. Suffixes like `COMPLETED+` and `CANCELLED by 1000` are tolerated. */
export function mapSlurmState(raw:unknown):JobState {
  const token = String(raw ?? '').trim().split(/\s+/)[0] ?? '';
  const state = token.replace(/\+$/, '').toUpperCase();
  if (state === 'PENDING' || state === 'CONFIGURING' || state === 'REQUEUED' || state === 'REQUEUE_HOLD') return 'queued';
  if (state === 'RUNNING' || state === 'COMPLETING' || state === 'SUSPENDED' || state === 'RESIZING' || state === 'STAGE_OUT') return 'running';
  if (state === 'COMPLETED') return 'succeeded';
  if (state === 'FAILED' || state === 'CANCELLED' || state === 'TIMEOUT' || state === 'NODE_FAIL' || state === 'OUT_OF_MEMORY' || state === 'PREEMPTED' || state === 'BOOT_FAIL' || state === 'DEADLINE' || state === 'REVOKED') return 'failed';
  return 'unknown';
}

/** Parse `sacct --noheader --parsable2` output. Step rows (`123.batch`) are only used as a fallback. */
export function parseSacct(output:string):{jobId:string;state:JobState;rawState:string;exitCode:string} | null {
  const rows = output.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
  let fallback:{jobId:string;state:JobState;rawState:string;exitCode:string} | null = null;
  for (const row of rows) {
    const columns = row.split('|');
    const jobId = (columns[0] ?? '').trim();
    if (!jobId || columns.length < 2) continue;
    const rawState = (columns[1] ?? '').trim();
    const record = { jobId, state: mapSlurmState(rawState), rawState, exitCode: (columns[2] ?? '').trim() };
    if (/^\d+$/.test(jobId)) return record;
    fallback ??= record;
  }
  return fallback;
}

export function guardJobName(value:unknown):string {
  requireRule(typeof value === 'string' && JOB_NAME.test(value) && value !== '.' && value !== '..', 'job_name_invalid');
  return value;
}

/** Resolve a script path and prove it lives under the allowed root, including through symlinks. */
export async function guardScriptPath(value:unknown,root:string):Promise<string> {
  requireRule(typeof value === 'string' && value.length > 0 && value.length <= 4096, 'job_script_invalid');
  requireRule(SCRIPT_PATH.test(value) && isAbsolute(value), 'job_script_invalid');
  requireRule(typeof root === 'string' && root.length > 0 && isAbsolute(root), 'job_script_root_invalid');
  const rootPath = resolve(root);
  const candidate = resolve(value);
  requireRule(candidate === rootPath || candidate.startsWith(rootPath + sep), 'job_script_outside_root');
  const real = await realpath(candidate).catch(() => null);
  requireRule(real, 'job_script_unreadable');
  const realRoot = await realpath(rootPath).catch(() => rootPath);
  requireRule(real === realRoot || real.startsWith(realRoot + sep), 'job_script_outside_root');
  const info = await stat(real).catch(() => null);
  requireRule(info?.isFile(), 'job_script_invalid');
  return real;
}

const safeId = (value:string) => {
  requireRule(IDENTIFIER.test(value), 'job_identifier_invalid');
  return value;
};

const defaultJobName = (requestKey:string) => {
  const name = `job-${requestKey.replace(/[^A-Za-z0-9_.-]/g, '_')}`.slice(0, 64);
  return guardJobName(name);
};

export function slurmConfig(env:Record<string,string | undefined>):SlurmConfig {
  const runner = env.SLURM_RUNNER;
  requireRule(runner === 'ssh' || runner === 'local', 'SLURM_RUNNER must be ssh or local');
  const base:SlurmConfig = {
    runner,
    scriptRoot: env.SLURM_SCRIPT_ROOT ?? '',
    outputRoot: env.SLURM_OUTPUT_ROOT ?? '',
    timeoutMs: Number(env.SLURM_TIMEOUT_MS ?? 30000),
    maxOutputBytes: Number(env.SLURM_MAX_OUTPUT_BYTES ?? 65536),
    stopPollAttempts: Number(env.SLURM_STOP_POLL_ATTEMPTS ?? 3),
    stopPollDelayMs: Number(env.SLURM_STOP_POLL_DELAY_MS ?? 1000),
    dryRun: env.SLURM_DRY_RUN === '1',
  };
  if (env.SLURM_BIN_DIR) base.binDir = env.SLURM_BIN_DIR;
  // Extra variables the cluster CLI needs (SLURM_CONF, or FAKE_SLURM_DIR for the fake cluster)
  // are opt-in by name so the child environment stays hermetic by default.
  const passthrough = (env.SLURM_ENV_PASSTHROUGH ?? '').split(',').map(name => name.trim()).filter(name => name.length > 0);
  if (passthrough.length > 0) {
    base.env = {};
    for (const name of passthrough) {
      requireRule(/^[A-Z_][A-Z0-9_]*$/.test(name), 'slurm_env_invalid');
      base.env[name] = env[name] ?? '';
    }
  }
  if (runner === 'ssh') base.ssh = { host: env.SLURM_SSH_HOST ?? '', user: env.SLURM_SSH_USER ?? '', port: Number(env.SLURM_SSH_PORT ?? 22), keyPath: env.SLURM_SSH_KEY_PATH ?? '' };
  return base;
}

interface SlurmRecord { input:SlurmSubmit; hash:string; observation:JobObservation; jobName:string; script:string; outputDir:string }
interface SlurmState { jobs:SlurmRecord[]; stops:Record<string,{ jobId:string; state:'pending' | 'unconfirmed' | 'confirmed' }> }

export class SlurmJobAdapter implements JobAdapter {
  readonly profile:CapabilityProfile;
  readonly file:FileState<SlurmState>;
  readonly timeoutMs:number;
  readonly maxOutputBytes:number;
  readonly stopPollAttempts:number;
  readonly stopPollDelayMs:number;
  constructor(path:string,readonly config:SlurmConfig){
    this.profile = {
      backend:`slurm-${config.runner}`, version:'1', fixture:false, conditionalWrites:false, protectedPolicy:false,
      idempotency:{ atomic:false, scope:'durable local request ledger; sbatch acceptance is not idempotent on the cluster', retentionMs:0, parameterConflict:true },
      evidenceDate:'fake-cluster-only',
      unknownCapabilities:['remote_idempotency','resource_lease_authority','sacct_settlement_delay'],
    };
    requireRule(config.runner === 'local' || config.runner === 'ssh', 'slurm_runner_invalid');
    requireRule(typeof config.scriptRoot === 'string' && isAbsolute(config.scriptRoot) && !/[\0\r\n]/.test(config.scriptRoot), 'job_script_root_invalid');
    requireRule(typeof config.outputRoot === 'string' && isAbsolute(config.outputRoot) && !/[\0\r\n]/.test(config.outputRoot), 'job_output_root_invalid');
    if (config.binDir !== undefined) requireRule(isAbsolute(config.binDir) && !/[\0\r\n]/.test(config.binDir), 'slurm_bin_dir_invalid');
    for (const [name, value] of Object.entries(config.env ?? {})) requireRule(/^[A-Z_][A-Z0-9_]*$/.test(name) && typeof value === 'string' && !/[\0]/.test(value), 'slurm_env_invalid');
    this.timeoutMs = config.timeoutMs ?? 30000;
    this.maxOutputBytes = config.maxOutputBytes ?? 65536;
    this.stopPollAttempts = config.stopPollAttempts ?? 3;
    this.stopPollDelayMs = config.stopPollDelayMs ?? 1000;
    requireRule(Number.isSafeInteger(this.timeoutMs) && this.timeoutMs > 0 && this.timeoutMs <= 120000, 'job_timeout_invalid');
    requireRule(Number.isSafeInteger(this.maxOutputBytes) && this.maxOutputBytes >= 64 && this.maxOutputBytes <= 65536, 'job_output_limit_invalid');
    requireRule(Number.isSafeInteger(this.stopPollAttempts) && this.stopPollAttempts >= 1 && this.stopPollAttempts <= 10, 'slurm_stop_poll_invalid');
    requireRule(Number.isSafeInteger(this.stopPollDelayMs) && this.stopPollDelayMs >= 0 && this.stopPollDelayMs <= 60000, 'slurm_stop_poll_invalid');
    if (config.runner === 'ssh') {
      const ssh = config.ssh;
      requireRule(ssh && /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(ssh.host) && /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(ssh.user) && Number.isInteger(ssh.port) && ssh.port > 0 && ssh.port <= 65535 && isAbsolute(ssh.keyPath) && !/[\0\r\n]/.test(ssh.keyPath), 'slurm_ssh_config_invalid');
    }
    this.file = new FileState<SlurmState>(path, () => ({ jobs:[], stops:{} }));
  }

  /** argv-only execution: no shell is ever involved, so quoting bugs cannot become injection points. */
  private async exec(argv:string[]):Promise<{ code:number; stdout:string } | null> {
    const [program, ...args] = argv;
    requireRule(program, 'slurm_command_invalid');
    const bin = this.config.binDir ? join(this.config.binDir, program) : program;
    if (this.config.dryRun) {
      (this.config.log ?? console.log)(JSON.stringify({ slurm_dry_run:true, runner:this.config.runner, argv:[program, ...args] }));
      return null;
    }
    const ssh = this.config.ssh;
    const [file, spawnArgs]:[string, string[]] = this.config.runner === 'local'
      ? [bin, args]
      : ['ssh', ['-F','/dev/null','-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes','-p',String(ssh!.port),'-i',ssh!.keyPath,'--',`${ssh!.user}@${ssh!.host}`,[bin, ...args].map(shellQuote).join(' ')]];
    return new Promise(resolvePromise => {
      let output = '', bytes = 0, failed = false, done = false;
      const child = spawn(file, spawnArgs, { detached:true, stdio:['ignore','pipe','pipe'], env:{ PATH:process.env.PATH ?? '/usr/bin:/bin', LANG:'C.UTF-8', ...this.config.env } });
      const finish = (value:{ code:number; stdout:string } | null) => { if (!done) { done = true; clearTimeout(timer); resolvePromise(value); } };
      const kill = () => { failed = true; if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch {} finish(null); };
      const timer = setTimeout(kill, this.timeoutMs);
      child.stdout.on('data', (data:Buffer) => { bytes += data.length; if (bytes > this.maxOutputBytes) kill(); else output += data.toString('utf8'); });
      child.stderr.on('data', (data:Buffer) => { bytes += data.length; if (bytes > this.maxOutputBytes) kill(); });
      child.on('error', () => finish(null));
      child.on('close', code => finish(failed ? null : { code:code ?? -1, stdout:output }));
    });
  }

  private unknown(input:SlurmSubmit, jobId = ''):JobObservation {
    return { externalJobId:jobId, requestKey:input.requestKey, state:'unknown', lease:{ id:input.leaseId, state:'unknown' }, sourceRevision:1, observedAt:new Date().toISOString(), fixture:false };
  }

  private known(input:SlurmSubmit, jobId:string, state:JobState):JobObservation {
    const lease:JobObservation['lease']['state'] = state === 'unknown' ? 'unknown' : terminal(state) ? 'invalid' : 'valid';
    return { ...this.unknown(input, jobId), state, lease:{ id:input.leaseId, state:lease } };
  }

  private async save(input:SlurmSubmit, next:JobObservation | null):Promise<JobObservation> {
    return this.file.update(async state => {
      const stored = state.jobs.find(j => j.input.tenant === input.tenant && j.input.requestKey === input.requestKey);
      requireRule(stored, 'job_not_found');
      const old = stored.observation;
      let observed = next ?? this.unknown(input, old.externalJobId);
      if (old.externalJobId && observed.externalJobId !== old.externalJobId) {
        observed = { ...this.unknown(input, old.externalJobId) };
      } else if (terminal(old.state) && observed.state !== old.state) {
        // Terminal states are monotone for Slurm. A re-read that lands on a different terminal
        // state keeps the recorded one (CANCELLED first maps to failed, stop records stopped);
        // a re-read that is not terminal at all is a contradiction and degrades to unknown.
        observed = terminal(observed.state) ? { ...observed, state:old.state, lease:{ id:input.leaseId, state:'invalid' } } : { ...this.unknown(input, old.externalJobId) };
      }
      observed.sourceRevision = old.sourceRevision + (digest([observed.state, observed.externalJobId, observed.lease]) === digest([old.state, old.externalJobId, old.lease]) ? 0 : 1);
      stored.observation = observed;
      return structuredClone(observed);
    });
  }

  private async probe(input:SlurmSubmit, jobId:string):Promise<{ observation:JobObservation; rawState:string } | null> {
    if (!jobId) return null;
    const result = await this.exec(['sacct','-j',jobId,'--format=JobID,State,ExitCode','--noheader','--parsable2']);
    if (!result || result.code !== 0) return null;
    const parsed = parseSacct(result.stdout);
    if (!parsed) return null;
    const base = parsed.jobId.split('.')[0] ?? '';
    if (base !== jobId && parsed.jobId !== jobId) return null;
    return { observation:this.known(input, jobId, parsed.state), rawState:parsed.rawState };
  }

  private outputDirFor(jobName:string, input:SlurmSubmit):string {
    const suffix = digest([input.tenant, input.requestKey]).slice(7, 19);
    return join(this.config.outputRoot, `${jobName}-${suffix}`);
  }

  async submit(input:SlurmSubmit):Promise<JobObservation> {
    safeId(input.tenant); safeId(input.requestKey); safeId(input.leaseId);
    requireRule(typeof input.specDigest === 'string' && input.specDigest.length > 0 && JSON.stringify(input).length <= 32768, 'job_payload_invalid');
    const existing = (await this.file.read()).jobs.find(j => j.input.tenant === input.tenant && j.input.requestKey === input.requestKey);
    if (existing) {
      // Replays never re-validate the payload: the durable ledger is the authority once recorded.
      requireRule(existing.hash === digest(input), 'job_key_payload_conflict');
      return existing.observation;
    }
    const payload = input.payload ?? {};
    const jobName = payload.jobName === undefined ? defaultJobName(input.requestKey) : guardJobName(payload.jobName);
    const script = await guardScriptPath(payload.script, this.config.scriptRoot);
    const outputDir = this.outputDirFor(jobName, input);
    const reserved = await this.file.update(async state => {
      const old = state.jobs.find(j => j.input.tenant === input.tenant && j.input.requestKey === input.requestKey);
      if (old) {
        requireRule(old.hash === digest(input), 'job_key_payload_conflict');
        return { dispatch:false, observation:old.observation };
      }
      const observation = this.unknown(input);
      state.jobs.push({ input:structuredClone(input), hash:digest(input), observation, jobName, script, outputDir });
      return { dispatch:true, observation };
    });
    if (!reserved.dispatch) return reserved.observation;
    await mkdir(outputDir, { recursive:true, mode:0o700 });
    const result = await this.exec(['sbatch','--parsable',`--job-name=${jobName}`,`--output=${join(outputDir, 'slurm-%j.log')}`,`--error=${join(outputDir, 'slurm-%j.err')}`,script]);
    const jobId = (result?.stdout ?? '').trim().split(/\r?\n/)[0]?.split(';')[0]?.trim() ?? '';
    if (result?.code !== 0 || !/^\d+$/.test(jobId)) return this.save(input, null);
    return this.save(input, this.known(input, jobId, 'queued'));
  }

  async observe(input:Parameters<JobAdapter['observe']>[0]):Promise<JobObservation | null> {
    safeId(input.tenant); safeId(input.requestKey); if (input.externalJobId) safeId(input.externalJobId);
    const ledger = await this.file.read();
    const stored = ledger.jobs.find(j => j.input.tenant === input.tenant && j.input.requestKey === input.requestKey);
    if (!stored) return null;
    requireRule(!input.externalJobId || !stored.observation.externalJobId || input.externalJobId === stored.observation.externalJobId, 'job_target_mismatch');
    const jobId = input.externalJobId ?? stored.observation.externalJobId;
    const probe = await this.probe(stored.input, jobId);
    const observed = await this.save(stored.input, probe?.observation ?? null);
    if (!jobId) return observed;
    const stop = Object.values(ledger.stops).find(s => s.jobId === jobId);
    return stop?.state === 'unconfirmed' && !terminal(observed.state) ? { ...observed, stopUnconfirmed:true } : observed;
  }

  async stop(input:Parameters<JobAdapter['stop']>[0]):Promise<JobObservation> {
    safeId(input.tenant); safeId(input.requestKey); safeId(input.externalJobId);
    const reserved = await this.file.update(async state => {
      const job = state.jobs.find(j => j.input.tenant === input.tenant && j.observation.externalJobId === input.externalJobId);
      requireRule(job, 'job_not_found');
      const key = JSON.stringify([input.tenant, input.requestKey]);
      const sameKey = state.stops[key];
      if (sameKey) requireRule(sameKey.jobId === input.externalJobId, 'job_key_payload_conflict');
      const prior = Object.values(state.stops).find(s => s.jobId === input.externalJobId);
      if (prior) return { dispatch:false, job };
      if (terminal(job.observation.state)) { state.stops[key] = { jobId:input.externalJobId, state:'confirmed' }; return { dispatch:false, job }; }
      state.stops[key] = { jobId:input.externalJobId, state:'pending' };
      return { dispatch:true, job };
    });
    if (reserved.dispatch) {
      const ack = await this.exec(['scancel', input.externalJobId]);
      if (!ack || ack.code !== 0) return this.markStop(input.externalJobId, 'unconfirmed', await this.save(reserved.job.input, null));
    }
    let observed:JobObservation | null = null;
    for (let attempt = 0; attempt < this.stopPollAttempts; attempt++) {
      if (attempt > 0) await sleep(this.stopPollDelayMs);
      const probe = await this.probe(reserved.job.input, input.externalJobId);
      if (!probe) continue;
      if (terminal(probe.observation.state)) {
        // scancel terminates as CANCELLED (=failed in the raw table); record it as stopped only here.
        const state:JobState = probe.rawState.toUpperCase().startsWith('CANCELLED') ? 'stopped' : probe.observation.state;
        observed = await this.save(reserved.job.input, { ...probe.observation, state, lease:{ id:reserved.job.input.leaseId, state:'invalid' } });
        return this.markStop(input.externalJobId, 'confirmed', observed);
      }
      observed = await this.save(reserved.job.input, probe.observation);
    }
    // An acknowledged scancel is never proof of termination; only an independent sacct read is.
    return this.markStop(input.externalJobId, 'unconfirmed', observed ?? await this.save(reserved.job.input, null));
  }

  private async markStop(externalJobId:string, state:'confirmed' | 'unconfirmed', observation:JobObservation):Promise<JobObservation> {
    await this.file.update(async ledger => {
      const marker = Object.values(ledger.stops).find(s => s.jobId === externalJobId);
      requireRule(marker, 'job_not_found');
      marker.state = state;
    });
    return state === 'confirmed' ? observation : { ...observation, stopUnconfirmed:true };
  }

  async release(input:Parameters<JobAdapter['release']>[0]):Promise<JobObservation> {
    safeId(input.tenant); safeId(input.externalJobId); safeId(input.leaseId);
    const job = (await this.file.read()).jobs.find(j => j.input.tenant === input.tenant && j.observation.externalJobId === input.externalJobId);
    requireRule(job && job.input.leaseId === input.leaseId, 'lease_target_mismatch');
    const observed = (await this.observe({ tenant:input.tenant, requestKey:job.input.requestKey, externalJobId:input.externalJobId }))!;
    requireRule(terminal(observed.state) && observed.lease.state === 'invalid', 'release_not_confirmed');
    return observed;
  }

  async checkpoints(input:{ tenant:string; requestKey:string; externalJobId:string }):Promise<JobCheckpoints> {
    safeId(input.tenant); safeId(input.requestKey); safeId(input.externalJobId);
    const job = (await this.file.read()).jobs.find(j => j.input.tenant === input.tenant && j.input.requestKey === input.requestKey && j.observation.externalJobId === input.externalJobId);
    requireRule(job, 'job_not_found');
    const entries = await readdir(job.outputDir, { withFileTypes:true }).catch(() => null);
    if (!entries) return { status:'unknown' };
    const files = entries.filter(entry => entry.isFile() && /^checkpoint-[A-Za-z0-9_.-]*\.json$/.test(entry.name)).map(entry => entry.name).sort();
    if (files.length > 1000) return { status:'unknown' };
    const checkpoints:{ id:string; path:string; step?:number }[] = [];
    for (const name of files) {
      const path = join(job.outputDir, name);
      const text = await readFile(path, 'utf8').catch(() => null);
      if (text === null) continue;
      let parsed:Record<string, unknown> | null = null;
      try { const value:unknown = JSON.parse(text); parsed = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { parsed = null; }
      const id = typeof parsed?.id === 'string' && parsed.id ? parsed.id : basename(name, '.json');
      const stored = typeof parsed?.path === 'string' && parsed.path ? parsed.path : path;
      const step = typeof parsed?.step === 'number' && Number.isSafeInteger(parsed.step) ? parsed.step : undefined;
      checkpoints.push(step === undefined ? { id, path:stored } : { id, path:stored, step });
    }
    return { status:'confirmed', checkpoints };
  }
}