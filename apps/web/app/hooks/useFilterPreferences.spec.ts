import { describe, expect, it, vi, afterEach } from 'vitest';
import { buildSavedFilters, savedFiltersToUrlParams, resolveFilterHref } from './useFilterPreferences';

afterEach(() => vi.useRealTimers());

describe('saved filter dates', () => {
  it('saves "Today" as a preset and turns it back into the current day later', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:00:00+01:00'));
    const saved = buildSavedFilters(
      new URLSearchParams('startDate=2026-12-11&endDate=2026-12-11&perPage=400'),
      { _columns: 'a,b' },
    );
    expect(saved).toEqual({ perPage: '400', _datePreset: 'today', _columns: 'a,b' });

    vi.setSystemTime(new Date('2026-12-14T10:00:00+01:00'));
    expect(savedFiltersToUrlParams(saved)).toEqual({ perPage: '400', startDate: '2026-12-14', endDate: '2026-12-14' });
  });

  it('keeps a custom range as fixed dates', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:00:00+01:00'));
    const saved = buildSavedFilters(new URLSearchParams('startDate=2026-09-02&endDate=2026-09-09'), null);
    expect(saved).toEqual({ startDate: '2026-09-02', endDate: '2026-09-09' });
    expect(savedFiltersToUrlParams(saved)).toEqual({ startDate: '2026-09-02', endDate: '2026-09-09' });
  });

  it('drops an old preset when the new save is a custom range', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:00:00+01:00'));
    const saved = buildSavedFilters(new URLSearchParams('startDate=2026-09-02&endDate=2026-09-09'), { _datePreset: 'today' });
    expect(saved._datePreset).toBeUndefined();
  });

  it('sidebar links resolve the preset and never leak _ keys into the URL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:00:00+01:00'));
    const href = resolveFilterHref('/admin/marketing/orders', {
      'admin.marketing.orders': { _datePreset: 'today', _columns: 'x', formType: 'external' },
    });
    expect(href).toBe('/admin/marketing/orders?formType=external&startDate=2026-12-11&endDate=2026-12-11');
  });
});
