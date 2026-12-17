import { describe, it, expect, vi, beforeEach } from 'vitest';
import { userFilterPreferencesRouter, setUserFilterPreferencesService } from './user-filter-preferences.router';
import type { UserFilterPreferencesService } from '../../user-filter-preferences/user-filter-preferences.service';
import type { TrpcContext } from '../context';

const upsert = vi.fn(async () => undefined);
const deleteForPage = vi.fn(async () => undefined);
setUserFilterPreferencesService({ upsert, deleteForPage } as unknown as UserFilterPreferencesService);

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
      ...user,
    },
    req: {} as TrpcContext['req'],
    res: {} as TrpcContext['res'],
    sessionToken: null,
    currentBranchId: null,
    effectiveBranchIds: null,
    activeGroupId: null,
  } as unknown as TrpcContext;
}

const input = { pageKey: 'admin.marketing.orders', filters: { _datePreset: 'today', perPage: '400' } };

describe('saved filters: own UI settings, not business data', () => {
  beforeEach(() => {
    upsert.mockClear();
    deleteForPage.mockClear();
  });

  it('lets a SUPPORT account (read-only for business data) save and clear its own filters', async () => {
    const caller = userFilterPreferencesRouter.createCaller(ctx({ role: 'SUPPORT' }));
    await expect(caller.upsert(input)).resolves.toEqual({ success: true });
    await expect(caller.delete({ pageKey: input.pageKey })).resolves.toEqual({ success: true });
    expect(upsert).toHaveBeenCalledWith('00000000-0000-0000-0000-0000000000aa', input.pageKey, input.filters);
    expect(deleteForPage).toHaveBeenCalledOnce();
  });

  it('refuses while mirroring: the session user is the mirrored person', async () => {
    const caller = userFilterPreferencesRouter.createCaller(
      ctx({ role: 'MEDIA_BUYER', mirroredBy: { id: 'admin', role: 'SUPER_ADMIN' } }),
    );
    await expect(caller.upsert(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.delete({ pageKey: input.pageKey })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(upsert).not.toHaveBeenCalled();
    expect(deleteForPage).not.toHaveBeenCalled();
  });

  it('still saves for a normal user', async () => {
    const caller = userFilterPreferencesRouter.createCaller(ctx({ role: 'MEDIA_BUYER' }));
    await expect(caller.upsert(input)).resolves.toEqual({ success: true });
  });
});
