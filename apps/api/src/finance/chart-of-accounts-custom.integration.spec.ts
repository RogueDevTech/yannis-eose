/**
 * Integration tests: a company's own chart of accounts and journal numbers
 * (ticket 2026-12-21, migration 0382).
 *
 * Runs only against TEST_DATABASE_URL. Uses its own companies and removes
 * nothing that belongs to another suite.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db as schema } from '@yannis/shared';
import { closeConnections, getDb } from '../test/setup-integration';
import { createTestUser } from '../test/factories/order.factory';
import { GeneralLedgerService } from './general-ledger.service';

describe.skipIf(!process.env['TEST_DATABASE_URL'])('Custom chart of accounts', () => {
  const db = getDb();
  const svc = new GeneralLedgerService(db as never);
  let actor: { id: string };
  let company: string;

  async function newCompany() {
    const [g] = await db
      .insert(schema.branchGroups)
      .values({ name: `Co ${randomUUID()}` })
      .returning({ id: schema.branchGroups.id });
    await svc.seedChartOfAccounts(g!.id, actor);
    await db.insert(schema.fiscalYears).values({ groupId: g!.id, name: '2026', startDate: '2026-01-01', endDate: '2026-12-31' });
    // Reversals post today, whatever year the test runs in.
    if (new Date().getFullYear() > 2026) {
      const y = new Date().getFullYear();
      await db.insert(schema.fiscalYears).values({ groupId: g!.id, name: String(y), startDate: `${y}-01-01`, endDate: `${y}-12-31` });
    }
    return g!.id;
  }
  const byCode = async (groupId: string, code: string) =>
    (await svc.listAccounts({ groupId, includeInactive: true })).find((a) => a.code === code);
  const create = (code: string, extra: object = {}) =>
    svc.createAccount(
      { groupId: company, code, name: `Account ${code}`, rootType: 'EXPENSE', isGroup: false, ...extra },
      actor,
    );
  const post = async (groupId: string, postingDate = '2026-06-01', isDraft = false, debitId?: string) =>
    svc.createJournalEntry(
      {
        groupId,
        postingDate,
        description: 'test',
        isDraft,
        lines: [
          { accountId: debitId ?? (await byCode(groupId, '6630'))!.id, debit: 100, credit: 0 },
          { accountId: (await byCode(groupId, '1112'))!.id, debit: 0, credit: 100 },
        ],
      },
      actor,
    );

  beforeEach(async () => {
    actor = { id: (await createTestUser(db, { role: 'SUPER_ADMIN' })).id };
    company = await newCompany();
  });
  afterAll(async () => {
    await closeConnections();
  });

  it('creates an account with a description, usable in a journal entry straight away', async () => {
    const acct = await create('6990', { description: 'Office snacks' });
    expect(acct!.description).toBe('Office snacks');
    await post(company, '2026-06-01', false, acct!.id);
    expect((await byCode(company, '6990'))!.hasEntries).toBe(true);
    await expect(create('6990')).rejects.toThrow(/already exists/);
  });

  it('keeps codes and parents inside one company', async () => {
    const other = await newCompany();
    await create('6990');
    expect(await byCode(other, '6990')).toBeUndefined();
    const foreignParent = (await byCode(other, '6000'))!;
    await expect(create('6991', { parentAccountId: foreignParent.id })).rejects.toThrow(/Parent account not found/);
  });

  it('deletes an unused default account and a restart does not bring it back', async () => {
    const used = new Set(
      (await svc.listAccounts({ groupId: company, includeInactive: true }))
        .filter((a) => a.isGroup || a.postingUses.length > 0)
        .map((a) => a.id),
    );
    const target = (await svc.listAccounts({ groupId: company, includeInactive: true })).find((a) => !used.has(a.id))!;
    await svc.deleteAccount({ accountId: target.id }, actor, company);
    await svc.seedChartOfAccounts(company, actor);
    expect(await byCode(company, target.code)).toBeUndefined();
  });

  it('a deactivated default account stays deactivated after a restart', async () => {
    const target = (await byCode(company, '1111'))!;
    await svc.deactivateAccount({ accountId: target.id }, actor, company);
    await svc.seedChartOfAccounts(company, actor);
    expect((await byCode(company, '1111'))!.isActive).toBe(false);
  });

  it('never deletes an account with entries or in a draft', async () => {
    const posted = await create('6990');
    const drafted = await create('6991');
    await post(company, '2026-06-01', false, posted!.id);
    await post(company, '2026-06-01', true, drafted!.id);
    await expect(svc.deleteAccount({ accountId: posted!.id }, actor, company)).rejects.toThrow(/Deactivate it instead/);
    await expect(svc.deleteAccount({ accountId: drafted!.id }, actor, company)).rejects.toThrow(/Deactivate it instead/);
    // Switching it off keeps its history and stops new postings.
    await svc.deactivateAccount({ accountId: posted!.id }, actor, company);
    await expect(post(company, '2026-06-02', false, posted!.id)).rejects.toThrow();
    expect((await byCode(company, '6990'))!.hasEntries).toBe(true);
  });

  it('an account automatic postings use needs a replacement first', async () => {
    const debtors = (await byCode(company, '1121'))!;
    expect(debtors.postingUses).toEqual(['Accounts Receivable']);
    await expect(svc.deactivateAccount({ accountId: debtors.id }, actor, company)).rejects.toThrow(/Automatic postings/);
    await expect(svc.deleteAccount({ accountId: debtors.id }, actor, company)).rejects.toThrow(/Automatic postings/);

    const mine = await create('1125', { rootType: 'ASSET' });
    await svc.updateAccountMapping({ groupId: company, mappingKey: 'AR_CUSTOMERS', accountId: mine!.id }, actor);
    await svc.deactivateAccount({ accountId: debtors.id }, actor, company);
    await expect(svc.deactivateAccount({ accountId: mine!.id }, actor, company)).rejects.toThrow(/Automatic postings/);
    await expect(svc.resetAccountMapping({ groupId: company, mappingKey: 'AR_CUSTOMERS' }, actor)).rejects.toThrow(/cannot be reset/);
  });

  it('a group with active accounts cannot be deactivated or deleted', async () => {
    const group = await create('6950', { isGroup: true });
    const child = await create('6951', { parentAccountId: group!.id });
    await expect(svc.deactivateAccount({ accountId: group!.id }, actor, company)).rejects.toThrow(/active accounts under it/);
    await expect(svc.deleteAccount({ accountId: group!.id }, actor, company)).rejects.toThrow(/accounts under it/);
    await svc.deactivateAccount({ accountId: child!.id }, actor, company);
    await svc.deactivateAccount({ accountId: group!.id }, actor, company);
    await expect(svc.reactivateAccount({ accountId: child!.id }, actor, company)).rejects.toThrow(/group it sits under/);
  });

  it('refuses changes to another company account', async () => {
    const other = await newCompany();
    const acct = await create('6990');
    await expect(svc.deleteAccount({ accountId: acct!.id }, actor, other)).rejects.toThrow();
    expect(await byCode(company, '6990')).toBeDefined();
  });

  it('numbers journals per company and per accounting year, drafts and reversals included', async () => {
    const other = await newCompany();
    const a1 = await post(company);
    const a2 = await post(company, '2026-07-01', true);
    const b1 = await post(other);
    const a2027 = await post(company, '2027-01-05', true);
    expect([a1, a2, b1, a2027].map((e) => e.referenceNumber)).toEqual([
      'ACC-JV-2026-001',
      'ACC-JV-2026-002',
      'ACC-JV-2026-001',
      'ACC-JV-2027-001',
    ]);
    const reversal = await svc.reverseJournalEntry({ journalEntryId: a1.id }, actor, company);
    const [rev] = await db.select().from(schema.journalEntries).where(eq(schema.journalEntries.reversalOfId, a1.id));
    expect(reversal).toBeTruthy();
    expect(rev!.referenceNumber).toMatch(/^ACC-JV-\d{4}-\d{3}$/);
    expect(rev!.description).toContain('ACC-JV-2026-001');
    const found = await svc.listJournalEntries({ groupId: company, search: 'JV-2026-002', page: 1, limit: 10 });
    expect(found.records.map((r) => r.id)).toEqual([a2.id]);
    await expect(
      db
        .update(schema.journalEntries)
        .set({ referenceNumber: 'ACC-JV-2026-999' })
        .where(eq(schema.journalEntries.id, a1.id)),
    ).rejects.toThrow();
  });

  it('gives different numbers to entries created at the same time', async () => {
    const made = await Promise.all(Array.from({ length: 8 }, () => post(company)));
    expect(new Set(made.map((e) => e.referenceNumber)).size).toBe(8);
  });
});
