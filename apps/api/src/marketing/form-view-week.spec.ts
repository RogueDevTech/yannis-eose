import { describe, expect, it } from 'vitest';
import { addDays, buildFormViewWeek, weekMonday } from './form-view-week';

describe('form view week', () => {
  it('starts every week on Monday, Sunday included', () => {
    expect(weekMonday('2026-12-21')).toBe('2026-12-21'); // Monday
    expect(weekMonday('2026-12-23')).toBe('2026-12-21');
    expect(weekMonday('2026-12-27')).toBe('2026-12-21'); // Sunday
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('pairs each day with the same weekday last week and leaves future days empty', () => {
    const week = buildFormViewWeek('2026-12-23', [
      { day: '2026-12-16', viewsRaw: 10, viewsUnique: 8 },
      { day: '2026-12-23', viewsRaw: 20, viewsUnique: 15 },
    ]);
    expect(week.map((d) => d.date)).toEqual([
      '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27',
    ]);
    expect(week[2]).toEqual({
      date: '2026-12-23', lastWeekDate: '2026-12-16',
      viewsRaw: 20, viewsUnique: 15, lastWeekViewsRaw: 10, lastWeekViewsUnique: 8,
    });
    expect(week[0]!.viewsRaw).toBe(0); // past day with no views
    expect(week[3]!.viewsRaw).toBeNull(); // not here yet
  });
});
