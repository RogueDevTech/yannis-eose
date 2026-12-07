import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Cron } from '@nestjs/schedule';
import {
  Exclusive,
  isJobRunningInProcess,
  runExclusive,
  setJobLockBackend,
  type JobLockBackend,
} from './run-exclusive';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** In-memory stand-in for the Postgres lock: one holder per name, shared by "processes". */
function fakeBackend() {
  const held = new Set<string>();
  const release = vi.fn();
  const backend: JobLockBackend = {
    tryAcquire: vi.fn(async (name: string) => {
      if (held.has(name)) return null;
      held.add(name);
      return {
        release: async () => {
          release(name);
          held.delete(name);
        },
      };
    }),
  };
  return { backend, held, release };
}

afterEach(() => setJobLockBackend(null));

describe('runExclusive', () => {
  it('minHoldMs keeps the cluster lock after a quick send-only run, so a late timer elsewhere skips', async () => {
    vi.useFakeTimers();
    try {
      const { backend, held, release } = fakeBackend();
      setJobLockBackend(backend);
      const send = vi.fn(async () => 'sent');
      expect(await runExclusive('slack', send, { minHoldMs: 45_000 })).toBe('sent');
      // Another process's timer fires a moment later: lock still held, no second send.
      expect(held.has('slack')).toBe(true);
      expect(isJobRunningInProcess('slack')).toBe(false);
      await vi.advanceTimersByTimeAsync(44_000);
      expect(release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(release).toHaveBeenCalledWith('slack');
      expect(held.has('slack')).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips a second run of the same job while the first is still running in this process', async () => {
    const gate = deferred();
    const fn = vi.fn(async () => {
      await gate.promise;
      return 'done';
    });

    const first = runExclusive('job-a', fn);
    const second = await runExclusive('job-a', fn);
    expect(second).toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(isJobRunningInProcess('job-a')).toBe(true);

    gate.resolve();
    await expect(first).resolves.toBe('done');
    expect(isJobRunningInProcess('job-a')).toBe(false);

    // Free again once the first run finished.
    await expect(runExclusive('job-a', fn)).resolves.toBe('done');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not block different job names', async () => {
    const gate = deferred();
    const slow = runExclusive('job-slow', () => gate.promise);
    await expect(runExclusive('job-other', async () => 1)).resolves.toBe(1);
    gate.resolve();
    await slow;
  });

  it('skips when the cluster lock is held by another process', async () => {
    const { backend, held } = fakeBackend();
    setJobLockBackend(backend);
    held.add('job-b'); // another replica holds it

    const fn = vi.fn(async () => 'ran');
    await expect(runExclusive('job-b', fn)).resolves.toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
    expect(isJobRunningInProcess('job-b')).toBe(false);
  });

  it('takes and releases the cluster lock around a successful run', async () => {
    const { backend, held, release } = fakeBackend();
    setJobLockBackend(backend);

    const fn = vi.fn(async () => {
      expect(held.has('job-c')).toBe(true);
      return 42;
    });
    await expect(runExclusive('job-c', fn)).resolves.toBe(42);
    expect(release).toHaveBeenCalledWith('job-c');
    expect(held.has('job-c')).toBe(false);
  });

  it('releases the lock and the in-process guard when the job throws', async () => {
    const { backend, held, release } = fakeBackend();
    setJobLockBackend(backend);

    await expect(
      runExclusive('job-d', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(release).toHaveBeenCalledWith('job-d');
    expect(held.has('job-d')).toBe(false);
    expect(isJobRunningInProcess('job-d')).toBe(false);

    await expect(runExclusive('job-d', async () => 'again')).resolves.toBe('again');
  });

  it('runs anyway (fail-open) when the lock backend errors', async () => {
    setJobLockBackend({ tryAcquire: vi.fn().mockRejectedValue(new Error('db down')) });
    const fn = vi.fn(async () => 'ran');
    await expect(runExclusive('job-e', fn)).resolves.toBe('ran');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('skips when the lock backend errors and onLockError is "skip"', async () => {
    setJobLockBackend({ tryAcquire: vi.fn().mockRejectedValue(new Error('db down')) });
    const fn = vi.fn(async () => 'ran');
    await expect(runExclusive('job-f', fn, { onLockError: 'skip' })).resolves.toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
    expect(isJobRunningInProcess('job-f')).toBe(false);
  });

  it('still runs the job if releasing the lock fails', async () => {
    setJobLockBackend({
      tryAcquire: async () => ({ release: () => Promise.reject(new Error('conn lost')) }),
    });
    await expect(runExclusive('job-g', async () => 'ok')).resolves.toBe('ok');
    expect(isJobRunningInProcess('job-g')).toBe(false);
  });
});

describe('@Exclusive', () => {
  class Svc {
    calls = 0;
    gate = deferred();

    @Cron('*/30 * * * * *')
    @Exclusive('svc-tick')
    async tick(): Promise<number> {
      this.calls++;
      await this.gate.promise;
      return this.calls;
    }

    @Exclusive('svc-tock')
    @Cron('0 * * * * *')
    async tock(): Promise<string> {
      return 'tock';
    }
  }

  it('keeps @Cron metadata whichever order the decorators are in', () => {
    const plain = Reflect.getMetadataKeys(
      (() => {
        class Ref {
          @Cron('0 * * * * *')
          m() {}
        }
        return Ref.prototype.m;
      })(),
    );
    expect(plain.length).toBeGreaterThan(0);
    for (const key of plain) {
      expect(Reflect.hasOwnMetadata(key, Svc.prototype.tick)).toBe(true);
      expect(Reflect.hasOwnMetadata(key, Svc.prototype.tock)).toBe(true);
    }
    expect(Svc.prototype.tick.name).toBe('tick');
  });

  it('binds `this` and guards overlapping calls', async () => {
    const svc = new Svc();
    const first = svc.tick();
    await expect(svc.tick()).resolves.toBeUndefined();
    svc.gate.resolve();
    await expect(first).resolves.toBe(1);
    expect(svc.calls).toBe(1);
    await expect(svc.tock()).resolves.toBe('tock');
  });
});
