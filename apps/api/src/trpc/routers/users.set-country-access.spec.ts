import { describe, it, expect, vi, beforeEach } from 'vitest';
import { usersRouter, setUsersService, setUsersSessionStore } from './users.router';
import type { UsersService } from '../../users/users.service';
import type { SessionStoreService } from '../../auth/session-store.service';
import type { TrpcContext } from '../context';

const setCountryAccess = vi.fn(async () => ({ companyName: '2B21', currencyCodes: ['NGN', 'KES'] }));
const update = vi.fn(async () => ({}));
const refreshUserCountryMemberships = vi.fn(async () => 1);
setUsersService({ setCountryAccess, update } as unknown as UsersService);
setUsersSessionStore({ refreshUserCountryMemberships } as unknown as SessionStoreService);

const TARGET = '019e40f5-ed9d-786f-aee5-60d38b814a34';

function ctx(user: Record<string, unknown>): TrpcContext {
  return {
    user: {
      id: '00000000-0000-0000-0000-0000000000aa',
      email: 'u@yannis.test',
      name: 'Test',
      logisticsLocationId: null,
      permissions: [],
      currentBranchId: null,
      mirroredBy: null,
      mirrorSessionId: null,
      activeGroupId: '019ef6a6-49ee-76f8-86c8-60b69c9d24b1',
      ...user,
    },
    req: {} as TrpcContext['req'],
    res: {} as TrpcContext['res'],
    sessionToken: null,
    currentBranchId: null,
    effectiveBranchIds: null,
    activeGroupId: '019ef6a6-49ee-76f8-86c8-60b69c9d24b1',
  } as unknown as TrpcContext;
}

describe('users.setCountryAccess: the one write SUPPORT may make', () => {
  beforeEach(() => {
    setCountryAccess.mockClear();
    update.mockClear();
    refreshUserCountryMemberships.mockClear();
  });

  it('lets SUPPORT set a user\'s countries and refreshes their sessions', async () => {
    const caller = usersRouter.createCaller(ctx({ role: 'SUPPORT' }));
    await expect(caller.setCountryAccess({ userId: TARGET, currencyCodes: ['NGN', 'KES'] })).resolves.toEqual({
      companyName: '2B21',
      currencyCodes: ['NGN', 'KES'],
    });
    expect(setCountryAccess).toHaveBeenCalledOnce();
    expect(refreshUserCountryMemberships).toHaveBeenCalledWith(TARGET);
  });

  it('keeps every other user write refused for SUPPORT (full update)', async () => {
    const caller = usersRouter.createCaller(ctx({ role: 'SUPPORT' }));
    await expect(
      caller.update({ userId: TARGET, currencyCodes: ['NGN'] } as Parameters<typeof caller.update>[0]),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses while mirroring, even for an admin', async () => {
    const caller = usersRouter.createCaller(
      ctx({ role: 'MEDIA_BUYER', mirroredBy: { id: 'admin', role: 'SUPER_ADMIN' } }),
    );
    await expect(caller.setCountryAccess({ userId: TARGET, currencyCodes: ['NGN'] })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(setCountryAccess).not.toHaveBeenCalled();
  });

  it('refuses a user without users.update', async () => {
    const caller = usersRouter.createCaller(ctx({ role: 'MEDIA_BUYER', permissions: ['orders.read'] }));
    await expect(caller.setCountryAccess({ userId: TARGET, currencyCodes: ['NGN'] })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
