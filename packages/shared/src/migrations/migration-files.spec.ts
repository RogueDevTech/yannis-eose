/**
 * Guards for packages/shared/drizzle/*.sql (applied in filename order by run-sql-migrations).
 *
 * - Every file is `NNNN_name.sql` with a number no other file uses. Two files
 *   sharing a number run in an order decided by the rest of the name, which is
 *   how parallel branches end up depending on each other by accident.
 * - `CONCURRENTLY` only in files marked `-- yannis:no-transaction`, since the
 *   runner wraps every other file in a transaction.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NO_TRANSACTION_MARKER,
  isLockConflict,
  isNoTransactionMigration,
  splitNoTransactionStatements,
} from './run-sql-migrations';

const DIR = path.resolve(__dirname, '../../drizzle');
const files = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();

/** Numbers already used twice before this guard existed. Never add to this list. */
const KNOWN_DUPLICATE_NUMBERS = [
  '0005', '0018', '0019', '0121', '0142', '0156', '0166', '0168', '0179', '0209',
  '0234', '0235', '0269', '0280', '0340', '0355',
];
/** Suffixed names from before the guard. */
const KNOWN_NONSTANDARD_NAMES = ['0005a_yannis_session_helpers.sql', '0168b_ensure_branch_team_settings.sql'];

describe('migration files', () => {
  it('are named NNNN_name.sql', () => {
    const bad = files.filter((f) => !/^\d{4}_[a-z0-9_]+\.sql$/.test(f) && !KNOWN_NONSTANDARD_NAMES.includes(f));
    expect(bad).toEqual([]);
  });

  it('never reuse a number', () => {
    const counts = new Map<string, number>();
    for (const f of files) {
      const n = f.slice(0, 4);
      counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    const dupes = [...counts].filter(([, c]) => c > 1).map(([n]) => n).sort();
    expect(dupes.filter((n) => !KNOWN_DUPLICATE_NUMBERS.includes(n)), 'Renumber the new migration').toEqual([]);
  });

  it('use CONCURRENTLY only in no-transaction files', () => {
    const bad = files.filter((f) => {
      const text = readFileSync(path.join(DIR, f), 'utf8');
      const code = text
        .split('\n')
        .filter((l) => !l.trim().startsWith('--'))
        .join('\n');
      return /\bCONCURRENTLY\b/i.test(code) && !isNoTransactionMigration(text);
    });
    expect(bad).toEqual([]);
  });
});

describe('splitNoTransactionStatements', () => {
  it('splits on line-ending semicolons and drops comments', () => {
    const text = `${NO_TRANSACTION_MARKER}
-- build without blocking writes
CREATE INDEX CONCURRENTLY IF NOT EXISTS a_idx ON a (x);
CREATE INDEX CONCURRENTLY IF NOT EXISTS b_idx
  ON b (y) WHERE deleted_at IS NULL;
`;
    expect(isNoTransactionMigration(text)).toBe(true);
    expect(splitNoTransactionStatements(text)).toEqual([
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS a_idx ON a (x)',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS b_idx\n  ON b (y) WHERE deleted_at IS NULL',
    ]);
  });

  it('refuses $$ bodies', () => {
    expect(() => splitNoTransactionStatements(`${NO_TRANSACTION_MARKER}\nDO $$ BEGIN END $$;`)).toThrow();
  });

  it('treats unmarked files as transactional', () => {
    expect(isNoTransactionMigration('CREATE TABLE t (id uuid);')).toBe(false);
  });
});

describe('isLockConflict', () => {
  it('matches lock timeout and deadlock, also when wrapped', () => {
    expect(isLockConflict({ code: '55P03' })).toBe(true);
    expect(isLockConflict({ code: '40P01' })).toBe(true);
    expect(isLockConflict(Object.assign(new Error('wrapped'), { cause: { code: '40P01' } }))).toBe(true);
  });
  it('does not retry real SQL errors', () => {
    expect(isLockConflict({ code: '42703' })).toBe(false);
    expect(isLockConflict(new Error('boom'))).toBe(false);
  });
});
