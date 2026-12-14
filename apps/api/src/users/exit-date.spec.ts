import { describe, expect, it } from 'vitest';
import { lastWorkingDayError } from './exit-date';

describe('lastWorkingDayError', () => {
  const today = '2026-12-14';

  it('accepts today and past days after joining', () => {
    expect(lastWorkingDayError('2026-12-14', today, '2026-01-05')).toBeNull();
    expect(lastWorkingDayError('2026-11-23', today, '2026-01-05')).toBeNull();
    expect(lastWorkingDayError('2026-11-23', today, null)).toBeNull();
  });

  it('accepts the joining day itself', () => {
    expect(lastWorkingDayError('2026-01-05', today, '2026-01-05')).toBeNull();
  });

  it('rejects a future day', () => {
    expect(lastWorkingDayError('2026-12-15', today, null)).toMatch(/future/);
  });

  it('rejects a day before joining', () => {
    expect(lastWorkingDayError('2025-12-31', today, '2026-01-05')).toMatch(/joining date \(2026-01-05\)/);
  });

  it('rejects malformed dates', () => {
    expect(lastWorkingDayError('08/12/2026', today, null)).toMatch(/YYYY-MM-DD/);
    expect(lastWorkingDayError('2026-13-45', today, null)).toMatch(/YYYY-MM-DD/);
  });
});
