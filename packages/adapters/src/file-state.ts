import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DomainError } from '@harness/domain';

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Development fixture persistence with stat-validated in-memory read cache and dead-PID lock recovery. */
export class FileState<T> {
  readonly path: string;
  private tail: Promise<void> = Promise.resolve();
  private cache: { sig: string; value: T } | null = null;

  constructor(path: string, readonly initial: () => T) {
    this.path = resolve(path);
  }

  private sigOf(st: { mtimeMs: number; size: number; ino: number }): string {
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  }

  async read(): Promise<T> {
    try {
      const st = await stat(this.path);
      const sig = this.sigOf(st);
      if (this.cache && this.cache.sig === sig) {
        return this.cache.value;
      }
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as T;
      this.cache = { sig, value: parsed };
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cache = null;
        return this.initial();
      }
      throw error;
    }
  }

  private async acquireLock(lockPath: string): Promise<Awaited<ReturnType<typeof open>>> {
    // The fixture is a multi-MB JSON rewritten wholesale under one lock file. With api/harness/worker
    // writing concurrently a ~600ms window is too short: a healthy holder is reported as
    // `fixture_state_locked`, which settles the command `outcome_unknown` and permanently poisons
    // deterministic reconcile keys. Wait up to ~30s instead — real holders release in well under a second.
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        return await open(lockPath, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try {
          const raw = await readFile(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { pid?: unknown };
          if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {
          /* lock file may be mid-write or just unlinked; retry */
        }
        if (attempt < 149) {
          await delay(Math.min(20 + attempt * 6, 250));
        }
      }
    }
    throw new DomainError('fixture_state_locked');
  }

  async update<R>(run: (data: T) => Promise<R>): Promise<R> {
    const prior = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(r => {
      release = r;
    });
    await prior;
    let lock: Awaited<ReturnType<typeof open>> | null = null;
    const lockPath = this.path + '.lock';
    const temp = this.path + `.tmp-${randomUUID()}`;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      lock = await this.acquireLock(lockPath);
      await lock.writeFile(JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
      await lock.sync();

      // Clone cached value when file signature is unchanged so we avoid re-parsing multi-MB JSON on disk,
      // while ensuring thrown callbacks never mutate the live read cache.
      let state: T;
      try {
        const st = await stat(this.path);
        const sig = this.sigOf(st);
        if (this.cache && this.cache.sig === sig) {
          state = structuredClone(this.cache.value);
        } else {
          state = JSON.parse(await readFile(this.path, 'utf8')) as T;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') state = this.initial();
        else throw err;
      }

      const result = await run(state);
      const serialized = JSON.stringify(state);
      const h = await open(temp, 'wx', 0o600);
      try {
        await h.writeFile(serialized);
        await h.sync();
      } finally {
        await h.close();
      }
      await rename(temp, this.path);
      try {
        const stAfter = await stat(this.path);
        this.cache = { sig: this.sigOf(stAfter), value: state };
      } catch {
        this.cache = null;
      }
      return result;
    } finally {
      await unlink(temp).catch(() => {});
      if (lock) {
        await lock.close();
        await unlink(lockPath).catch(() => {});
      }
      release();
    }
  }
}
