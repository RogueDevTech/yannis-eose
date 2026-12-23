/**
 * People who left and payroll / attendance (ticket 2026-12-23): held until HR
 * approves, off unpaid payrolls on deactivation, never paid twice, off the
 * active attendance sheet. Runs the real services against real SQL.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db as schema } from '@yannis/shared';
import { getPgClient, getDb, setSessionActor } from '../test/setup-integration';
import { createTestBranch, createTestUser } from '../test/factories/order.factory';
import { AttendanceService } from './attendance.service';
import { PayrollBatchService } from './payroll-batch.service';
import { payableStaffCondition, payrollMonthDays, removeLeaverFromOpenPayrolls } from './payroll-leavers';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];
const DEC = '2026-12-01';

describe('payrollMonthDays', () => {
  it('uses the calendar month, not the UTC date of midnight Lagos', () => {
    expect(payrollMonthDays('2026-12-01')).toEqual({ firstDay: '2026-12-01', lastDay: '2026-12-31' });
    expect(payrollMonthDays('2028-02-01')).toEqual({ firstDay: '2028-02-01', lastDay: '2028-02-29' });
  });
});

describe.skipIf(SKIP_IF_NO_DB)('leavers on payroll and attendance', () => {
  const pgClient = getPgClient();
  const db = getDb();
  // The services open their own transaction; keep it inside this test's rollback.
  const inTestTx = new Proxy(db, {
    get: (target, prop, receiver): unknown =>
      prop === 'transaction'
        ? (fn: (tx: typeof db) => unknown) => fn(db)
        : Reflect.get(target, prop, receiver),
  });
  const notifications = { enqueueCreate: () => undefined, enqueueCreateForRole: () => undefined };
  const svc = new PayrollBatchService(
    inTestTx as never, notifications as never, { postPayrollBatch: () => Promise.resolve({ posted: true }) } as never, {} as never, {} as never,
  );
  let admin: { id: string; role: 'SUPER_ADMIN'; permissions: string[]; currentBranchId: null };

  beforeEach(async () => {
    await pgClient`BEGIN`;
    const u = await createTestUser(db as never, { role: 'SUPER_ADMIN' as never });
    admin = { id: u.id, role: 'SUPER_ADMIN', permissions: [], currentBranchId: null };
    await setSessionActor(pgClient, u.id, null);
  });
  afterEach(async () => {
    await pgClient`ROLLBACK`;
  });

  async function person(branchId: string, status: 'ACTIVE' | 'DEACTIVATED' | 'INACTIVE', exitDate: string | null) {
    const u = await createTestUser(db as never, { role: 'CS_CLOSER' });
    await db.update(schema.users).set({ status, exitDate, primaryBranchId: branchId }).where(eq(schema.users.id, u.id));
    return u.id;
  }
  async function payroll(branchId: string, staffIds: string[], extra: Partial<typeof schema.payrollBatches.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(schema.payrollBatches).values({ id, branchId, periodMonth: DEC, department: 'CS', status: 'PENDING_FINANCE', ...extra });
    const payoutIds: string[] = [];
    for (const staffId of staffIds) {
      const [p] = await db.insert(schema.payoutRecords).values({
        batchId: id, staffId, periodStart: new Date('2026-11-30T23:00:00Z'), periodEnd: new Date('2026-12-31T22:59:59Z'),
        baseSalary: '1000', totalPayout: '1000', grossPay: '1000', netPay: '1000',
      }).returning({ id: schema.payoutRecords.id });
      payoutIds.push(p!.id);
    }
    return { id, payoutIds };
  }
  const staffOn = async (batchId: string) =>
    (await db.select({ s: schema.payoutRecords.staffId }).from(schema.payoutRecords).where(eq(schema.payoutRecords.batchId, batchId))).map((r) => r.s);
  const payable = async (branchId: string, month = DEC) =>
    (await db.select({ id: schema.users.id }).from(schema.users)
      .where(eq(schema.users.primaryBranchId, branchId))
      .then(async (all) => {
        const ok = new Set((await db.select({ id: schema.users.id }).from(schema.users).where(payableStaffCondition(month))).map((r) => r.id));
        return all.filter((r) => ok.has(r.id));
      })).map((r) => r.id).sort();

  it('pays active staff and full-month leavers; holds the rest until approved', async () => {
    const b = await createTestBranch(db as never);
    const active = await person(b.id, 'ACTIVE', null);
    const leftNov30 = await person(b.id, 'DEACTIVATED', '2026-11-30');
    const leftDec8 = await person(b.id, 'DEACTIVATED', '2026-12-08');
    const leftJan5 = await person(b.id, 'INACTIVE', '2027-01-05');
    const noDate = await person(b.id, 'DEACTIVATED', null);
    expect(await payable(b.id)).toEqual([active, leftJan5].sort());

    const { id } = await payroll(b.id, [active, noDate]);
    const detail = await svc.getBatchDetail(id, admin as never);
    // 30 November is not a December leaver.
    expect(detail.finalPay.map((r) => r.staffId).sort()).toEqual([leftDec8, noDate].sort());
    expect(detail.finalPay.find((r) => r.staffId === noDate)?.onPayroll).toBe(true);

    await svc.decideFinalPay({ batchId: id, staffIds: [leftDec8], decision: 'APPROVED' }, admin as never);
    expect(await payable(b.id)).toEqual([active, leftDec8, leftJan5].sort());
    // Approval is per month.
    expect(await payable(b.id, '2027-01-01')).toEqual([active].sort());

    await expect(svc.decideFinalPay({ batchId: id, staffIds: [noDate], decision: 'APPROVED' }, admin as never)).rejects.toThrow(/last working day/);
    await expect(svc.decideFinalPay({ batchId: id, staffIds: [leftNov30], decision: 'APPROVED' }, admin as never)).rejects.toThrow(/no final pay/);
    // The newest decision wins.
    await svc.decideFinalPay({ batchId: id, staffIds: [leftDec8], decision: 'DECLINED' }, admin as never);
    expect(await payable(b.id)).toEqual([active, leftJan5].sort());
  });

  it('blocks mark paid while a leaver is undecided, and declining takes them off', async () => {
    const b = await createTestBranch(db as never);
    const active = await person(b.id, 'ACTIVE', null);
    const left = await person(b.id, 'DEACTIVATED', '2026-12-08');
    const { id } = await payroll(b.id, [active, left]);
    await expect(svc.markBatchPaid({ batchId: id } as never, admin as never)).rejects.toThrow(/not approved final pay/);
    await svc.decideFinalPay({ batchId: id, staffIds: [left], decision: 'DECLINED' }, admin as never);
    expect(await staffOn(id)).toEqual([active]);
    const paid = await svc.markBatchPaid({ batchId: id } as never, admin as never);
    expect(paid?.status).toBe('PAID');
    expect(paid?.staffCount).toBe(1);
  });

  it('only people HR may decide for: a user without hr.write is refused', async () => {
    const b = await createTestBranch(db as never);
    const left = await person(b.id, 'DEACTIVATED', '2026-12-08');
    const { id } = await payroll(b.id, [left]);
    const head = { ...admin, role: 'HEAD_OF_CS', currentBranchId: b.id, branchIds: [b.id] };
    await expect(svc.decideFinalPay({ batchId: id, staffIds: [left], decision: 'APPROVED' }, head as never)).rejects.toThrow(/HR or an admin|scope|branch/i);
  });

  it('never pays or submits the same person twice for one month', async () => {
    const b = await createTestBranch(db as never);
    const s = await person(b.id, 'ACTIVE', null);
    const first = await payroll(b.id, [s]);
    const second = await payroll(b.id, [s], { scopeType: 'BRANCHES', department: 'HR', status: 'DRAFT' });
    const supp = await payroll(b.id, [s], { scopeType: 'SUPPLEMENTARY', department: null });
    await expect(svc.submitBatch({ batchId: second.id }, admin as never)).rejects.toThrow(/another submitted payroll/);
    await svc.markBatchPaid({ batchId: first.id } as never, admin as never);
    await db.update(schema.payrollBatches).set({ status: 'PENDING_FINANCE' }).where(eq(schema.payrollBatches.id, second.id));
    await expect(svc.markBatchPaid({ batchId: second.id } as never, admin as never)).rejects.toThrow(/Already paid/);
    // An authorised top-up for the same month still goes through.
    expect((await svc.markBatchPaid({ batchId: supp.id } as never, admin as never))?.status).toBe('PAID');
  });

  it('deactivation clears unpaid payrolls only, keeps adjustments, and leaves worked months', async () => {
    const b = await createTestBranch(db as never);
    const s = await person(b.id, 'DEACTIVATED', '2026-12-08');
    const dec = await payroll(b.id, [s]);
    const nov = await payroll(b.id, [s], { periodMonth: '2026-11-01' });
    const paid = await payroll(b.id, [s], { status: 'PAID', department: 'HR' });
    const supp = await payroll(b.id, [s], { scopeType: 'SUPPLEMENTARY', department: null });
    const [adj] = await db.insert(schema.earningsAdjustments).values({
      staffId: s, payoutId: dec.payoutIds[0]!, amount: '50', category: 'BONUS', reason: 'test', approvedBy: admin.id, periodMonth: DEC,
    }).returning({ id: schema.earningsAdjustments.id });
    expect(await removeLeaverFromOpenPayrolls(db as never, s)).toBe(1);
    expect(await staffOn(dec.id)).toEqual([]);
    for (const keep of [nov, paid, supp]) expect(await staffOn(keep.id)).toEqual([s]);
    const [after] = await db.select().from(schema.earningsAdjustments).where(eq(schema.earningsAdjustments.id, adj!.id));
    expect(after?.payoutId).toBeNull();
    const [batch] = await db.select().from(schema.payrollBatches).where(eq(schema.payrollBatches.id, dec.id));
    expect(batch?.staffCount).toBe(0);
    expect(Number(batch?.totalNet)).toBe(0);
  });

  it('attendance shows active staff by default and leavers under the filter', async () => {
    const b = await createTestBranch(db as never);
    const active = await person(b.id, 'ACTIVE', null);
    const left = await person(b.id, 'DEACTIVATED', '2026-12-08');
    const att = new AttendanceService(inTestTx as never);
    const names = async (staffStatus?: 'inactive' | 'all') =>
      (await att.grid({ month: '2026-12', branchId: b.id, staffStatus }, admin as never, null)).staff.map((r) => r.staffId).sort();
    expect(await names()).toEqual([active]);
    expect(await names('inactive')).toEqual([left]);
    expect(await names('all')).toEqual([active, left].sort());
  });
});
