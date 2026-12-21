import {
  createJournalEntrySchema,
  listJournalEntriesSchema,
  getJournalEntrySchema,
  reverseJournalEntrySchema,
  approveJournalEntrySchema,
  rejectJournalEntrySchema,
  listAccountsSchema,
  getAccountLedgerSchema,
  createAccountSchema,
  updateAccountSchema,
  deactivateAccountSchema,
  deleteAccountSchema,
  reactivateAccountSchema,
  listFiscalYearsSchema,
  createFiscalYearSchema,
  closeFiscalYearSchema,
  reopenFiscalYearSchema,
  trialBalanceSchema,
  seedChartOfAccountsSchema,
  profitAndLossSchema,
  balanceSheetSchema,
  cashFlowSchema,
  agingSchema,
  postOpeningBalancesSchema,
  repostPayrollBatchSchema,
  financialKPIsSchema,
  createAssetSchema,
  listAssetsSchema,
  getAssetSchema,
  disposeAssetSchema,
  runDepreciationSchema,
  submitExpenseSchema,
  approveExpenseSchema,
  rejectExpenseSchema,
  listExpensesSchema,
  getExpenseSchema,
  budgetVsActualSchema,
  recordWhtSchema,
  listWhtSchema,
  generateWhtCertificateSchema,
  vatReturnSummarySchema,
  createBankReconciliationSchema,
  matchLineSchema,
  bankReconMatchCandidatesSchema,
  unmatchLineSchema,
  completeBankReconciliationSchema,
  listBankReconciliationsSchema,
  getBankReconciliationSchema,
  consolidatedPLSchema,
  consolidatedBSSchema,
  consolidatedCFSchema,
  listAccountMappingsSchema,
  updateAccountMappingSchema,
  resetAccountMappingSchema,
} from '@yannis/shared';
import { TRPCError } from '@trpc/server';
import { router, authedProcedure, permissionProcedure } from '../trpc';
import { GeneralLedgerService } from '../../finance/general-ledger.service';
import { AssetRegisterService } from '../../finance/asset-register.service';
import { ExpenseSubmissionService } from '../../finance/expense-submission.service';
import { BankReconciliationService } from '../../finance/bank-reconciliation.service';
import { isAdminLevel } from '../../common/authz';

let generalLedgerServiceInstance: GeneralLedgerService | null = null;
let assetRegisterServiceInstance: AssetRegisterService | null = null;
let expenseSubmissionServiceInstance: ExpenseSubmissionService | null = null;
let bankReconciliationServiceInstance: BankReconciliationService | null = null;

export function setGeneralLedgerService(service: GeneralLedgerService) {
  generalLedgerServiceInstance = service;
}

export function getGeneralLedgerService(): GeneralLedgerService {
  if (!generalLedgerServiceInstance) {
    throw new Error('GeneralLedgerService not initialized. Call setGeneralLedgerService() first.');
  }
  return generalLedgerServiceInstance;
}

export function setAssetRegisterService(service: AssetRegisterService) {
  assetRegisterServiceInstance = service;
}

export function getAssetRegisterService(): AssetRegisterService {
  if (!assetRegisterServiceInstance) {
    throw new Error('AssetRegisterService not initialized. Call setAssetRegisterService() first.');
  }
  return assetRegisterServiceInstance;
}

export function setExpenseSubmissionService(service: ExpenseSubmissionService) {
  expenseSubmissionServiceInstance = service;
}

export function getExpenseSubmissionService(): ExpenseSubmissionService {
  if (!expenseSubmissionServiceInstance) {
    throw new Error('ExpenseSubmissionService not initialized. Call setExpenseSubmissionService() first.');
  }
  return expenseSubmissionServiceInstance;
}

export function setBankReconciliationService(service: BankReconciliationService) {
  bankReconciliationServiceInstance = service;
}

export function getBankReconciliationService(): BankReconciliationService {
  if (!bankReconciliationServiceInstance) {
    throw new Error('BankReconciliationService not initialized. Call setBankReconciliationService() first.');
  }
  return bankReconciliationServiceInstance;
}

/**
 * Resolve the company (branch group) to scope a ledger operation to.
 * Non–SuperAdmin callers are locked to the session company (ignore client override).
 * SuperAdmin may pass an explicit groupId for consolidation / repair.
 */
function resolveGroupId(
  inputGroupId: string | null | undefined,
  ctxGroupId: string | null,
  role?: string,
): string | null {
  if (role === 'SUPER_ADMIN' || role === 'SUPPORT') {
    return inputGroupId !== undefined ? inputGroupId : ctxGroupId ?? null;
  }
  return ctxGroupId ?? null;
}

export const generalLedgerRouter = router({
  // ─── Journal Entries ─────────────────────────────────────────────────────
  createJournalEntry: permissionProcedure('accounting.write')
    .input(createJournalEntrySchema)
    .mutation(async ({ input, ctx }) => {
      const groupId = resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role);
      const totalDebit = input.lines.reduce((s, l) => s + (l.debit ?? 0), 0);

      // Threshold check: amounts above ₦500,000 force DRAFT unless the actor
      // has SuperAdmin/SUPPORT role (they bypass permissionProcedure anyway).
      // Only SuperAdmin/SUPPORT bypass the ₦500k approval threshold.
      const forceDraft =
        !input.isDraft &&
        totalDebit > GeneralLedgerService.APPROVAL_THRESHOLD &&
        ctx.user.role !== 'SUPER_ADMIN' &&
        ctx.user.role !== 'SUPPORT';

      return getGeneralLedgerService().createJournalEntry(
        { ...input, groupId },
        { id: ctx.user.id },
        forceDraft,
      );
    }),

  approveJournalEntry: permissionProcedure('accounting.write')
    .input(approveJournalEntrySchema)
    .mutation(async ({ input, ctx }) => {
      // Only admin-level roles, FINANCE_OFFICER, or ACCOUNTANT can approve journal entries.
      if (
        !isAdminLevel(ctx.user) &&
        ctx.user.role !== 'FINANCE_OFFICER' &&
        ctx.user.role !== 'ACCOUNTANT'
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only administrators, finance officers, or accountants can approve journal entries.',
        });
      }
      return getGeneralLedgerService().approveJournalEntry(
        input,
        { id: ctx.user.id },
        resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role),
      );
    }),

  rejectJournalEntry: permissionProcedure('accounting.write')
    .input(rejectJournalEntrySchema)
    .mutation(async ({ input, ctx }) => {
      // Only admin-level roles, FINANCE_OFFICER, or ACCOUNTANT can reject journal entries.
      if (
        !isAdminLevel(ctx.user) &&
        ctx.user.role !== 'FINANCE_OFFICER' &&
        ctx.user.role !== 'ACCOUNTANT'
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only administrators, finance officers, or accountants can reject journal entries.',
        });
      }
      return getGeneralLedgerService().rejectJournalEntry(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  reverseJournalEntry: permissionProcedure('accounting.write')
    .input(reverseJournalEntrySchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().reverseJournalEntry(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  listJournalEntries: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(listJournalEntriesSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().listJournalEntries({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  getJournalEntry: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(getJournalEntrySchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().getJournalEntry(input, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  // ─── Accounts (Chart of Accounts) ────────────────────────────────────────
  listAccounts: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(listAccountsSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().listAccounts({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  getAccountLedger: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(getAccountLedgerSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().getAccountLedger(input, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  createAccount: permissionProcedure('accounting.write')
    .input(createAccountSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().createAccount(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  updateAccount: permissionProcedure('accounting.write')
    .input(updateAccountSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().updateAccount(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  deactivateAccount: permissionProcedure('accounting.write')
    .input(deactivateAccountSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().deactivateAccount(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  reactivateAccount: permissionProcedure('accounting.write')
    .input(reactivateAccountSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().reactivateAccount(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  deleteAccount: permissionProcedure('accounting.write')
    .input(deleteAccountSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().deleteAccount(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  // ─── Fiscal Years ────────────────────────────────────────────────────────
  listFiscalYears: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(listFiscalYearsSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().listFiscalYears({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  createFiscalYear: permissionProcedure('accounting.write')
    .input(createFiscalYearSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().createFiscalYear(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  closeFiscalYear: permissionProcedure('accounting.write')
    .input(closeFiscalYearSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().closeFiscalYear(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  /** Reopen a closed fiscal year. SuperAdmin-only gate in the router. */
  reopenFiscalYear: permissionProcedure('accounting.write')
    .input(reopenFiscalYearSchema)
    .mutation(async ({ input, ctx }) => {
      // Only admin-level roles can reopen a closed year.
      if (!isAdminLevel(ctx.user)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only administrators can reopen a closed fiscal year.',
        });
      }
      return getGeneralLedgerService().reopenFiscalYear(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  // ─── Trial Balance ─────────────────────────────────────────────────────────
  trialBalance: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(trialBalanceSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().trialBalance({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  // ─── Financial statements ────────────────────────────────────────────────
  profitAndLoss: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(profitAndLossSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().profitAndLoss({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  balanceSheet: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(balanceSheetSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().balanceSheet({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  cashFlow: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(cashFlowSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().cashFlow({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  aging: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(agingSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().aging({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  // ─── Financial KPIs (Phase 5A) ────────────────────────────────────────────
  financialKPIs: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(financialKPIsSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().financialKPIs(
        resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
        input.asOfDate ?? undefined,
      );
    }),

  // ─── Cutover: opening balances ─────────────────────────────────────────────
  postOpeningBalances: permissionProcedure('accounting.write')
    .input(postOpeningBalancesSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().postOpeningBalances(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  /** Idempotent repair for paid batches that missed payroll GL auto-post. */
  repostPayrollBatch: permissionProcedure('accounting.write')
    .input(repostPayrollBatchSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().postPayrollBatch(input.batchId, { id: ctx.user.id });
    }),

  backfillPaidPayrollGl: permissionProcedure('accounting.write')
    .mutation(async ({ ctx }) => {
      return getGeneralLedgerService().backfillPaidPayrollGlPosts({ id: ctx.user.id });
    }),

  // ─── Chart of Accounts seeding (admin / on-demand) ───────────────────────
  seedChartOfAccounts: permissionProcedure('accounting.write')
    .input(seedChartOfAccountsSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().seedChartOfAccounts(
        resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
        { id: ctx.user.id },
      );
    }),

  // ─── Asset Register (Phase 4A) ──────────────────────────────────────────
  listAssets: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(listAssetsSchema)
    .query(async ({ input, ctx }) => {
      return getAssetRegisterService().listAssets({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  getAsset: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(getAssetSchema)
    .query(async ({ input }) => {
      return getAssetRegisterService().getAsset(input);
    }),

  createAsset: permissionProcedure('accounting.write')
    .input(createAssetSchema)
    .mutation(async ({ input, ctx }) => {
      return getAssetRegisterService().createAsset(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  disposeAsset: permissionProcedure('accounting.write')
    .input(disposeAssetSchema)
    .mutation(async ({ input, ctx }) => {
      return getAssetRegisterService().disposeAsset(input, { id: ctx.user.id });
    }),

  runDepreciation: permissionProcedure('accounting.write')
    .input(runDepreciationSchema)
    .mutation(async ({ input, ctx }) => {
      return getAssetRegisterService().runMonthlyDepreciation(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  // ─── Expense Submissions (Phase 4B) ────────────────────────────────────
  submitExpense: authedProcedure
    .input(submitExpenseSchema)
    .mutation(async ({ input, ctx }) => {
      // Pass undefined (not null): SuperAdmin resolveGroupId treats explicit null
      // as "no company", which would orphan expense rows outside CoA scope.
      return getExpenseSubmissionService().submitExpense(
        input,
        { id: ctx.user.id },
        resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role),
      );
    }),

  approveExpense: permissionProcedure('accounting.write')
    .input(approveExpenseSchema)
    .mutation(async ({ input, ctx }) => {
      return getExpenseSubmissionService().approveExpense(input, { id: ctx.user.id });
    }),

  rejectExpense: permissionProcedure('accounting.write')
    .input(rejectExpenseSchema)
    .mutation(async ({ input, ctx }) => {
      return getExpenseSubmissionService().rejectExpense(input, { id: ctx.user.id });
    }),

  listExpenses: authedProcedure
    .input(listExpensesSchema)
    .query(async ({ input, ctx }) => {
      return getExpenseSubmissionService().listExpenses({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  getExpense: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(getExpenseSchema)
    .query(async ({ input }) => {
      return getExpenseSubmissionService().getExpense(input);
    }),

  // ─── Phase 6A: Budget vs Actual ─────────────────────────────────────────
  budgetVsActual: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(budgetVsActualSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().budgetVsActual(
        resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
        input.startDate ?? undefined,
        input.endDate ?? undefined,
      );
    }),

  // ─── Phase 6B: WHT Deductions ──────────────────────────────────────────
  recordWht: permissionProcedure('accounting.write')
    .input(recordWhtSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().recordWhtDeduction(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  listWht: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(listWhtSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().listWhtDeductions({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  generateWhtCertificate: permissionProcedure('accounting.write')
    .input(generateWhtCertificateSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().generateWhtCertificate(
        input.deductionId,
        { id: ctx.user.id },
        resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role),
      );
    }),

  // ─── Phase 6C: VAT Return Summary ─────────────────────────────────────
  vatReturnSummary: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(vatReturnSummarySchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().vatReturnSummary(
        resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
        input.startDate,
        input.endDate,
      );
    }),

  // ─── Phase 6D: Bank Reconciliation ────────────────────────────────────
  createBankReconciliation: permissionProcedure('accounting.write')
    .input(createBankReconciliationSchema)
    .mutation(async ({ input, ctx }) => {
      return getBankReconciliationService().createReconciliation(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  matchBankReconLine: permissionProcedure('accounting.write')
    .input(matchLineSchema)
    .mutation(async ({ input, ctx }) => {
      return getBankReconciliationService().matchLine(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  bankReconMatchCandidates: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(bankReconMatchCandidatesSchema)
    .query(async ({ input, ctx }) => {
      return getBankReconciliationService().listMatchCandidates(input, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  unmatchBankReconLine: permissionProcedure('accounting.write')
    .input(unmatchLineSchema)
    .mutation(async ({ input, ctx }) => {
      return getBankReconciliationService().unmatchLine(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  completeBankReconciliation: permissionProcedure('accounting.write')
    .input(completeBankReconciliationSchema)
    .mutation(async ({ input, ctx }) => {
      return getBankReconciliationService().completeReconciliation(input, { id: ctx.user.id }, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  listBankReconciliations: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(listBankReconciliationsSchema)
    .query(async ({ input, ctx }) => {
      return getBankReconciliationService().listReconciliations({
        ...input,
        groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      });
    }),

  getBankReconciliation: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(getBankReconciliationSchema)
    .query(async ({ input, ctx }) => {
      return getBankReconciliationService().getReconciliation(input, resolveGroupId(undefined, ctx.activeGroupId, ctx.user.role));
    }),

  // ─── Phase 6E: Consolidated Multi-Company Reports ────────────────────
  consolidatedPL: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(consolidatedPLSchema)
    .query(async ({ ctx, input }) => {
      if (!isAdminLevel(ctx.user)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Consolidated reports require admin access.' });
      }
      return getGeneralLedgerService().consolidatedProfitAndLoss(input.startDate, input.endDate);
    }),

  consolidatedBS: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(consolidatedBSSchema)
    .query(async ({ ctx, input }) => {
      if (!isAdminLevel(ctx.user)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Consolidated reports require admin access.' });
      }
      return getGeneralLedgerService().consolidatedBalanceSheet(input.asOfDate);
    }),

  consolidatedCF: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(consolidatedCFSchema)
    .query(async ({ ctx, input }) => {
      if (!isAdminLevel(ctx.user)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Consolidated reports require admin access.' });
      }
      return getGeneralLedgerService().consolidatedCashFlow(input.startDate, input.endDate);
    }),

  // ─── GL Account Mappings ─────────────────────────────────────────────────
  listAccountMappings: permissionProcedure('accounting.read', 'finance.audit.read')
    .input(listAccountMappingsSchema)
    .query(async ({ input, ctx }) => {
      return getGeneralLedgerService().listAccountMappings(
        resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role),
      );
    }),

  updateAccountMapping: permissionProcedure('accounting.write')
    .input(updateAccountMappingSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().updateAccountMapping(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),

  resetAccountMapping: permissionProcedure('accounting.write')
    .input(resetAccountMappingSchema)
    .mutation(async ({ input, ctx }) => {
      return getGeneralLedgerService().resetAccountMapping(
        { ...input, groupId: resolveGroupId(input.groupId, ctx.activeGroupId, ctx.user.role) },
        { id: ctx.user.id },
      );
    }),
});
