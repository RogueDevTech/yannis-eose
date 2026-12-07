import { describe, expect, it } from 'vitest';
import { matchesStaffStatus, parseStaffStatusParam } from './staff-status';

describe('staff status filter', () => {
  it('defaults to active for a missing or unknown param', () => {
    expect(parseStaffStatusParam(null)).toBe('active');
    expect(parseStaffStatusParam('')).toBe('active');
    expect(parseStaffStatusParam('ARCHIVED')).toBe('active');
  });

  it('reads the known values', () => {
    expect(parseStaffStatusParam('inactive')).toBe('inactive');
    expect(parseStaffStatusParam('all')).toBe('all');
  });

  it('active shows active accounts only', () => {
    expect(matchesStaffStatus(true, 'active')).toBe(true);
    expect(matchesStaffStatus(false, 'active')).toBe(false);
  });

  it('inactive shows leavers only', () => {
    expect(matchesStaffStatus(true, 'inactive')).toBe(false);
    expect(matchesStaffStatus(false, 'inactive')).toBe(true);
  });

  it('all shows everyone', () => {
    expect(matchesStaffStatus(true, 'all')).toBe(true);
    expect(matchesStaffStatus(false, 'all')).toBe(true);
  });
});
