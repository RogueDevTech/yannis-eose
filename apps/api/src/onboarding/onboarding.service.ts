import { Injectable, Inject } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import { and, asc, count, desc, eq, ilike, inArray, isNull, isNotNull, ne, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import {
  db as schema,
  canonicalPermissionCode,
  isAssetUploadedBy,
  type ListStaffOnboardingDocumentsInput,
  type UpdateOnboardingProfileInput,
} from '@yannis/shared';
import { DRIZZLE } from '../database/database.module';
import { withActor, type Tx } from '../common/db/with-actor';
import type { SessionUser } from '../common/decorators/current-user.decorator';
import { NotificationsService } from '../notifications/notifications.service';
import { CacheService } from '../common/cache/cache.service';

/**
 * Staff Onboarding service — record-keeping for HR profile data.
 *
 * Core invariants:
 *  • The user's account stays ACTIVE regardless of onboarding status. This flow
 *    does not block login or anything in the app — it's an HR record.
 *  • Staff can edit their own onboarding while NOT_STARTED / IN_PROGRESS.
 *    Once SUBMITTED or APPROVED the form locks for staff (HR reviews read-only on `/hr/users/:id/onboarding`).
 *  • Only the staff member may update or submit their onboarding (`update` / `submit` as self).
 *    HR / admin approve via `approve` (`hr.onboarding.approve` or admin-class).
 *  • A `staff_onboarding` row is lazily created the first time a user opens
 *    their onboarding page, so we don't carry a 1-to-1 row from user creation.
 */
@Injectable()
export class OnboardingService {
  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly notifications: NotificationsService,
    private readonly cache: CacheService,
  ) {}

  /**
   * Drop the cached `auth:userBundle` blob for `userId` so the next tRPC call
   * re-reads `staffOnboardingStatus` (and the rest of the bundle) from the DB.
   * Onboarding status is part of the bundle for non-admin-class users.
   */
  private async invalidateUserBundle(userId: string): Promise<void> {
    await this.cache.del(`cache:auth:userBundle:${userId}`);
  }

  private actorHasPermission(actor: SessionUser, code: string): boolean {
    const required = canonicalPermissionCode(code);
    const have = (actor.permissions ?? []).map((c) => canonicalPermissionCode(c));
    return have.includes(required);
  }

  private canManageAnyOnboarding(actor: SessionUser): boolean {
    return (
      actor.role === 'SUPER_ADMIN' ||
      this.actorHasPermission(actor, 'hr.onboarding.write') ||
      this.actorHasPermission(actor, 'hr.onboarding.read') ||
      this.actorHasPermission(actor, 'hr.onboarding.approve')
    );
  }

  /**
   * Cross-user edits: write or approve. Approvers must be able to correct the
   * payroll bank account while reviewing a packet.
   */
  private canWriteAnyOnboarding(actor: SessionUser): boolean {
    return (
      actor.role === 'SUPER_ADMIN' ||
      this.actorHasPermission(actor, 'hr.onboarding.write') ||
      this.actorHasPermission(actor, 'hr.onboarding.approve')
    );
  }

  private canApproveOnboarding(actor: SessionUser): boolean {
    return actor.role === 'SUPER_ADMIN' || this.actorHasPermission(actor, 'hr.onboarding.approve');
  }

  /**
   * Whether the actor may approve their OWN onboarding. This is a deliberate
   * separation-of-duties exception gated on a dedicated permission, so it must
   * be granted explicitly (HR_MANAGER holds it by default). SuperAdmin always
   * may, since they can self-approve anything.
   */
  private canApproveOwnOnboarding(actor: SessionUser): boolean {
    return actor.role === 'SUPER_ADMIN' || this.actorHasPermission(actor, 'hr.onboarding.approveSelf');
  }

  /**
   * Company-boundary guard for cross-user onboarding access. HR_MANAGER is
   * org-wide *within its company* (multi-branch by design — not a bug), but must
   * NOT reach another company's staff. The `listStaffDocuments` sibling already
   * scopes by `effectiveBranchIds` (the active company's branch set); the
   * per-record get/update/approve paths historically skipped it, letting a
   * Company-A reviewer read + rewrite a Company-B staff member's onboarding PII
   * and payout bank account (→ next payroll routes cash to the wrong place).
   *
   * A target is in-scope iff they have a `user_branches` row in one of the
   * actor's `effectiveBranchIds`. When `effectiveBranchIds` is null/empty the
   * actor is org-wide with no company selected → no restriction (matches the
   * list). Self-access is always allowed and never reaches this guard.
   */
  private async assertTargetInCompanyScope(
    targetUserId: string,
    effectiveBranchIds?: string[] | null,
  ): Promise<void> {
    if (!(await this.isAnyInCompanyScope([targetUserId], effectiveBranchIds))) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This staff member is not in your company.',
      });
    }
  }

  private async isAnyInCompanyScope(
    userIds: string[],
    effectiveBranchIds?: string[] | null,
  ): Promise<boolean> {
    if (!effectiveBranchIds || effectiveBranchIds.length === 0) return true;
    const [membership] = await this.db
      .select({ userId: schema.userBranches.userId })
      .from(schema.userBranches)
      .where(
        and(
          inArray(schema.userBranches.userId, userIds),
          inArray(schema.userBranches.branchId, effectiveBranchIds),
        ),
      )
      .limit(1);
    return !!membership;
  }

  /**
   * Whether the actor may open a stored onboarding or tax document. Follows the
   * same rules as reading the record the file is attached to:
   *  - the person who uploaded it (covers files not saved on a form yet)
   *  - onboarding: the staff member, or an onboarding reviewer in their company
   *  - tax: `hr.read` (SuperAdmin/Support bypass) in the staff member's company
   * A file no current record points to (replaced or abandoned) is SuperAdmin only.
   */
  async canViewStaffFile(
    key: string,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ): Promise<boolean> {
    if (isAssetUploadedBy(key, actor.id)) return true;

    // Saved links are `<base url>/<key>`; the row is searched as JSON so every
    // document column, and any added later, is covered.
    const [onboarding, tax] = await Promise.all([
      this.db
        .select({ userId: schema.staffOnboarding.userId })
        .from(schema.staffOnboarding)
        .where(sql`position(${`/${key}"`} in to_jsonb(${schema.staffOnboarding})::text) > 0`),
      this.db
        .select({ userId: schema.staffTaxDocuments.staffId })
        .from(schema.staffTaxDocuments)
        .where(sql`right(${schema.staffTaxDocuments.docUrl}, ${key.length + 1}::int) = ${`/${key}`}`),
    ]);

    if (onboarding.length > 0) {
      const owners = onboarding.map((r) => r.userId);
      if (owners.includes(actor.id)) return true;
      if (
        this.canManageAnyOnboarding(actor) &&
        (await this.isAnyInCompanyScope(owners, effectiveBranchIds))
      ) {
        return true;
      }
    }
    if (tax.length > 0) {
      const canReadHr =
        actor.role === 'SUPER_ADMIN' ||
        actor.role === 'SUPPORT' ||
        this.actorHasPermission(actor, 'hr.read');
      if (
        canReadHr &&
        (await this.isAnyInCompanyScope(tax.map((r) => r.userId), effectiveBranchIds))
      ) {
        return true;
      }
    }
    return onboarding.length === 0 && tax.length === 0 && actor.role === 'SUPER_ADMIN';
  }

  /**
   * Read the onboarding row for a target user. Self-read is always allowed;
   * cross-user read requires `hr.onboarding.read` or admin-class. If no row
   * exists yet, returns a synthetic NOT_STARTED placeholder so the UI can
   * render an empty form.
   */
  async getForUser(
    targetUserId: string,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    if (targetUserId !== actor.id) {
      if (!this.canManageAnyOnboarding(actor)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You can only view your own onboarding record.',
        });
      }
      await this.assertTargetInCompanyScope(targetUserId, effectiveBranchIds);
    }

    // Pull payout bank fields from `users` alongside the onboarding row so the
    // form can keep one packet for the staff member instead of bouncing them
    // to a separate finance page. Self-read always sees their own bank info;
    // HR / admin reviewers see it too — finance/staff-accounts is the only
    // other reader and the onboarding packet is the source of truth.
    const [row, userRow] = await Promise.all([
      this.db
        .select()
        .from(schema.staffOnboarding)
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .limit(1)
        .then((rows) => rows[0]),
      this.db
        .select({
          payoutBankName: schema.users.payoutBankName,
          payoutAccountName: schema.users.payoutAccountName,
          payoutAccountNumber: schema.users.payoutAccountNumber,
          payoutBankCode: schema.users.payoutBankCode,
        })
        .from(schema.users)
        .where(eq(schema.users.id, targetUserId))
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);

    const bankFields = {
      payoutBankName: userRow?.payoutBankName ?? null,
      payoutAccountName: userRow?.payoutAccountName ?? null,
      payoutAccountNumber: userRow?.payoutAccountNumber ?? null,
      payoutBankCode: userRow?.payoutBankCode ?? null,
    };

    if (!row) {
      return {
        userId: targetUserId,
        status: 'NOT_STARTED' as const,
        gender: null,
        dateOfBirth: null,
        residentialAddress: null,
        proofOfAddressUrl: null,
        currentStateOfResidence: null,
        supportingDocuments: [] as Array<{ label: string; url: string }>,
        signedContractUrl: null,
        governmentIdUrl: null,
        additionalPhoneNumbers: null,
        taxId: null,
        rentReceiptUrl: null,
        academicRecordsUrl: null,
        employmentHistoryUrl: null,
        guarantor1Name: null,
        guarantor1Phone: null,
        guarantor1Email: null,
        guarantor1Address: null,
        guarantor1Relationship: null,
        guarantor1LetterUrl: null,
        guarantor1FormUrl: null,
        guarantor1IdUrl: null,
        guarantor2Name: null,
        guarantor2Phone: null,
        guarantor2Email: null,
        guarantor2Address: null,
        guarantor2Relationship: null,
        guarantor2LetterUrl: null,
        guarantor2FormUrl: null,
        guarantor2IdUrl: null,
        submittedAt: null,
        approvedAt: null,
        approvedBy: null,
        changesRequestedAt: null,
        changesRequestedBy: null,
        changesRequestedReason: null,
        ...bankFields,
      };
    }
    return { ...row, ...bankFields };
  }

  /**
   * Upsert the onboarding draft. If the row doesn't exist we create it; we
   * also bump status from NOT_STARTED → IN_PROGRESS as soon as any field is
   * touched, so the popup nudge knows the user has engaged.
   */
  async updateProfile(
    targetUserId: string,
    input: UpdateOnboardingProfileInput,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    const isSelf = targetUserId === actor.id;
    if (!isSelf) {
      if (!this.canWriteAnyOnboarding(actor)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You do not have permission to update another staff member\'s onboarding.',
        });
      }
      await this.assertTargetInCompanyScope(targetUserId, effectiveBranchIds);
    }

    return withActor(this.db, actor, async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.staffOnboarding)
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .limit(1);

      // Bank fields live on `users`. Written in the same withActor tx for audit.
      const bankPatch: Record<string, unknown> = {};
      const setBankIfPresent = (
        key: keyof UpdateOnboardingProfileInput,
        column: 'payoutBankName' | 'payoutAccountName' | 'payoutAccountNumber' | 'payoutBankCode',
      ) => {
        const value = input[key];
        if (value === undefined) return;
        bankPatch[column] = value === '' ? null : value;
      };
      setBankIfPresent('payoutBankName', 'payoutBankName');
      setBankIfPresent('payoutAccountName', 'payoutAccountName');
      setBankIfPresent('payoutAccountNumber', 'payoutAccountNumber');
      setBankIfPresent('payoutBankCode', 'payoutBankCode');

      // Approved packets: staff stay locked; HR may still correct payroll bank only.
      if (existing?.status === 'APPROVED') {
        if (isSelf || !this.canWriteAnyOnboarding(actor)) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: isSelf
              ? 'Your onboarding has been approved and is locked. Contact HR for changes.'
              : 'This onboarding has been approved and is locked.',
          });
        }
        if (Object.keys(bankPatch).length === 0) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Approved onboarding only allows payroll bank account updates.',
          });
        }
        await tx
          .update(schema.users)
          .set({ ...bankPatch, updatedAt: new Date() })
          .where(eq(schema.users.id, targetUserId));
        const [userBank] = await tx
          .select({
            payoutBankName: schema.users.payoutBankName,
            payoutAccountName: schema.users.payoutAccountName,
            payoutAccountNumber: schema.users.payoutAccountNumber,
            payoutBankCode: schema.users.payoutBankCode,
          })
          .from(schema.users)
          .where(eq(schema.users.id, targetUserId))
          .limit(1);
        await this.invalidateUserBundle(targetUserId);
        return {
          ...existing,
          payoutBankName: userBank?.payoutBankName ?? null,
          payoutAccountName: userBank?.payoutAccountName ?? null,
          payoutAccountNumber: userBank?.payoutAccountNumber ?? null,
          payoutBankCode: userBank?.payoutBankCode ?? null,
        };
      }

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      const setIfPresent = (key: keyof UpdateOnboardingProfileInput, dbCol: string) => {
        const value = input[key];
        if (value === undefined) return;
        // Treat empty string as null for clean DB storage of optional text.
        patch[dbCol] = value === '' ? null : value;
      };

      setIfPresent('gender', 'gender');
      setIfPresent('dateOfBirth', 'dateOfBirth');
      setIfPresent('residentialAddress', 'residentialAddress');
      setIfPresent('proofOfAddressUrl', 'proofOfAddressUrl');
      setIfPresent('currentStateOfResidence', 'currentStateOfResidence');
      if (input.supportingDocuments !== undefined) {
        patch['supportingDocuments'] = input.supportingDocuments;
      }
      // Identification + contracts (HR feedback 2026-05).
      setIfPresent('signedContractUrl', 'signedContractUrl');
      setIfPresent('governmentIdUrl', 'governmentIdUrl');
      setIfPresent('additionalPhoneNumbers', 'additionalPhoneNumbers');
      // Statutory + financial assistance docs.
      setIfPresent('taxId', 'taxId');
      setIfPresent('rentReceiptUrl', 'rentReceiptUrl');
      // Academic + employment.
      setIfPresent('academicRecordsUrl', 'academicRecordsUrl');
      setIfPresent('employmentHistoryUrl', 'employmentHistoryUrl');
      // Guarantor 1 — file-only (legacy text columns still writable for back-compat).
      setIfPresent('guarantor1Name', 'guarantor1Name');
      setIfPresent('guarantor1Phone', 'guarantor1Phone');
      setIfPresent('guarantor1Email', 'guarantor1Email');
      setIfPresent('guarantor1Address', 'guarantor1Address');
      setIfPresent('guarantor1Relationship', 'guarantor1Relationship');
      setIfPresent('guarantor1LetterUrl', 'guarantor1LetterUrl');
      setIfPresent('guarantor1FormUrl', 'guarantor1FormUrl');
      setIfPresent('guarantor1IdUrl', 'guarantor1IdUrl');
      // Guarantor 2.
      setIfPresent('guarantor2Name', 'guarantor2Name');
      setIfPresent('guarantor2Phone', 'guarantor2Phone');
      setIfPresent('guarantor2Email', 'guarantor2Email');
      setIfPresent('guarantor2Address', 'guarantor2Address');
      setIfPresent('guarantor2Relationship', 'guarantor2Relationship');
      setIfPresent('guarantor2LetterUrl', 'guarantor2LetterUrl');
      setIfPresent('guarantor2FormUrl', 'guarantor2FormUrl');
      setIfPresent('guarantor2IdUrl', 'guarantor2IdUrl');

      if (Object.keys(bankPatch).length > 0) {
        await tx.update(schema.users).set(bankPatch).where(eq(schema.users.id, targetUserId));
      }

      let onboardingRow: typeof schema.staffOnboarding.$inferSelect;
      // The onboarding row may not exist yet AND the user may have only
      // touched bank fields — in that case `patch` only carries `updatedAt`
      // and we still want to insert a row so status flips to IN_PROGRESS.
      if (existing) {
        // Bump NOT_STARTED → IN_PROGRESS on first edit.
        if (existing.status === 'NOT_STARTED') {
          patch['status'] = 'IN_PROGRESS';
        }
        const [updated] = await tx
          .update(schema.staffOnboarding)
          .set(patch)
          .where(eq(schema.staffOnboarding.userId, targetUserId))
          .returning();
        onboardingRow = updated!;
      } else {
        const [inserted] = await tx
          .insert(schema.staffOnboarding)
          .values({
            userId: targetUserId,
            status: 'IN_PROGRESS',
            ...patch,
          } as typeof schema.staffOnboarding.$inferInsert)
          .returning();
        onboardingRow = inserted!;
      }

      // Read bank fields back out so the response carries the canonical state
      // the UI needs (the onboarding row itself doesn't hold them).
      const [userBank] = await tx
        .select({
          payoutBankName: schema.users.payoutBankName,
          payoutAccountName: schema.users.payoutAccountName,
          payoutAccountNumber: schema.users.payoutAccountNumber,
          payoutBankCode: schema.users.payoutBankCode,
        })
        .from(schema.users)
        .where(eq(schema.users.id, targetUserId))
        .limit(1);

      // Onboarding status may have flipped NOT_STARTED → IN_PROGRESS — drop the
      // cached user bundle so /auth/me returns the new status on the next call.
      await this.invalidateUserBundle(targetUserId);

      return {
        ...onboardingRow,
        payoutBankName: userBank?.payoutBankName ?? null,
        payoutAccountName: userBank?.payoutAccountName ?? null,
        payoutAccountNumber: userBank?.payoutAccountNumber ?? null,
        payoutBankCode: userBank?.payoutBankCode ?? null,
      };
    });
  }

  /**
   * Shared submission checklist. Enforced both on staff self-submit and on the
   * HR "complete & approve" path, so Finance always gets a payable profile
   * (bank details) plus HR's core personal fields no matter who advances it.
   * Returns the fetched bank row so callers can echo it back in their response.
   * Throws BAD_REQUEST listing every missing item.
   */
  private async assertSubmissionChecklist(
    tx: Tx,
    targetUserId: string,
    onboarding: typeof schema.staffOnboarding.$inferSelect,
  ) {
    const [bankRow] = await tx
      .select({
        payoutBankName: schema.users.payoutBankName,
        payoutAccountName: schema.users.payoutAccountName,
        payoutAccountNumber: schema.users.payoutAccountNumber,
        payoutBankCode: schema.users.payoutBankCode,
      })
      .from(schema.users)
      .where(eq(schema.users.id, targetUserId))
      .limit(1);

    // Payout bank details plus core personal details are required so HR gets a
    // complete profile and Finance can pay. Document uploads remain optional;
    // HR can request them later via request-changes.
    const missing: string[] = [];
    if (
      !bankRow?.payoutBankName?.trim() ||
      !bankRow?.payoutAccountName?.trim() ||
      !bankRow?.payoutAccountNumber?.trim() ||
      !bankRow?.payoutBankCode?.trim()
    ) {
      missing.push(
        'payout bank details (bank name, bank code, account name, account number)',
      );
    }
    if (!onboarding.gender) {
      missing.push('gender');
    }
    if (!onboarding.dateOfBirth) {
      missing.push('date of birth');
    }
    if (!onboarding.residentialAddress?.trim()) {
      missing.push('residential address');
    }
    if (!onboarding.currentStateOfResidence?.trim()) {
      missing.push('current state of residence');
    }
    if (missing.length > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot complete yet — missing: ${missing.join(', ')}.`,
      });
    }

    return bankRow;
  }

  /**
   * Move the record to SUBMITTED — locks it for the staff member. Only self-submit.
   *
   * Required at submission: payout bank details (bank name, bank code, account
   * name, account number). Personal details and file uploads are optional;
   * HR can request missing items later via request-changes.
   */
  async submit(targetUserId: string, actor: SessionUser) {
    if (targetUserId !== actor.id) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only the staff member can submit their own onboarding.',
      });
    }

    const submitted = await withActor(this.db, actor, async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.staffOnboarding)
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Fill in your onboarding details before submitting.',
        });
      }
      if (existing.status === 'APPROVED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This onboarding is already approved.',
        });
      }
      if (existing.status === 'SUBMITTED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This onboarding is already submitted and awaiting HR review.',
        });
      }

      const bankRow = await this.assertSubmissionChecklist(tx, targetUserId, existing);

      // Clear any prior "changes requested" trail so the staff banner doesn't
      // linger after the resubmission lands in HR's queue. The history table
      // still preserves that HR asked for the round-trip.
      const [updated] = await tx
        .update(schema.staffOnboarding)
        .set({
          status: 'SUBMITTED',
          submittedAt: new Date(),
          updatedAt: new Date(),
          changesRequestedAt: null,
          changesRequestedBy: null,
          changesRequestedReason: null,
        })
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .returning();
      return {
        ...updated!,
        payoutBankName: bankRow?.payoutBankName ?? null,
        payoutAccountName: bankRow?.payoutAccountName ?? null,
        payoutAccountNumber: bankRow?.payoutAccountNumber ?? null,
        payoutBankCode: bankRow?.payoutBankCode ?? null,
      };
    });

    // Status flipped IN_PROGRESS → SUBMITTED. Drop the cached user bundle so
    // /auth/me returns the new status on the next call.
    await this.invalidateUserBundle(targetUserId);

    // Notify HR_MANAGERs that there's a new onboarding awaiting review. Best-
    // effort — never block the submission on notification failure.
    this.notifications.enqueueCreateForRole('HR_MANAGER', {
      type: 'hr:onboarding_submitted',
      title: 'Onboarding submitted for review',
      body: `${actor.name ?? 'A staff member'} submitted their onboarding profile.`,
      data: { userId: targetUserId },
    }, actor.activeGroupId);

    return submitted;
  }

  /** Approve a submitted record. Locks edits for staff permanently. */
  async approve(
    targetUserId: string,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    if (!this.canApproveOnboarding(actor)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only HR or an admin can approve onboarding records.',
      });
    }
    if (targetUserId === actor.id && !this.canApproveOwnOnboarding(actor)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You cannot approve your own onboarding.',
      });
    }
    if (targetUserId !== actor.id) {
      await this.assertTargetInCompanyScope(targetUserId, effectiveBranchIds);
    }

    const approved = await withActor(this.db, actor, async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.staffOnboarding)
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No onboarding record exists for this user.',
        });
      }
      if (existing.status === 'APPROVED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This onboarding is already approved.',
        });
      }
      if (existing.status !== 'SUBMITTED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Only submitted onboarding records can be approved.',
        });
      }
      const [updated] = await tx
        .update(schema.staffOnboarding)
        .set({
          status: 'APPROVED',
          approvedAt: new Date(),
          approvedBy: actor.id,
          updatedAt: new Date(),
        })
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .returning();
      return updated!;
    });

    // Status flipped SUBMITTED → APPROVED. Drop the cached user bundle so the
    // staff member's /auth/me returns the new status on their next call (the
    // login onboarding nudge can finally be suppressed).
    await this.invalidateUserBundle(targetUserId);

    this.notifications.enqueueCreate({
      userId: targetUserId,
      type: 'hr:onboarding_approved',
      title: 'Onboarding approved',
      body: 'Your onboarding profile has been approved by HR.',
      data: { userId: targetUserId },
    });

    return approved;
  }

  /**
   * HR "complete & approve" — the fix for onboarding staying IN_PROGRESS forever
   * when HR sets a staff member up on their behalf.
   *
   * The normal flow is staff self-submit (IN_PROGRESS → SUBMITTED) then HR
   * approve (SUBMITTED → APPROVED). But HR cannot self-submit for the staff, and
   * approve() requires SUBMITTED, so an HR-configured packet was stuck at
   * IN_PROGRESS and blocked payroll. This lets HR advance IN_PROGRESS (or an
   * already-SUBMITTED) record straight to APPROVED once the SAME submission
   * checklist submit() enforces is satisfied — so Finance still only ever sees a
   * payable, complete profile. HR / admin only; never self-approve.
   */
  async hrCompleteAndApprove(
    targetUserId: string,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    if (!this.canApproveOnboarding(actor)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only HR or an admin can complete and approve onboarding records.',
      });
    }
    if (targetUserId === actor.id && !this.canApproveOwnOnboarding(actor)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You cannot approve your own onboarding.',
      });
    }
    if (targetUserId !== actor.id) {
      await this.assertTargetInCompanyScope(targetUserId, effectiveBranchIds);
    }

    const approved = await withActor(this.db, actor, async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.staffOnboarding)
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No onboarding record exists for this user. Fill in their details first.',
        });
      }
      if (existing.status === 'APPROVED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This onboarding is already approved.',
        });
      }

      // Same completeness gate as staff self-submit — bank details + core
      // personal fields — so an HR-approved packet is never less complete than
      // a staff-submitted one.
      await this.assertSubmissionChecklist(tx, targetUserId, existing);

      const now = new Date();
      const [updated] = await tx
        .update(schema.staffOnboarding)
        .set({
          status: 'APPROVED',
          // Stamp submittedAt if the staff never self-submitted, so downstream
          // views that key off it (queues, sorting) still have a timestamp.
          submittedAt: existing.submittedAt ?? now,
          approvedAt: now,
          approvedBy: actor.id,
          updatedAt: now,
          // Clear any lingering change-request trail.
          changesRequestedAt: null,
          changesRequestedBy: null,
          changesRequestedReason: null,
        })
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .returning();
      return updated!;
    });

    // Status flipped → APPROVED. Drop the cached user bundle so the staff
    // member's /auth/me reflects it (login onboarding nudge suppressed).
    await this.invalidateUserBundle(targetUserId);

    this.notifications.enqueueCreate({
      userId: targetUserId,
      type: 'hr:onboarding_approved',
      title: 'Onboarding approved',
      body: 'Your onboarding profile has been completed and approved by HR.',
      data: { userId: targetUserId },
    });

    return approved;
  }

  /**
   * Send a SUBMITTED onboarding back to the staff member with a reason.
   * Status drops back to IN_PROGRESS so they can edit and re-submit; the
   * reason is stored on the row so the staff banner explains what HR asked
   * for. HR / admin only.
   */
  async requestChanges(
    targetUserId: string,
    reason: string,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    if (!this.canApproveOnboarding(actor)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only HR or an admin can request onboarding changes.',
      });
    }
    if (targetUserId === actor.id) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You cannot request changes on your own onboarding.',
      });
    }
    await this.assertTargetInCompanyScope(targetUserId, effectiveBranchIds);
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 10) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Please provide a reason of at least 10 characters.',
      });
    }

    const updated = await withActor(this.db, actor, async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.staffOnboarding)
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No onboarding record exists for this user.',
        });
      }
      if (existing.status !== 'SUBMITTED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            existing.status === 'APPROVED'
              ? 'This onboarding is already approved. Reach out to the staff directly for corrections.'
              : 'Only submitted onboarding records can be sent back for changes.',
        });
      }
      const [row] = await tx
        .update(schema.staffOnboarding)
        .set({
          status: 'IN_PROGRESS',
          submittedAt: null,
          changesRequestedAt: new Date(),
          changesRequestedBy: actor.id,
          changesRequestedReason: trimmedReason,
          updatedAt: new Date(),
        })
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .returning();
      return row!;
    });

    // Status flipped SUBMITTED → IN_PROGRESS. Drop the cached user bundle so
    // the staff's /auth/me reflects the unlock on their next call.
    await this.invalidateUserBundle(targetUserId);

    this.notifications.enqueueCreate({
      userId: targetUserId,
      type: 'hr:onboarding_changes_requested',
      title: 'Onboarding — changes requested',
      body: trimmedReason,
      data: { userId: targetUserId, reason: trimmedReason },
    });

    return updated;
  }

  /**
   * Revoke an ALREADY-APPROVED onboarding so the staff member can correct and
   * resubmit. Mirrors `requestChanges` but is the only path that accepts an
   * APPROVED record — it flips APPROVED → IN_PROGRESS, records who/why via the
   * shared `changesRequested*` columns, and the resubmission re-enters the normal
   * approve flow. The full approval → revoke → resubmit trail lives in
   * staff_onboarding_history (temporal trigger).
   */
  async revokeApproval(
    targetUserId: string,
    reason: string,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    if (!this.canApproveOnboarding(actor)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only HR or an admin can revoke an onboarding approval.',
      });
    }
    if (targetUserId === actor.id) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You cannot revoke your own onboarding approval.',
      });
    }
    await this.assertTargetInCompanyScope(targetUserId, effectiveBranchIds);
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 10) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Please provide a reason of at least 10 characters.',
      });
    }

    const updated = await withActor(this.db, actor, async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.staffOnboarding)
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .limit(1);
      if (!existing) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No onboarding record exists for this user.',
        });
      }
      if (existing.status !== 'APPROVED') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Only an approved onboarding can be revoked for resubmission.',
        });
      }
      const [row] = await tx
        .update(schema.staffOnboarding)
        .set({
          status: 'IN_PROGRESS',
          submittedAt: null,
          approvedAt: null,
          approvedBy: null,
          changesRequestedAt: new Date(),
          changesRequestedBy: actor.id,
          changesRequestedReason: trimmedReason,
          updatedAt: new Date(),
        })
        .where(eq(schema.staffOnboarding.userId, targetUserId))
        .returning();
      return row!;
    });

    // Status flipped APPROVED → IN_PROGRESS. Drop the cached user bundle so the
    // staff's /auth/me reflects the reopened onboarding on their next call.
    await this.invalidateUserBundle(targetUserId);

    this.notifications.enqueueCreate({
      userId: targetUserId,
      type: 'hr:onboarding_approval_revoked',
      title: 'Onboarding — approval revoked',
      body: trimmedReason,
      data: { userId: targetUserId, reason: trimmedReason },
    });

    return updated;
  }

  /**
   * HR overview: paginated staff directory with effective onboarding status
   * (`NOT_STARTED` when there is no `staff_onboarding` row yet). Branch scoping
   * mirrors `UsersService.list`.
   */
  async listStaffDocuments(
    input: ListStaffOnboardingDocumentsInput,
    actor: SessionUser,
    currentBranchId: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    if (!this.canManageAnyOnboarding(actor)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission to view staff onboarding records.',
      });
    }

    const conditions = [];

    if (!input.userStatus) {
      conditions.push(ne(schema.users.status, 'DEACTIVATED'));
    } else {
      conditions.push(eq(schema.users.status, input.userStatus));
    }

    const canViewAllBranches =
      actor.role === 'SUPER_ADMIN' ||
      (actor.permissions ?? []).includes(canonicalPermissionCode('branches.manage'));
    const skipBranchScope = input.allBranches === true && canViewAllBranches;
    const branchFilter = skipBranchScope
      ? input.branchId
      : (input.branchId ?? currentBranchId ?? undefined);

    if (branchFilter) {
      conditions.push(
        sql<boolean>`EXISTS (
          SELECT 1
          FROM user_branches ub
          WHERE ub.user_id = ${schema.users.id}
            AND ub.branch_id = ${branchFilter}
        )`,
      );
    } else if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      // Company-group isolation: only users in the active group's branches
      conditions.push(
        inArray(
          schema.users.id,
          this.db
            .select({ userId: schema.userBranches.userId })
            .from(schema.userBranches)
            .where(inArray(schema.userBranches.branchId, effectiveBranchIds)),
        ),
      );
    }

    if (input.search) {
      conditions.push(
        or(
          ilike(schema.users.name, `%${input.search}%`),
          ilike(schema.users.email, `%${input.search}%`),
        ),
      );
    }

    if (input.onboardingStatus !== 'ALL') {
      if (input.onboardingStatus === 'NOT_STARTED') {
        conditions.push(
          or(isNull(schema.staffOnboarding.id), eq(schema.staffOnboarding.status, 'NOT_STARTED')),
        );
      } else {
        conditions.push(eq(schema.staffOnboarding.status, input.onboardingStatus));
      }
    }

    if (input.payrollSetup === 'SET_UP') {
      conditions.push(isNotNull(schema.users.payRoleId));
    } else if (input.payrollSetup === 'NOT_SET_UP') {
      conditions.push(isNull(schema.users.payRoleId));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const effectiveStatusSql = sql<string>`COALESCE(${schema.staffOnboarding.status}::text, 'NOT_STARTED')`;
    const sortKeySql = sql`COALESCE(${schema.staffOnboarding.updatedAt}, ${schema.users.updatedAt})`;

    const orderByExpr =
      input.sortBy === 'name'
        ? input.sortOrder === 'asc'
          ? asc(schema.users.name)
          : desc(schema.users.name)
        : input.sortOrder === 'asc'
          ? asc(sortKeySql)
          : desc(sortKeySql);

    const offset = (input.page - 1) * input.limit;

    const baseQuery = this.db
      .select({
        userId: schema.users.id,
        name: schema.users.name,
        email: schema.users.email,
        role: schema.users.role,
        status: schema.users.status,
        primaryBranchId: schema.users.primaryBranchId,
        primaryBranchName: schema.branches.name,
        payRoleId: schema.users.payRoleId,
        onboardingPayrollStatus: schema.users.onboardingPayrollStatus,
        onboardingStatus: effectiveStatusSql,
        submittedAt: schema.staffOnboarding.submittedAt,
        approvedAt: schema.staffOnboarding.approvedAt,
        onboardingUpdatedAt: sortKeySql,
      })
      .from(schema.users)
      .leftJoin(schema.staffOnboarding, eq(schema.users.id, schema.staffOnboarding.userId))
      .leftJoin(schema.branches, eq(schema.users.primaryBranchId, schema.branches.id))
      .where(whereClause)
      .orderBy(orderByExpr)
      .limit(input.limit)
      .offset(offset);

    const countQuery = this.db
      .select({ count: count() })
      .from(schema.users)
      .leftJoin(schema.staffOnboarding, eq(schema.users.id, schema.staffOnboarding.userId))
      .where(whereClause);

    const [rows, totalRows] = await Promise.all([baseQuery, countQuery]);

    const total = Number(totalRows[0]?.count ?? 0);

    return {
      rows: rows.map((r) => ({
        ...r,
        onboardingStatus: r.onboardingStatus as
          | 'NOT_STARTED'
          | 'IN_PROGRESS'
          | 'SUBMITTED'
          | 'APPROVED',
      })),
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
    };
  }

  /**
   * Status counts for the HR onboarding documents page top stats. Branch +
   * user-status scoping mirrors `listStaffDocuments` so the numbers are
   * consistent with what HR sees in the table when no onboarding-status filter
   * is active. Search and the onboarding-status filter itself are intentionally
   * NOT applied — these are the totals that DO NOT change as you filter.
   */
  async countStaffDocumentsByStatus(
    actor: SessionUser,
    currentBranchId: string | null,
    opts: { branchId?: string; allBranches?: boolean } = {},
    effectiveBranchIds?: string[] | null,
  ): Promise<{
    total: number;
    NOT_STARTED: number;
    IN_PROGRESS: number;
    SUBMITTED: number;
    APPROVED: number;
  }> {
    if (!this.canManageAnyOnboarding(actor)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission to view staff onboarding records.',
      });
    }

    const conditions = [ne(schema.users.status, 'DEACTIVATED')];

    const canViewAllBranches =
      actor.role === 'SUPER_ADMIN' ||
      (actor.permissions ?? []).includes(canonicalPermissionCode('branches.manage'));
    const skipBranchScope = opts.allBranches === true && canViewAllBranches;
    const branchFilter = skipBranchScope
      ? opts.branchId
      : (opts.branchId ?? currentBranchId ?? undefined);

    if (branchFilter) {
      conditions.push(
        sql<boolean>`EXISTS (
          SELECT 1
          FROM user_branches ub
          WHERE ub.user_id = ${schema.users.id}
            AND ub.branch_id = ${branchFilter}
        )`,
      );
    } else if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      conditions.push(
        inArray(
          schema.users.id,
          this.db
            .select({ userId: schema.userBranches.userId })
            .from(schema.userBranches)
            .where(inArray(schema.userBranches.branchId, effectiveBranchIds)),
        ),
      );
    }

    const effectiveStatusSql = sql<string>`COALESCE(${schema.staffOnboarding.status}::text, 'NOT_STARTED')`;
    const whereClause = and(...conditions);

    const rows = await this.db
      .select({ status: effectiveStatusSql, count: count() })
      .from(schema.users)
      .leftJoin(schema.staffOnboarding, eq(schema.users.id, schema.staffOnboarding.userId))
      .where(whereClause)
      .groupBy(effectiveStatusSql);

    const counts = { NOT_STARTED: 0, IN_PROGRESS: 0, SUBMITTED: 0, APPROVED: 0 };
    let total = 0;
    for (const r of rows) {
      const n = Number(r.count ?? 0);
      total += n;
      const k = r.status as keyof typeof counts;
      if (k in counts) counts[k] = n;
    }
    return { total, ...counts };
  }
}
