import { describe, expect, it } from 'vitest';
import { db as schema } from '@yannis/shared';
import { OnboardingService } from './onboarding.service';
import type { SessionUser } from '../common/decorators/current-user.decorator';

const KEY = 'prod/hr/onboarding-docs/2026/12/29/1-abc-id.pdf';
const BRANCH = ['branch-a'];

function make(rows: { onboarding?: string[]; tax?: string[]; inCompany?: boolean }) {
  const result = (table: unknown) => {
    if (table === schema.staffOnboarding) return (rows.onboarding ?? []).map((userId) => ({ userId }));
    if (table === schema.staffTaxDocuments) return (rows.tax ?? []).map((userId) => ({ userId }));
    return rows.inCompany ? [{ userId: 'x' }] : [];
  };
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => Object.assign(Promise.resolve(result(table)), { limit: async () => result(table) }),
      }),
    }),
  };
  return new OnboardingService(db as never, {} as never, {} as never);
}

const user = (id: string, role = 'CS_AGENT', permissions: string[] = []) =>
  ({ id, role, permissions }) as unknown as SessionUser;

describe('OnboardingService.canViewStaffFile', () => {
  it('lets staff open their own document and nobody else’s', async () => {
    const svc = make({ onboarding: ['me'], inCompany: true });
    expect(await svc.canViewStaffFile(KEY, user('me'), BRANCH)).toBe(true);
    expect(await svc.canViewStaffFile(KEY, user('colleague'), BRANCH)).toBe(false);
  });

  it('lets onboarding reviewers in, but only inside their company', async () => {
    const hr = user('hr', 'HR_MANAGER', ['hr.onboarding.read']);
    expect(await make({ onboarding: ['me'], inCompany: true }).canViewStaffFile(KEY, hr, BRANCH)).toBe(true);
    expect(await make({ onboarding: ['me'], inCompany: false }).canViewStaffFile(KEY, hr, BRANCH)).toBe(false);
  });

  it('needs hr.read for tax documents; the staff member alone is not enough', async () => {
    const svc = make({ tax: ['me'], inCompany: true });
    expect(await svc.canViewStaffFile(KEY, user('hr', 'HR_MANAGER', ['hr.read']), BRANCH)).toBe(true);
    expect(await svc.canViewStaffFile(KEY, user('me'), BRANCH)).toBe(false);
  });

  it('lets the uploader open a file that is not saved on a record yet', async () => {
    const svc = make({});
    const mine = 'prod/hr/onboarding-docs/2026/12/29/1-uabc123-ff00-id.pdf';
    expect(await svc.canViewStaffFile(mine, user('abc-123'), BRANCH)).toBe(true);
    expect(await svc.canViewStaffFile(mine, user('abc-124'), BRANCH)).toBe(false);
  });

  it('keeps files no record points to for SuperAdmin only', async () => {
    const svc = make({});
    expect(await svc.canViewStaffFile(KEY, user('hr', 'HR_MANAGER', ['hr.onboarding.read']), BRANCH)).toBe(false);
    expect(await svc.canViewStaffFile(KEY, user('root', 'SUPER_ADMIN'), null)).toBe(true);
  });
});
