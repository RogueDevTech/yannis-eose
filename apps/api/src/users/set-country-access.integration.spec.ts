/**
 * UsersService.setCountryAccess: country access only, in the header's company
 * (owner 2026-12-19: SUPPORT gives media buyers their countries).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { getPgClient, getDb, closeConnections } from '../test/setup-integration';
import { createTestBranch, createTestUser } from '../test/factories/order.factory';
import { UsersService } from './users.service';
import { db as schema } from '@yannis/shared';
import type { AuthService } from '../auth/auth.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { PermissionsService } from '../permissions/permissions.service';
import type { EventsService } from '../events/events.service';
import type { UserBundleCacheService } from '../auth/user-bundle-cache.service';
import type { BranchTeamsService } from '../branches/branch-teams.service';
import type { CacheService } from '../common/cache/cache.service';
import type { SessionUser } from '../common/decorators/current-user.decorator';

// TEST_DATABASE_URL only, never DATABASE_URL: setCountryAccess saves inside
// its own transaction (withActor), whose COMMIT also commits this spec's outer
// BEGIN, so the ROLLBACK below does not undo the rows. Run it on a throwaway
// database, never the shared dev one.
const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'];

describe.skipIf(SKIP_IF_NO_DB)('UsersService.setCountryAccess', () => {
  const pgClient = getPgClient();
  const db = getDb();

  const service = new UsersService(
    db as any,
    {} as unknown as AuthService,
    {} as unknown as NotificationsService,
    {} as unknown as PermissionsService,
    { emitToUser: () => undefined } as unknown as EventsService,
    { invalidate: async () => undefined } as unknown as UserBundleCacheService,
    {} as unknown as BranchTeamsService,
    { delPattern: async () => undefined } as unknown as CacheService,
  );

  beforeEach(async () => {
    await pgClient`BEGIN`;
  });
  afterEach(async () => {
    await pgClient`ROLLBACK`;
  });
  afterAll(async () => {
    await closeConnections();
  });

  async function company(codes: Array<{ code: string; active?: boolean }>) {
    const { id: branchId, groupId } = await createTestBranch(db);
    for (const c of codes) {
      await db.insert(schema.currencies).values({
        groupId, code: c.code, symbol: c.code, countryName: `Country ${c.code}`, active: c.active ?? true,
      });
    }
    return { branchId, groupId };
  }

  async function mbIn(branchId: string) {
    const mb = await createTestUser(db, { role: 'MEDIA_BUYER' });
    await db.insert(schema.userBranches).values({ userId: mb.id, branchId, isPrimary: true });
    return mb.id;
  }

  async function actor(activeGroupId: string | null): Promise<SessionUser> {
    const u = await createTestUser(db, { role: 'SUPPORT' as never });
    return { id: u.id, role: 'SUPPORT', activeGroupId } as unknown as SessionUser;
  }

  async function grants(userId: string, groupId?: string) {
    const rows = await db
      .select({ code: schema.userCountries.currencyCode, groupId: schema.userCountries.groupId })
      .from(schema.userCountries)
      .where(groupId
        ? and(eq(schema.userCountries.userId, userId), eq(schema.userCountries.groupId, groupId))
        : eq(schema.userCountries.userId, userId));
    return rows.map((r) => r.code).sort();
  }

  it('replaces the user\'s countries in the header company only', async () => {
    const a = await company([{ code: 'NGN' }, { code: 'KES' }, { code: 'ZMW' }]);
    const b = await company([{ code: 'NGN' }, { code: 'GHS' }]);
    const userId = await mbIn(a.branchId);
    await db.insert(schema.userBranches).values({ userId, branchId: b.branchId, isPrimary: false });
    await db.insert(schema.userCountries).values([
      { userId, groupId: a.groupId, currencyCode: 'NGN' },
      { userId, groupId: b.groupId, currencyCode: 'GHS' },
    ]);

    const res = await service.setCountryAccess({ userId, currencyCodes: ['kes', 'ZMW', 'NGN'] }, await actor(a.groupId));
    expect(res.currencyCodes.sort()).toEqual(['KES', 'NGN', 'ZMW']);
    expect(await grants(userId, a.groupId)).toEqual(['KES', 'NGN', 'ZMW']);
    // The other company is untouched.
    expect(await grants(userId, b.groupId)).toEqual(['GHS']);
  });

  it('empty list = base country (NGN) only, like the full editor', async () => {
    const a = await company([{ code: 'NGN' }, { code: 'KES' }]);
    const userId = await mbIn(a.branchId);
    await service.setCountryAccess({ userId, currencyCodes: [] }, await actor(a.groupId));
    expect(await grants(userId, a.groupId)).toEqual(['NGN']);
  });

  it('refuses with no company in the header, a user outside the company, or a country the company does not sell in', async () => {
    const a = await company([{ code: 'NGN' }, { code: 'KES' }, { code: 'TZS', active: false }]);
    const other = await company([{ code: 'NGN' }]);
    const userId = await mbIn(a.branchId);
    const outsider = await mbIn(other.branchId);

    await expect(service.setCountryAccess({ userId, currencyCodes: ['KES'] }, await actor(null)))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(service.setCountryAccess({ userId: outsider, currencyCodes: ['NGN'] }, await actor(a.groupId)))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(service.setCountryAccess({ userId, currencyCodes: ['TZS'] }, await actor(a.groupId)))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await grants(userId)).toEqual([]);
  });
});
