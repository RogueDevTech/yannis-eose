import { Injectable, Inject } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import { eq, and, desc, sql, gte, lte, isNull, type SQL, type AnyColumn } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import {
  db as schema,
  type CreateBankReconciliationInput,
  type MatchLineInput,
  type BankReconMatchCandidatesInput,
  type UnmatchLineInput,
  type CompleteBankReconciliationInput,
  type ListBankReconciliationsInput,
  type GetBankReconciliationInput,
} from '@yannis/shared';
import { DRIZZLE } from '../database/database.module';
import { withActor } from '../common/db/with-actor';
import { assertGroupInScope } from '../common/db/assert-entity-in-scope';

type Actor = { id: string };

/**
 * BankReconciliationService — Phase 6D.
 *
 * Reconciles bank statement lines against GL entries for BANK-type accounts.
 * Auto-matches by amount + date (within +/- 2 days) on creation.
 */
@Injectable()
export class BankReconciliationService {
  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
  ) {}

  private groupEqOn(col: AnyColumn, groupId: string | null | undefined): SQL {
    return groupId ? (eq(col, groupId) as SQL) : (isNull(col) as SQL);
  }

  /**
   * A ledger line a statement line may match: not already matched by another statement line,
   * and not part of a reversed journal entry or its reversal (that pair nets to zero and never
   * reaches a bank statement).
   */
  private matchableGlLine(exceptReconLineId?: string): SQL {
    return sql`NOT EXISTS (SELECT 1 FROM ${schema.bankReconLines} m
        WHERE m.gl_entry_id = ${schema.glEntries.id}${exceptReconLineId ? sql` AND m.id <> ${exceptReconLineId}` : sql``})
      AND NOT EXISTS (SELECT 1 FROM ${schema.journalEntries} je
        WHERE ${schema.glEntries.voucherType} = 'JOURNAL_ENTRY' AND je.id = ${schema.glEntries.voucherId}
          AND (je.status = 'CANCELLED' OR je.reversal_of_id IS NOT NULL))`;
  }

  /**
   * Get the GL balance for a bank account: SUM(debit - credit) on gl_entries
   * for that account up to the statement date.
   */
  private async getGlBalance(
    bankAccountId: string,
    asOfDate: string,
  ): Promise<number> {
    const [row] = await this.db
      .select({
        net: sql<string>`COALESCE(SUM(${schema.glEntries.debit} - ${schema.glEntries.credit}), 0)`,
      })
      .from(schema.glEntries)
      .where(
        and(
          eq(schema.glEntries.accountId, bankAccountId),
          lte(schema.glEntries.postingDate, asOfDate),
        ),
      );
    return Number(row?.net ?? 0);
  }

  async createReconciliation(
    input: CreateBankReconciliationInput,
    actor: Actor,
  ) {
    const groupId = input.groupId ?? null;

    // Verify the bank account exists and is a BANK type
    const [bankAccount] = await this.db
      .select({ id: schema.accounts.id, accountType: schema.accounts.accountType })
      .from(schema.accounts)
      .where(eq(schema.accounts.id, input.bankAccountId))
      .limit(1);

    if (!bankAccount) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Bank account not found.' });
    }
    if (bankAccount.accountType !== 'BANK') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Account must be of type BANK.' });
    }

    const glBalance = await this.getGlBalance(input.bankAccountId, input.statementDate);
    const difference = input.statementBalance - glBalance;

    return withActor(this.db, actor, async (tx) => {
      // Create header
      const [header] = await tx
        .insert(schema.bankReconciliations)
        .values({
          groupId,
          bankAccountId: input.bankAccountId,
          statementDate: input.statementDate,
          statementBalance: sql`${input.statementBalance}::numeric`,
          glBalance: sql`${glBalance}::numeric`,
          difference: sql`${difference}::numeric`,
          status: 'IN_PROGRESS',
          createdBy: actor.id,
        })
        .returning();

      if (!header) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create reconciliation.' });
      }

      // Insert statement lines
      for (const line of input.statementLines) {
        await tx.insert(schema.bankReconLines).values({
          reconciliationId: header.id,
          statementDate: line.date,
          statementDescription: line.description,
          statementAmount: sql`${line.amount}::numeric`,
          status: 'UNMATCHED',
        });
      }

      // Auto-match: for each statement line, find GL entries on the same bank
      // account within +/- 2 days with matching absolute amount.
      const insertedLines = await tx
        .select()
        .from(schema.bankReconLines)
        .where(eq(schema.bankReconLines.reconciliationId, header.id));

      for (const stmtLine of insertedLines) {
        if (!stmtLine.statementDate || stmtLine.statementAmount === null) continue;

        // Money in on the statement is a debit to the bank account: same signed amount, so a
        // refund (+) never matches a charge (-) of the same size.
        const amount = Number(stmtLine.statementAmount);
        // Find GL entries within +/- 2 days with the same amount
        const candidates = await tx
          .select({
            id: schema.glEntries.id,
            postingDate: schema.glEntries.postingDate,
            debit: schema.glEntries.debit,
            credit: schema.glEntries.credit,
            remarks: schema.glEntries.remarks,
            journalDescription: schema.journalEntries.description,
          })
          .from(schema.glEntries)
          .leftJoin(
            schema.journalEntries,
            and(eq(schema.glEntries.voucherType, 'JOURNAL_ENTRY'), eq(schema.journalEntries.id, schema.glEntries.voucherId)),
          )
          .where(
            and(
              eq(schema.glEntries.accountId, input.bankAccountId),
              gte(schema.glEntries.postingDate, sql`(${stmtLine.statementDate}::date - INTERVAL '2 days')::date`),
              lte(schema.glEntries.postingDate, sql`(${stmtLine.statementDate}::date + INTERVAL '2 days')::date`),
              sql`(${schema.glEntries.debit} - ${schema.glEntries.credit}) = ${amount}::numeric`,
              this.matchableGlLine(),
            ),
          );

        // Only auto-match if exactly one candidate
        if (candidates.length === 1 && candidates[0]) {
          const gl = candidates[0];
          const glAmount = Number(gl.debit) - Number(gl.credit);
          await tx
            .update(schema.bankReconLines)
            .set({
              glEntryId: gl.id,
              glDate: gl.postingDate,
              glDescription: gl.remarks ?? gl.journalDescription,
              glAmount: sql`${glAmount}::numeric`,
              status: 'MATCHED',
              matchedAt: new Date(),
            })
            .where(eq(schema.bankReconLines.id, stmtLine.id));
        }
      }

      return { ...header, glBalance };
    });
  }

  async matchLine(input: MatchLineInput, actor: Actor, activeGroupId?: string | null) {
    return withActor(this.db, actor, async (tx) => {
      const [line] = await tx
        .select({
          id: schema.bankReconLines.id,
          groupId: schema.bankReconciliations.groupId,
          bankAccountId: schema.bankReconciliations.bankAccountId,
        })
        .from(schema.bankReconLines)
        .innerJoin(
          schema.bankReconciliations,
          eq(schema.bankReconciliations.id, schema.bankReconLines.reconciliationId),
        )
        .where(eq(schema.bankReconLines.id, input.lineId))
        .limit(1);

      if (!line) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Reconciliation line not found.' });
      }
      assertGroupInScope(line.groupId, activeGroupId, { message: 'This reconciliation is outside your active company.' });

      const [glEntry] = await tx
        .select({
          id: schema.glEntries.id,
          accountId: schema.glEntries.accountId,
          postingDate: schema.glEntries.postingDate,
          debit: schema.glEntries.debit,
          credit: schema.glEntries.credit,
          remarks: schema.glEntries.remarks,
          journalDescription: schema.journalEntries.description,
          groupId: schema.glEntries.groupId,
        })
        .from(schema.glEntries)
        .leftJoin(
          schema.journalEntries,
          and(eq(schema.glEntries.voucherType, 'JOURNAL_ENTRY'), eq(schema.journalEntries.id, schema.glEntries.voucherId)),
        )
        .where(eq(schema.glEntries.id, input.glEntryId))
        .limit(1);

      if (!glEntry) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'GL entry not found.' });
      }
      // A statement line can only match a movement on the bank account being reconciled.
      if (glEntry.accountId !== line.bankAccountId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'That ledger line is not on this bank account.' });
      }
      // The matched GL entry must belong to the same company as the recon line.
      assertGroupInScope(glEntry.groupId, activeGroupId, { message: 'This GL entry is outside your active company.' });

      const glAmount = Number(glEntry.debit) - Number(glEntry.credit);

      const [updated] = await tx
        .update(schema.bankReconLines)
        .set({
          glEntryId: glEntry.id,
          glDate: glEntry.postingDate,
          glDescription: glEntry.remarks ?? glEntry.journalDescription,
          glAmount: sql`${glAmount}::numeric`,
          status: 'MATCHED',
          matchedAt: new Date(),
        })
        .where(eq(schema.bankReconLines.id, input.lineId))
        .returning();

      return updated;
    });
  }

  /**
   * Ledger lines on the reconciliation's bank account that this statement line could match:
   * within 31 days, not matched by any other statement line, closest amount first, then
   * closest date. Replaces pasting a GL entry id by hand.
   */
  async listMatchCandidates(input: BankReconMatchCandidatesInput, activeGroupId?: string | null) {
    const [line] = await this.db
      .select({
        id: schema.bankReconLines.id,
        statementDate: schema.bankReconLines.statementDate,
        statementAmount: schema.bankReconLines.statementAmount,
        groupId: schema.bankReconciliations.groupId,
        bankAccountId: schema.bankReconciliations.bankAccountId,
        reconStatementDate: schema.bankReconciliations.statementDate,
      })
      .from(schema.bankReconLines)
      .innerJoin(schema.bankReconciliations, eq(schema.bankReconciliations.id, schema.bankReconLines.reconciliationId))
      .where(eq(schema.bankReconLines.id, input.lineId))
      .limit(1);
    if (!line) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Reconciliation line not found.' });
    }
    assertGroupInScope(line.groupId, activeGroupId, { message: 'This reconciliation is outside your active company.' });

    const onDate = line.statementDate ?? line.reconStatementDate;
    const amount = Number(line.statementAmount ?? 0);
    const glAmount = sql`(${schema.glEntries.debit} - ${schema.glEntries.credit})`;
    const rows = await this.db
      .select({
        id: schema.glEntries.id,
        postingDate: schema.glEntries.postingDate,
        amount: sql<string>`${glAmount}::text`,
        remarks: schema.glEntries.remarks,
        journalDescription: schema.journalEntries.description,
        voucherType: schema.glEntries.voucherType,
      })
      .from(schema.glEntries)
      .leftJoin(
        schema.journalEntries,
        and(eq(schema.glEntries.voucherType, 'JOURNAL_ENTRY'), eq(schema.journalEntries.id, schema.glEntries.voucherId)),
      )
      .where(
        and(
          eq(schema.glEntries.accountId, line.bankAccountId),
          gte(schema.glEntries.postingDate, sql`(${onDate}::date - INTERVAL '31 days')::date`),
          lte(schema.glEntries.postingDate, sql`(${onDate}::date + INTERVAL '31 days')::date`),
          this.matchableGlLine(line.id),
        ),
      )
      .orderBy(
        sql`ABS(${glAmount} - ${amount}::numeric)`,
        sql`ABS(${schema.glEntries.postingDate} - ${onDate}::date)`,
      )
      .limit(20);

    return rows.map((r) => ({
      id: r.id,
      postingDate: r.postingDate,
      amount: Number(r.amount),
      description: r.remarks ?? r.journalDescription ?? r.voucherType.replace(/_/g, ' ').toLowerCase(),
      exact: Number(r.amount) === amount,
    }));
  }

  async unmatchLine(input: UnmatchLineInput, actor: Actor, activeGroupId?: string | null) {
    return withActor(this.db, actor, async (tx) => {
      const [line] = await tx
        .select({
          id: schema.bankReconLines.id,
          groupId: schema.bankReconciliations.groupId,
        })
        .from(schema.bankReconLines)
        .innerJoin(
          schema.bankReconciliations,
          eq(schema.bankReconciliations.id, schema.bankReconLines.reconciliationId),
        )
        .where(eq(schema.bankReconLines.id, input.lineId))
        .limit(1);

      if (!line) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Reconciliation line not found.' });
      }
      assertGroupInScope(line.groupId, activeGroupId, { message: 'This reconciliation is outside your active company.' });

      const [updated] = await tx
        .update(schema.bankReconLines)
        .set({
          glEntryId: null,
          glDate: null,
          glDescription: null,
          glAmount: null,
          status: 'UNMATCHED',
          matchedAt: null,
        })
        .where(eq(schema.bankReconLines.id, input.lineId))
        .returning();

      return updated;
    });
  }

  async completeReconciliation(input: CompleteBankReconciliationInput, actor: Actor, activeGroupId?: string | null) {
    return withActor(this.db, actor, async (tx) => {
      const [recon] = await tx
        .select()
        .from(schema.bankReconciliations)
        .where(eq(schema.bankReconciliations.id, input.reconciliationId))
        .limit(1);

      if (!recon) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Reconciliation not found.' });
      }
      assertGroupInScope(recon.groupId, activeGroupId, { message: 'This reconciliation is outside your active company.' });

      if (recon.status === 'COMPLETED') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Reconciliation already completed.' });
      }

      // The ledger as it stands now: entries booked during the reconciliation (a missing bank
      // fee, say) count. The balance taken when it was created went stale. Frozen from here on.
      const glBalance = await this.getGlBalance(recon.bankAccountId, recon.statementDate);
      const difference = Number(recon.statementBalance) - glBalance;

      const [updated] = await tx
        .update(schema.bankReconciliations)
        .set({
          status: 'COMPLETED',
          glBalance: sql`${glBalance}::numeric`,
          difference: sql`${difference}::numeric`,
          completedBy: actor.id,
          completedAt: new Date(),
        })
        .where(eq(schema.bankReconciliations.id, input.reconciliationId))
        .returning();

      return updated;
    });
  }

  async listReconciliations(input: ListBankReconciliationsInput) {
    const groupId = input.groupId ?? null;
    const offset = (input.page - 1) * input.limit;

    const conds: SQL[] = [this.groupEqOn(schema.bankReconciliations.groupId, groupId)];

    const [rows, countRows] = await Promise.all([
      this.db
        .select({
          id: schema.bankReconciliations.id,
          bankAccountId: schema.bankReconciliations.bankAccountId,
          bankAccountName: schema.accounts.name,
          statementDate: schema.bankReconciliations.statementDate,
          statementBalance: schema.bankReconciliations.statementBalance,
          glBalance: schema.bankReconciliations.glBalance,
          difference: schema.bankReconciliations.difference,
          status: schema.bankReconciliations.status,
          completedAt: schema.bankReconciliations.completedAt,
          createdAt: schema.bankReconciliations.createdAt,
        })
        .from(schema.bankReconciliations)
        .leftJoin(schema.accounts, eq(schema.bankReconciliations.bankAccountId, schema.accounts.id))
        .where(and(...conds))
        .orderBy(desc(schema.bankReconciliations.createdAt))
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({ count: sql<string>`COUNT(*)` })
        .from(schema.bankReconciliations)
        .where(and(...conds)),
    ]);

    return {
      reconciliations: rows.map((r) => ({
        ...r,
        statementBalance: Number(r.statementBalance),
        glBalance: Number(r.glBalance),
        difference: Number(r.difference),
      })),
      pagination: {
        page: input.page,
        limit: input.limit,
        total: Number(countRows[0]?.count ?? 0),
      },
    };
  }

  async getReconciliation(input: GetBankReconciliationInput, activeGroupId?: string | null) {
    const [recon] = await this.db
      .select({
        id: schema.bankReconciliations.id,
        groupId: schema.bankReconciliations.groupId,
        bankAccountId: schema.bankReconciliations.bankAccountId,
        bankAccountName: schema.accounts.name,
        statementDate: schema.bankReconciliations.statementDate,
        statementBalance: schema.bankReconciliations.statementBalance,
        glBalance: schema.bankReconciliations.glBalance,
        difference: schema.bankReconciliations.difference,
        status: schema.bankReconciliations.status,
        completedBy: schema.bankReconciliations.completedBy,
        completedAt: schema.bankReconciliations.completedAt,
        createdBy: schema.bankReconciliations.createdBy,
        createdAt: schema.bankReconciliations.createdAt,
      })
      .from(schema.bankReconciliations)
      .leftJoin(schema.accounts, eq(schema.bankReconciliations.bankAccountId, schema.accounts.id))
      .where(eq(schema.bankReconciliations.id, input.reconciliationId))
      .limit(1);

    if (!recon) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Reconciliation not found.' });
    }
    assertGroupInScope(recon.groupId, activeGroupId, { message: 'This reconciliation is outside your active company.' });

    const lines = await this.db
      .select()
      .from(schema.bankReconLines)
      .where(eq(schema.bankReconLines.reconciliationId, input.reconciliationId))
      .orderBy(schema.bankReconLines.statementDate);

    // While in progress, show the ledger balance as it is now (a fee booked to clear a
    // difference must clear it); a completed one keeps the balance it was signed off with.
    const glBalance =
      recon.status === 'COMPLETED' ? Number(recon.glBalance) : await this.getGlBalance(recon.bankAccountId, recon.statementDate);
    const difference = recon.status === 'COMPLETED' ? Number(recon.difference) : Number(recon.statementBalance) - glBalance;

    return {
      ...recon,
      statementBalance: Number(recon.statementBalance),
      glBalance,
      difference,
      lines: lines.map((l) => ({
        ...l,
        statementAmount: l.statementAmount ? Number(l.statementAmount) : null,
        glAmount: l.glAmount ? Number(l.glAmount) : null,
      })),
    };
  }
}
