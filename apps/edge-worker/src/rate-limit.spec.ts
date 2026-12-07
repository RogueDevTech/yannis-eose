import { describe, expect, it, vi } from 'vitest';
import {
  checkRateLimit,
  shortIpHash,
  RATE_LIMIT_HARD_CEILING,
  RATE_LIMIT_SOFT_LIMIT,
  RATE_LIMIT_WINDOW_SECONDS,
  type RateLimitStore,
} from './rate-limit';

class FakeKV implements RateLimitStore {
  data = new Map<string, string>();
  lastTtl: number | undefined;
  failPuts = false;
  get(key: string): Promise<string | null> {
    return Promise.resolve(this.data.get(key) ?? null);
  }
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    if (this.failPuts) return Promise.reject(new Error('KV quota exhausted'));
    this.data.set(key, value);
    this.lastTtl = options?.expirationTtl;
    return Promise.resolve();
  }
}

async function submitTimes(kv: FakeKV, ip: string, n: number) {
  const results = [];
  for (let i = 0; i < n; i++) results.push((await checkRateLimit(ip, kv)).result);
  return results;
}

describe('checkRateLimit', () => {
  it('ceiling is far above the old 5-per-window hard block', () => {
    expect(RATE_LIMIT_SOFT_LIMIT).toBe(5);
    expect(RATE_LIMIT_HARD_CEILING).toBe(60);
  });

  it('allows when KV is not bound', async () => {
    expect(await checkRateLimit('1.2.3.4', undefined)).toEqual({ result: 'allowed', count: 0 });
  });

  it('allows under the soft limit and counts with the window TTL', async () => {
    const kv = new FakeKV();
    const results = await submitTimes(kv, '1.2.3.4', RATE_LIMIT_SOFT_LIMIT);
    expect(results.every((r) => r === 'allowed')).toBe(true);
    expect(kv.data.get('rate:1.2.3.4')).toBe(String(RATE_LIMIT_SOFT_LIMIT));
    expect(kv.lastTtl).toBe(RATE_LIMIT_WINDOW_SECONDS);
  });

  it('lets submissions over the soft limit through (shared NAT IP)', async () => {
    const kv = new FakeKV();
    await submitTimes(kv, '1.2.3.4', RATE_LIMIT_SOFT_LIMIT);
    // The 6th submit used to get a 429; now it goes through.
    expect(await checkRateLimit('1.2.3.4', kv)).toEqual({ result: 'over_soft_limit', count: RATE_LIMIT_SOFT_LIMIT });
    const rest = await submitTimes(kv, '1.2.3.4', RATE_LIMIT_HARD_CEILING - RATE_LIMIT_SOFT_LIMIT - 1);
    expect(rest.every((r) => r === 'over_soft_limit')).toBe(true);
  });

  it('blocks once the hard ceiling is reached, and does not keep writing', async () => {
    const kv = new FakeKV();
    await submitTimes(kv, '1.2.3.4', RATE_LIMIT_HARD_CEILING);
    const put = vi.spyOn(kv, 'put');
    expect(await checkRateLimit('1.2.3.4', kv)).toEqual({ result: 'blocked', count: RATE_LIMIT_HARD_CEILING });
    expect(put).not.toHaveBeenCalled();
  });

  it('counts each IP separately', async () => {
    const kv = new FakeKV();
    await submitTimes(kv, '1.1.1.1', RATE_LIMIT_HARD_CEILING);
    expect((await checkRateLimit('2.2.2.2', kv)).result).toBe('allowed');
  });

  it('still decides when the KV write fails (quota exhausted)', async () => {
    const kv = new FakeKV();
    kv.failPuts = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await checkRateLimit('1.2.3.4', kv)).result).toBe('allowed');
    err.mockRestore();
  });
});

describe('shortIpHash', () => {
  it('is a short stable hex tag that does not contain the IP', async () => {
    const a = await shortIpHash('102.89.1.2');
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(await shortIpHash('102.89.1.2')).toBe(a);
    expect(await shortIpHash('102.89.1.3')).not.toBe(a);
  });
});
