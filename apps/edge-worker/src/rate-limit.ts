/**
 * Per-IP submission counter for `POST /submit`. It never blocks.
 *
 * CEO 2026-12-11: "Remove restriction on number of orders per IP or user.
 * Allow all. Flag as necessary." Many real customers share one public IP
 * (carrier CGNAT, office Wi-Fi) and an MB may enter several orders in one go;
 * any 4xx here is a lost order (QStash never buffers it). The old hard 429 (5
 * per 5 min, later 60 per 5 min) is gone.
 *
 * What is left: a count per IP per 5-minute window so heavy IPs show up in the
 * logs (short IP hash only). Orders typed in from one device are flagged in the
 * CRM (Typed in tag); repeats are flagged by the duplicate rules and cleared by
 * the hourly clean-up. Bot protection is the honeypot (handleSubmission 1a).
 */

export const RATE_LIMIT_WINDOW_SECONDS = 300; // 5 minutes

/** Above this count per IP per window the caller logs a warning. Never blocks. */
export const RATE_LIMIT_SOFT_LIMIT = 5;

export type RateLimitResult = 'allowed' | 'over_soft_limit';

export interface RateLimitDecision {
  result: RateLimitResult;
  /** Submissions already counted for this IP in the window, before this one. */
  count: number;
}

/** The subset of Cloudflare KVNamespace the limiter uses (lets tests pass a fake). */
export interface RateLimitStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/**
 * KV key for this IP in the current fixed window. The window is part of the key
 * (not only the TTL): re-putting a key restarts its TTL, so a single `rate:<ip>`
 * key on a busy shared IP never expired and counted every submit since the last
 * 5 quiet minutes, which could reach the ceiling at a normal pace.
 */
export function rateLimitKey(ip: string, nowMs: number): string {
  return `rate:${ip}:${Math.floor(nowMs / (RATE_LIMIT_WINDOW_SECONDS * 1000))}`;
}

export async function checkRateLimit(
  ip: string,
  store: RateLimitStore | undefined,
  nowMs: number = Date.now(),
): Promise<RateLimitDecision> {
  if (!store) return { result: 'allowed', count: 0 }; // KV not bound (local dev)
  const key = rateLimitKey(ip, nowMs);
  const current = await store.get(key);
  const parsed = current ? parseInt(current, 10) : 0;
  const count = Number.isFinite(parsed) ? parsed : 0;

  try {
    // Outlives its window a little; the next window uses a new key anyway.
    await store.put(key, String(count + 1), {
      expirationTtl: RATE_LIMIT_WINDOW_SECONDS * 2,
    });
  } catch (kvErr) {
    // KV write quota may be exhausted — non-fatal. The submission still
    // proceeds; only the log line is lost.
    console.error(`[rate-limit] KV put skipped: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`);
  }

  if (count >= RATE_LIMIT_SOFT_LIMIT) {
    return { result: 'over_soft_limit', count };
  }

  return { result: 'allowed', count };
}

/** Short, non-reversible IP tag for logs (first 12 hex chars of SHA-256). Never log the raw IP. */
export async function shortIpHash(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`yannis:ip:${ip}`));
  return Array.from(new Uint8Array(digest).slice(0, 6))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
