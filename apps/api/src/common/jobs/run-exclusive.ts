import 'reflect-metadata';
import { Logger } from '@nestjs/common';

/**
 * Single-runner guard for scheduled jobs (@Cron + dynamic SchedulerRegistry jobs).
 *
 * Two layers:
 *  1. In-process: a job that is still running in this process is never started
 *     again (slow tick overlapping the next one).
 *  2. Cluster-wide: a lock from the registered backend (Postgres session
 *     advisory lock, see job-lock.service.ts). If another process holds it
 *     (second replica, overlapping rolling deploy) this run is skipped.
 *
 * If the lock backend itself errors, the job RUNS by default (fail-open): we run
 * a single VM today, and a lock outage must never silently stop jobs. Pass
 * `{ onLockError: 'skip' }` for a job where a double run is worse than a missed run.
 *
 * With no backend registered (unit tests, scripts) only the in-process guard applies.
 */

export interface JobLockHandle {
  /** Release the lock. Must never throw. */
  release(): Promise<void>;
}

export interface JobLockBackend {
  /** Resolve a handle if acquired, null if someone else holds it. May throw on backend errors. */
  tryAcquire(name: string): Promise<JobLockHandle | null>;
}

export interface RunExclusiveOptions {
  /** What to do when the lock backend errors. Default 'run'. */
  onLockError?: 'run' | 'skip';
  /**
   * Keep the cluster lock at least this long after the run started (released in
   * the background, the caller is not held up). For jobs that only SEND things
   * (Slack, reminders, pushes): without it, a second process whose timer fires a
   * moment late takes the freed lock and sends the same message again.
   */
  minHoldMs?: number;
}

/** Hold for send-only jobs: covers timer skew between processes, below the 1-minute cron grain. */
export const SEND_JOB_MIN_HOLD_MS = 45_000;

const logger = new Logger('RunExclusive');
const runningInProcess = new Set<string>();
let backend: JobLockBackend | null = null;

export function setJobLockBackend(next: JobLockBackend | null): void {
  backend = next;
}

export function isJobRunningInProcess(name: string): boolean {
  return runningInProcess.has(name);
}

/**
 * Run `fn` only if no other run of job `name` is in flight (in this process or,
 * via the lock backend, anywhere else). Returns fn's result, or undefined when skipped.
 * Errors thrown by `fn` propagate after the lock is released.
 */
export async function runExclusive<T>(
  name: string,
  fn: () => Promise<T> | T,
  opts: RunExclusiveOptions = {},
): Promise<T | undefined> {
  if (runningInProcess.has(name)) {
    logger.debug(`job=${name} skipped: previous run still in progress in this process`);
    return undefined;
  }
  // Claim synchronously (before any await) so two calls in the same tick cannot both pass.
  runningInProcess.add(name);
  try {
    let handle: JobLockHandle | null = null;
    if (backend) {
      try {
        handle = await backend.tryAcquire(name);
        if (!handle) {
          logger.debug(`job=${name} skipped: lock held by another process`);
          return undefined;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (opts.onLockError === 'skip') {
          logger.warn(`job=${name} skipped: lock backend error (${msg})`);
          return undefined;
        }
        logger.warn(`job=${name} running without cluster lock: lock backend error (${msg})`);
      }
    }
    const startedAt = Date.now();
    try {
      return await fn();
    } finally {
      if (handle) {
        const remaining = (opts.minHoldMs ?? 0) - (Date.now() - startedAt);
        if (remaining > 0) {
          const held = handle;
          const timer = setTimeout(() => void held.release().catch(() => undefined), remaining);
          timer.unref?.();
        } else {
          await handle.release().catch(() => undefined);
        }
      }
    }
  } finally {
    runningInProcess.delete(name);
  }
}

/**
 * Method decorator: wraps the method in `runExclusive(name, ...)`.
 * Works above or below `@Cron` (scheduler metadata is copied to the wrapper).
 */
export function Exclusive(name: string, opts?: RunExclusiveOptions): MethodDecorator {
  return (_target, _key, descriptor: PropertyDescriptor) => {
    const original = descriptor.value as (...args: unknown[]) => unknown;
    if (typeof original !== 'function') {
      throw new Error(`@Exclusive('${name}') must decorate a method`);
    }
    const wrapped = function (this: unknown, ...args: unknown[]) {
      return runExclusive(name, () => original.apply(this, args) as Promise<unknown>, opts);
    };
    for (const key of Reflect.getMetadataKeys(original)) {
      Reflect.defineMetadata(key, Reflect.getMetadata(key, original), wrapped);
    }
    Object.defineProperty(wrapped, 'name', { value: original.name });
    descriptor.value = wrapped;
    return descriptor;
  };
}
