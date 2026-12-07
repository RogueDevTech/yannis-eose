/**
 * Per-IP submission rate limiter for `POST /submit`.
 *
 * Order Capture rule (CEO 2026-10-07, LOCKED): nothing may reject a submitted
 * order on the intake path. Many real customers share one public IP (mobile
 * carrier CGNAT, office / campus Wi-Fi), so the old hard 429 at 5 submissions
 * per 5 minutes turned real orders away, and a 4xx is never buffered by QStash.
 *
 * Now:
 *  - up to RATE_LIMIT_SOFT_LIMIT per window: allowed, nothing logged.
 *  - above the soft limit: still allowed, the caller logs a warning (short IP
 *    hash only) so heavy IPs stay visible.
 *  - at RATE_LIMIT_HARD_CEILING: blocked. Only extreme abuse reaches this.
 *
 * Bot protection is the honeypot (handleSubmission step 1a); repeat submits of
 * the same order are caught by the API's double-tap guard.
 */

export const RATE_LIMIT_WINDOW_SECONDS = 300; // 5 minutes

/** Above this count per IP per window we log, but never block. (Was the hard 429 limit.) */
export const RATE_LIMIT_SOFT_LIMIT = 5;

/**
 * Hard abuse ceiling: submissions per IP per 5-minute window before we block.
 *
 * 60 per 5 minutes is one submit every 5 seconds from a single IP, sustained
 * for 5 minutes. A real customer fills a multi-field form (name, phone, address,
 * state, offer) in well over a minute, so reaching 60 from one IP needs dozens
 * of customers on the same NAT exit submitting inside the same 5 minutes. That
 * is far above any carrier-NAT peak we see on one form set, while a scripted
 * flood (which the honeypot did not catch) still gets cut off within seconds.
 * Raise it, do not lower it: a false block is a lost order.
 */
export const RATE_LIMIT_HARD_CEILING = 60;

export type RateLimitResult = 'allowed' | 'over_soft_limit' | 'blocked';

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

  if (count >= RATE_LIMIT_HARD_CEILING) {
    return { result: 'blocked', count };
  }

  try {
    // Outlives its window a little; the next window uses a new key anyway.
    await store.put(key, String(count + 1), {
      expirationTtl: RATE_LIMIT_WINDOW_SECONDS * 2,
    });
  } catch (kvErr) {
    // KV write quota may be exhausted — non-fatal. The submission still
    // proceeds; rate limiting degrades to the API's own throttle layer.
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
