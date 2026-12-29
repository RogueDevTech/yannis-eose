/**
 * Staff onboarding tRPC router (Phase 22).
 *
 * Procedures:
 *  - get          — caller's own record (or HR/admin reads any user)
 *  - update       — caller updates own record only
 *  - hrUpdate     — same as update when `userId` is the caller; cross-user updates rejected in service
 *  - submit       — caller submits own draft for HR review
 *  - approve      — HR (or admin) marks a submitted record APPROVED
 *
 * Authorization:
 *  - Self-read / self-edit / self-submit: any authenticated user (`authedProcedure`).
 *    Service-layer logic enforces lock-after-submit / lock-after-approve for staff.
 *  - HR-side reads: `hr.onboarding.read` / write / approve permissions or admin-class (`get`, `listStaffDocuments`).
 *  - Cross-user field edits are not allowed — staff complete onboarding from `/admin/onboarding`.
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  updateOnboardingProfileSchema,
  hrUpdateOnboardingSchema,
  submitOnboardingSchema,
  approveOnboardingSchema,
  requestOnboardingChangesSchema,
  getOnboardingSchema,
  canViewStaffFileSchema,
  listStaffOnboardingDocumentsSchema,
} from '@yannis/shared';
import { router, authedProcedure } from '../trpc';
import { OnboardingService } from '../../onboarding/onboarding.service';

let serviceInstance: OnboardingService | null = null;

export function setOnboardingService(service: OnboardingService) {
  serviceInstance = service;
}

function getService(): OnboardingService {
  if (!serviceInstance) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'OnboardingService not initialized.',
    });
  }
  return serviceInstance;
}

/** Exported for cross-router lookups (e.g. `userDetailPageBundle`). */
export function getOnboardingService(): OnboardingService {
  return getService();
}

export const onboardingRouter = router({
  /** Self-read by default; pass `userId` to read someone else's (HR / admin only). */
  get: authedProcedure.input(getOnboardingSchema).query(async ({ input, ctx }) => {
    const targetId = input.userId ?? ctx.user.id;
    return getService().getForUser(targetId, ctx.user, ctx.effectiveBranchIds);
  }),

  /** Whether the caller may open a stored onboarding or tax document. Used by the web `/files` route. */
  canViewStaffFile: authedProcedure.input(canViewStaffFileSchema).query(async ({ input, ctx }) => {
    return { allowed: await getService().canViewStaffFile(input.key, ctx.user, ctx.effectiveBranchIds) };
  }),

  /** Self-update — caller's own onboarding draft. */
  update: authedProcedure.input(updateOnboardingProfileSchema).mutation(async ({ input, ctx }) => {
    return getService().updateProfile(ctx.user.id, input, ctx.user);
  }),

  /** HR/admin update of any staff member's onboarding (requires hr.onboarding.write). */
  hrUpdate: authedProcedure.input(hrUpdateOnboardingSchema).mutation(async ({ input, ctx }) => {
    const { userId, ...patch } = input;
    return getService().updateProfile(userId, patch, ctx.user, ctx.effectiveBranchIds);
  }),

  /** Submit — self only (`userId` must match caller when provided). */
  submit: authedProcedure.input(submitOnboardingSchema).mutation(async ({ input, ctx }) => {
    const targetId = input.userId ?? ctx.user.id;
    return getService().submit(targetId, ctx.user);
  }),

  /** Approve — HR / admin only. Requires the record to already be SUBMITTED. */
  approve: authedProcedure.input(approveOnboardingSchema).mutation(async ({ input, ctx }) => {
    return getService().approve(input.userId, ctx.user, ctx.effectiveBranchIds);
  }),

  /**
   * HR complete & approve — advance an HR-configured IN_PROGRESS (or SUBMITTED)
   * packet straight to APPROVED once the submission checklist is satisfied.
   * Fixes onboarding staying IN_PROGRESS when HR sets a staff member up. HR /
   * admin only (service enforces `hr.onboarding.approve`).
   */
  completeAndApprove: authedProcedure
    .input(approveOnboardingSchema)
    .mutation(async ({ input, ctx }) => {
      return getService().hrCompleteAndApprove(input.userId, ctx.user, ctx.effectiveBranchIds);
    }),

  /** Send a SUBMITTED packet back to the staff for edits — HR / admin only. */
  requestChanges: authedProcedure
    .input(requestOnboardingChangesSchema)
    .mutation(async ({ input, ctx }) => {
      return getService().requestChanges(input.userId, input.reason, ctx.user, ctx.effectiveBranchIds);
    }),

  /**
   * Revoke an APPROVED onboarding so the staff member can correct & resubmit.
   * Same input shape as requestChanges; service enforces APPROVED-only + HR/admin.
   */
  revokeApproval: authedProcedure
    .input(requestOnboardingChangesSchema)
    .mutation(async ({ input, ctx }) => {
      return getService().revokeApproval(input.userId, input.reason, ctx.user, ctx.effectiveBranchIds);
    }),

  /** HR overview — staff × onboarding status (service enforces HR onboarding visibility). */
  listStaffDocuments: authedProcedure
    .input(listStaffOnboardingDocumentsSchema)
    .query(async ({ input, ctx }) => {
      return getService().listStaffDocuments(input, ctx.user, ctx.user.currentBranchId ?? null, ctx.effectiveBranchIds);
    }),

  /** Status totals for the HR onboarding overview page top stat strip. */
  countStaffDocumentsByStatus: authedProcedure
    .input(
      z
        .object({
          branchId: z.string().uuid().optional(),
          allBranches: z.boolean().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      return getService().countStaffDocumentsByStatus(ctx.user, ctx.user.currentBranchId ?? null, input ?? {}, ctx.effectiveBranchIds);
    }),
});
