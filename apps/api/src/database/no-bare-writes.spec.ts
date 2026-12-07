/**
 * Pillar 4 guard: every write names its actor.
 *
 * The temporal audit trigger reads `yannis.current_user_id`, which only `withActor()` /
 * `withActorAndBranch()` (common/db/with-actor.ts) and `unsafeWithActor()`
 * (common/db/unsafe-with-actor.ts) set, transaction-local. Two patterns bypass that:
 *
 *   1. `this.db.insert(...)` / `.update(...)` / `.delete(...)` straight on the pool: the
 *      statement runs in its own auto-commit transaction with no actor, so the audit log
 *      says "System" for a user's change.
 *   2. Hand-rolled `set_config(...)`: easy to get wrong (`is_local = false` leaks the actor
 *      onto the pooled connection and stamps the next, unrelated write with it).
 *
 * Fix a failure by wrapping the write: `withActor(this.db, actor, (tx) => tx.insert(...))`,
 * with the caller's user, or `{ id: SYSTEM_ACTOR_ID }` for crons and webhooks.
 *
 * Static scan of apps/api/src (no DB), so it runs with the normal unit tests. It is a
 * tripwire for the two common patterns, not a proof: it does not see raw
 * `this.db.execute(sql`UPDATE ...`)`, `this.pg.unsafe(...)`, writes on a `tx` from a
 * bare `this.db.transaction(...)`, or writes through a local alias of the pool.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');

/** Files allowed to call set_config directly. */
const SET_CONFIG_ALLOWED: Record<string, string> = {
  'common/db/with-actor.ts': 'the helper itself',
  'common/db/unsafe-with-actor.ts': 'raw-SQL twin of withActor for simple-protocol writes (cart pull)',
  'common/interceptors/audit.interceptor.ts':
    'is_local=true on a single auto-commit SELECT: cannot leak, never attributes a write (withActor does)',
  'test/setup-integration.ts': 'integration test harness, SET LOCAL inside its own transaction',
};

/**
 * Tables whose bare `this.db` writes are allowed. Each has NO audit trigger, and is
 * written on a hot or public path where an extra transaction per write buys nothing.
 * Never add an audited table here: wrap the write instead.
 */
const BARE_WRITE_TABLES_ALLOWED: Record<string, string> = {
  authSessions: 'session store, touched on every authenticated request; the row is the session itself',
  notifications: 'per-user inbox rows, high volume',
  pushDeliveryLog: 'push delivery receipts, high volume',
  pushSubscriptions: 'browser push endpoints owned by the user, written by the push pipeline',
  campaignViews: 'public landing-page view/dwell telemetry (edge intake path)',
  formSubmitAttempts: 'public failed-submit beacon sink (edge intake path, must never reject)',
  crossFunnelAttempts: 'detection log written on order intake; must never slow or reject an order',
};

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

const files = listSourceFiles(SRC).map((full) => ({
  rel: relative(SRC, full).split(sep).join('/'),
  src: readFileSync(full, 'utf8'),
}));

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split('\n').length;
}

describe('no bare writes (Pillar 4: withActor on every write)', () => {
  it('scans the api sources', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some((f) => f.rel === 'common/db/with-actor.ts')).toBe(true);
  });

  it('has no hand-rolled set_config outside the actor helpers', () => {
    const offenders: string[] = [];
    for (const { rel, src } of files) {
      if (rel in SET_CONFIG_ALLOWED) continue;
      const re = /set_config\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) offenders.push(`${rel}:${lineOf(src, m.index)}`);
    }
    expect(offenders, 'Use withActor()/withActorAndBranch() instead of set_config').toEqual([]);
  });

  it('has no this.db.insert/update/delete outside withActor', () => {
    const offenders: string[] = [];
    for (const { rel, src } of files) {
      const re = /this\.db\s*\.\s*(insert|update|delete)\s*\(\s*([\w.]*)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const table = (m[2] ?? '').replace(/^schema\./, '');
        if (table in BARE_WRITE_TABLES_ALLOWED) continue;
        offenders.push(`${rel}:${lineOf(src, m.index)} ${m[1]}(${m[2]})`);
      }
    }
    expect(offenders, 'Wrap these writes in withActor(this.db, actor, (tx) => ...)').toEqual([]);
  });

  it('keeps every allowlisted table actually written somewhere (prune stale entries)', () => {
    const all = files.map((f) => f.src).join('\n');
    const stale = Object.keys(BARE_WRITE_TABLES_ALLOWED).filter(
      (t) => !new RegExp(`this\\.db\\s*\\.\\s*(insert|update|delete)\\s*\\(\\s*schema\\.${t}\\b`).test(all),
    );
    expect(stale).toEqual([]);
  });
});
