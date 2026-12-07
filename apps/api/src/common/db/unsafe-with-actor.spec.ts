import { describe, expect, it, vi } from 'vitest';
import { assertUuids, unsafeWithActor, uuidListLiteral } from './unsafe-with-actor';

const ACTOR = { id: '00000000-0000-0000-0000-000000000002' };

/** Mimics postgres.js: one result per statement that sends rows, unwrapped when only one does. */
function fakePg(result: unknown) {
  return { unsafe: vi.fn().mockResolvedValue(result) };
}

describe('unsafeWithActor', () => {
  it('sets the actor transaction-local in the same query as the statement', async () => {
    const pg = fakePg([[{ set_config: ACTOR.id }], []]);
    await unsafeWithActor(pg as never, ACTOR, 'UPDATE t SET x = 1 RETURNING id');
    const sent = pg.unsafe.mock.calls[0]![0] as string;
    expect(sent).toContain(`set_config('yannis.current_user_id', '${ACTOR.id}', true);`);
    expect(sent).not.toContain(', false)');
    expect(sent.trim().endsWith('UPDATE t SET x = 1 RETURNING id')).toBe(true);
    expect(pg.unsafe.mock.calls[0]).toHaveLength(1); // no params = simple protocol
  });

  it('returns the RETURNING rows, not the set_config row', async () => {
    const rows = [{ id: 'a' }, { id: 'b' }];
    const pg = fakePg([[{ set_config: ACTOR.id }], rows]);
    await expect(unsafeWithActor(pg as never, ACTOR, 'INSERT ... RETURNING id')).resolves.toEqual(rows);
  });

  it('returns [] for a RETURNING statement that matched nothing', async () => {
    const pg = fakePg([[{ set_config: ACTOR.id }], []]);
    await expect(unsafeWithActor(pg as never, ACTOR, 'INSERT ... RETURNING id')).resolves.toEqual([]);
  });

  it('returns [] for a statement without RETURNING', async () => {
    const pg = fakePg([{ set_config: ACTOR.id }]);
    await expect(unsafeWithActor(pg as never, ACTOR, 'UPDATE t SET x = 1')).resolves.toEqual([]);
  });

  it('refuses a non-UUID actor before touching the database', async () => {
    const pg = fakePg([]);
    await expect(unsafeWithActor(pg as never, { id: "x', false); --" }, 'SELECT 1')).rejects.toThrow(/UUID/);
    expect(pg.unsafe).not.toHaveBeenCalled();
  });
});

describe('uuidListLiteral / assertUuids', () => {
  it('quotes a list of UUIDs', () => {
    expect(uuidListLiteral([ACTOR.id, '019a0000-0000-7000-8000-000000000001'], 'ids')).toBe(
      `'${ACTOR.id}', '019a0000-0000-7000-8000-000000000001'`,
    );
  });

  it('rejects anything that is not a strict UUID', () => {
    expect(() => uuidListLiteral(["1'); DROP TABLE orders; --"], 'ids')).toThrow(/ids is not a valid UUID/);
    expect(() => assertUuids([undefined], 'x')).toThrow();
    expect(() => assertUuids([`${ACTOR.id} `], 'x')).toThrow();
  });
});
