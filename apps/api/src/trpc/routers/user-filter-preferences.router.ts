import {
  upsertFilterPreferenceSchema,
  deleteFilterPreferenceSchema,
  getFilterPreferenceSchema,
} from '@yannis/shared';
import { TRPCError } from '@trpc/server';
import { router, authedProcedure } from '../trpc';
import type { UserFilterPreferencesService } from '../../user-filter-preferences/user-filter-preferences.service';

let serviceInstance: UserFilterPreferencesService | null = null;

export function setUserFilterPreferencesService(svc: UserFilterPreferencesService) {
  serviceInstance = svc;
}

/**
 * Saved filters are the viewer's own UI settings, not business data, so the
 * writes carry `viewOnlyOk`: SUPPORT (read-only for business data) can save
 * its own filters. While mirroring, ctx.user is the mirrored person, so a save
 * would overwrite THEIR filters: still refused.
 */
function refuseWhileMirroring(user: { mirroredBy?: unknown }) {
  if (user.mirroredBy) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Read-only while mirroring user. Exit mirror mode to save filters.' });
  }
}

function getService() {
  if (!serviceInstance) throw new Error('UserFilterPreferencesService not initialized');
  return serviceInstance;
}

export const userFilterPreferencesRouter = router({
  /** Get ALL saved preferences for the current user. */
  getAll: authedProcedure.query(async ({ ctx }) => {
    return getService().getAllForUser(ctx.user.id);
  }),

  /** Get saved preferences for a single page. */
  getForPage: authedProcedure
    .input(getFilterPreferenceSchema)
    .query(async ({ ctx, input }) => {
      return getService().getForPage(ctx.user.id, input.pageKey);
    }),

  /** Upsert (save/overwrite) filter preferences for a page. */
  upsert: authedProcedure
    .meta({ viewOnlyOk: true })
    .input(upsertFilterPreferenceSchema)
    .mutation(async ({ ctx, input }) => {
      refuseWhileMirroring(ctx.user);
      await getService().upsert(ctx.user.id, input.pageKey, input.filters);
      return { success: true };
    }),

  /** Delete saved preferences for a page. */
  delete: authedProcedure
    .meta({ viewOnlyOk: true })
    .input(deleteFilterPreferenceSchema)
    .mutation(async ({ ctx, input }) => {
      refuseWhileMirroring(ctx.user);
      await getService().deleteForPage(ctx.user.id, input.pageKey);
      return { success: true };
    }),
});
