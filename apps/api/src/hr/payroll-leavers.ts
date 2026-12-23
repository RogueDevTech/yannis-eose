/**
 * Payroll rules for people who have left (ticket 2026-12-23). ONE definition,
 * used by generation, both previews, the pay gate and deactivation:
 *
 * - Active staff are paid.
 * - A leaver whose last working day is AFTER the month worked all of it: paid.
 * - Any other leaver is held out until HR approves their final pay for that
 *   month (payroll_final_pay_decisions). Fixed pay is still prorated to their
 *   last working day.
 *
 * Supplementary payrolls are authorised outstanding payments: never held.
 */
import { and, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema, LEAVER_STATUSES } from '@yannis/shared';

type TxLike = Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0];
type DbOrTx = TxLike | PostgresJsDatabase<typeof schema>;

/**
 * First and last calendar day of a payroll month as YYYY-MM-DD. Built from the
 * month itself: the UTC date of the period's start instant (midnight Lagos) is
 * the LAST day of the month before, which put 30 November leavers on December.
 */
export function payrollMonthDays(periodMonth: string): { firstDay: string; lastDay: string } {
  const ym = periodMonth.slice(0, 7);
  const [y, m] = ym.split('-').map(Number);
  return {
    firstDay: `${ym}-01`,
    lastDay: new Date(Date.UTC(y as number, m as number, 0)).toISOString().slice(0, 10),
  };
}

const isLeaver = () => inArray(schema.users.status, [...LEAVER_STATUSES]);

/** HR's current decision for the outer query's user, for `month` (a date expression). */
const latestDecision = (month: SQL) => sql<'APPROVED' | 'DECLINED' | null>`(
  SELECT d.decision FROM payroll_final_pay_decisions d
  WHERE d.staff_id = "users"."id" AND d.period_month = ${month}
  ORDER BY d.created_at DESC, d.id DESC LIMIT 1)`;

/** Who a payroll for `periodMonth` pays. Role and branch scope are the caller's. */
export function payableStaffCondition(periodMonth: string): SQL {
  const { firstDay, lastDay } = payrollMonthDays(periodMonth);
  return or(
    eq(schema.users.status, 'ACTIVE'),
    and(
      isLeaver(),
      or(
        sql`${schema.users.exitDate} > ${lastDay}::date`,
        sql`${latestDecision(sql`${firstDay}::date`)} = 'APPROVED'`,
      ),
    ),
  )!;
}

const batchMonthEnd = sql`("payroll_batches"."period_month" + interval '1 month' - interval '1 day')::date`;
const notSupplementary = sql`"payroll_batches"."scope_type" IS DISTINCT FROM 'SUPPLEMENTARY'`;

/** A payroll line that must not be paid yet: a leaver without HR's approval. */
const heldLine = () =>
  and(
    notSupplementary,
    isLeaver(),
    sql`(${schema.users.exitDate} IS NULL OR ${schema.users.exitDate} <= ${batchMonthEnd})`,
    sql`${latestDecision(sql`"payroll_batches"."period_month"`)} IS DISTINCT FROM 'APPROVED'`,
  );

/** Names of people on this payroll who left and whose final pay HR has not approved. */
export async function unapprovedLeaversOnBatch(tx: DbOrTx, batchId: string): Promise<string[]> {
  const rows = await tx
    .select({ name: schema.users.name })
    .from(schema.payoutRecords)
    .innerJoin(schema.payrollBatches, eq(schema.payrollBatches.id, schema.payoutRecords.batchId))
    .innerJoin(schema.users, eq(schema.users.id, schema.payoutRecords.staffId))
    .where(and(eq(schema.payoutRecords.batchId, batchId), heldLine()))
    .orderBy(schema.users.name);
  return rows.map((r) => r.name);
}

/**
 * Names of people on this payroll who are also on another regular payroll for
 * the same month in one of `statuses`. Paying both would pay them twice.
 */
export async function alsoOnOtherPayrolls(
  tx: DbOrTx,
  batchId: string,
  statuses: ReadonlyArray<'PENDING_HR' | 'PENDING_FINANCE' | 'PAID'>,
): Promise<string[]> {
  const rows = await tx
    .select({ name: sql<string>`COALESCE(${schema.users.name}, ${schema.payrollContractors.name})` })
    .from(schema.payoutRecords)
    .innerJoin(schema.payrollBatches, eq(schema.payrollBatches.id, schema.payoutRecords.batchId))
    .leftJoin(schema.users, eq(schema.users.id, schema.payoutRecords.staffId))
    .leftJoin(schema.payrollContractors, eq(schema.payrollContractors.id, schema.payoutRecords.contractorId))
    .where(
      and(
        eq(schema.payoutRecords.batchId, batchId),
        notSupplementary,
        sql`EXISTS (
          SELECT 1 FROM payout_records p2
          JOIN payroll_batches b2 ON b2.id = p2.batch_id
          WHERE b2.id <> "payroll_batches"."id"
            AND b2.period_month = "payroll_batches"."period_month"
            AND b2.scope_type IS DISTINCT FROM 'SUPPLEMENTARY'
            AND b2.status::text IN (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)})
            AND (p2.staff_id = "payout_records"."staff_id" OR p2.contractor_id = "payout_records"."contractor_id")
        )`,
      ),
    )
    .orderBy(sql`1`);
  return rows.map((r) => r.name);
}

/** "A, B, C and 4 more" for an error message. */
export function nameList(names: string[], max = 5): string {
  return names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/** Roll a payroll's staff count and totals back up from its lines. */
export async function recomputeBatchTotals(tx: TxLike, batchId: string): Promise<void> {
  const payouts = await tx.select().from(schema.payoutRecords).where(eq(schema.payoutRecords.batchId, batchId));
  const total = (pick: (p: (typeof payouts)[number]) => unknown) =>
    sql`${payouts.reduce((acc, p) => acc + Number(pick(p)), 0).toFixed(2)}::numeric`;
  await tx
    .update(schema.payrollBatches)
    .set({
      staffCount: payouts.length,
      totalAmount: total((p) => p.totalPayout),
      totalGross: total((p) => p.grossPay ?? p.totalPayout),
      totalTax: total((p) => p.payeTax ?? 0),
      totalNet: total((p) => p.netPay ?? p.totalPayout),
      updatedAt: new Date(),
    })
    .where(eq(schema.payrollBatches.id, batchId));
}

/**
 * Delete payroll lines, keeping their adjustments, refunds and allowances
 * (unlinked, so a later payroll can pick them up).
 */
export async function deletePayoutLines(tx: TxLike, payoutIds: string[]): Promise<void> {
  if (payoutIds.length === 0) return;
  await tx.update(schema.earningsAdjustments).set({ payoutId: null }).where(inArray(schema.earningsAdjustments.payoutId, payoutIds));
  await tx.update(schema.payrollRefunds).set({ payoutId: null }).where(inArray(schema.payrollRefunds.payoutId, payoutIds));
  await tx.update(schema.payrollStaffAllowances).set({ payoutId: null }).where(inArray(schema.payrollStaffAllowances.payoutId, payoutIds));
  await tx.delete(schema.payoutRecords).where(inArray(schema.payoutRecords.id, payoutIds));
}

/**
 * Take someone who left off every unpaid payroll that needs HR's approval.
 * Runs in the transaction that deactivates them (or records HR's "do not pay").
 * Paid payrolls, supplementary payrolls and months they fully worked stay.
 */
export async function removeLeaverFromOpenPayrolls(tx: TxLike, staffId: string, periodMonth?: string): Promise<number> {
  const lines = await tx
    .select({ payoutId: schema.payoutRecords.id, batchId: schema.payrollBatches.id })
    .from(schema.payoutRecords)
    .innerJoin(schema.payrollBatches, eq(schema.payrollBatches.id, schema.payoutRecords.batchId))
    .innerJoin(schema.users, eq(schema.users.id, schema.payoutRecords.staffId))
    .where(
      and(
        eq(schema.payoutRecords.staffId, staffId),
        ne(schema.payrollBatches.status, 'PAID'),
        periodMonth ? eq(schema.payrollBatches.periodMonth, periodMonth) : undefined,
        heldLine(),
      ),
    )
    .for('update', { of: schema.payrollBatches });
  await deletePayoutLines(tx, lines.map((l) => l.payoutId));
  for (const batchId of new Set(lines.map((l) => l.batchId))) await recomputeBatchTotals(tx, batchId);
  return lines.length;
}

export interface FinalPayRow {
  staffId: string;
  name: string;
  role: string;
  exitDate: string | null;
  decision: 'APPROVED' | 'DECLINED' | null;
  /** True when this payroll already holds a line for them. */
  onPayroll: boolean;
}

/**
 * People who left during (or before the end of) this payroll's month and belong
 * to it: those in its role + branch scope who left that month, plus any leaver
 * already on it.
 */
export async function listFinalPay(
  db: DbOrTx,
  batch: { id: string; periodMonth: string; scopeType: string | null },
  scope: { roles: string[]; branchIds: string[] | null },
): Promise<FinalPayRow[]> {
  if (batch.scopeType === 'SUPPLEMENTARY' || batch.scopeType === 'CONTRACTORS') return [];
  const { firstDay, lastDay } = payrollMonthDays(batch.periodMonth);
  const onPayroll = sql<boolean>`EXISTS (
    SELECT 1 FROM payout_records pr WHERE pr.batch_id = ${batch.id}::uuid AND pr.staff_id = "users"."id")`;
  return db
    .select({
      staffId: schema.users.id,
      name: schema.users.name,
      role: sql<string>`${schema.users.role}::text`,
      exitDate: schema.users.exitDate,
      decision: latestDecision(sql`${firstDay}::date`),
      onPayroll,
    })
    .from(schema.users)
    .where(
      and(
        isLeaver(),
        ne(schema.users.role, 'SUPER_ADMIN'),
        or(
          and(onPayroll, sql`(${schema.users.exitDate} IS NULL OR ${schema.users.exitDate} <= ${lastDay}::date)`),
          and(
            sql`${schema.users.exitDate} BETWEEN ${firstDay}::date AND ${lastDay}::date`,
            scope.roles.length
              ? inArray(schema.users.role, scope.roles as (typeof schema.users.$inferSelect)['role'][])
              : sql`false`,
            scope.branchIds ? inArray(schema.users.primaryBranchId, scope.branchIds) : undefined,
          ),
        ),
      ),
    )
    .orderBy(schema.users.name);
}
