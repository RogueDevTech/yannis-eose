/**
 * Date presets shared by <DateFilterBar> and saved filter defaults.
 * A saved "Today" must stay "today" on later visits, so saved filters store
 * the preset name and turn it back into dates with getPresetRange on load.
 */

/** Format a Date as YYYY-MM-DD in Africa/Lagos (WAT, UTC+1). */
const NIGERIA_YMD = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Lagos',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
function toYMD(d: Date): string {
  return NIGERIA_YMD.format(d);
}

export type DatePreset = 'today' | 'yesterday' | '2_days_ago' | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'last_2_months' | 'last_3_months' | 'this_quarter' | 'last_quarter' | 'this_year';

/** Order matters: the first match wins (e.g. "today" before "this_week" on a Monday). */
export const DATE_PRESETS: readonly DatePreset[] = ['today', 'this_month', 'yesterday', '2_days_ago', 'this_week', 'last_week', 'last_month', 'last_2_months', 'last_3_months', 'this_quarter', 'last_quarter', 'this_year'];

export function isDatePreset(v: unknown): v is DatePreset {
  return typeof v === 'string' && (DATE_PRESETS as readonly string[]).includes(v);
}

/** The preset a whole-day range matches today, or null for a custom range. */
export function matchDatePreset(startDate: string, endDate: string): DatePreset | null {
  if (!startDate || !endDate) return null;
  for (const p of DATE_PRESETS) {
    const r = getPresetRange(p);
    if (r.startDate === startDate && r.endDate === endDate) return p;
  }
  return null;
}

export function getPresetRange(preset: DatePreset): { startDate: string; endDate: string } {
  const now = new Date();
  const today = toYMD(now);

  switch (preset) {
    case 'today':
      return { startDate: today, endDate: today };
    case 'yesterday': {
      const d = new Date(now);
      d.setDate(now.getDate() - 1);
      const ymd = toYMD(d);
      return { startDate: ymd, endDate: ymd };
    }
    case '2_days_ago': {
      const d = new Date(now);
      d.setDate(now.getDate() - 2);
      const ymd = toYMD(d);
      return { startDate: ymd, endDate: ymd };
    }
    case 'this_week': {
      // Monday → today
      const day = now.getDay();
      const mondayOffset = day === 0 ? -6 : 1 - day;
      const monday = new Date(now);
      monday.setDate(now.getDate() + mondayOffset);
      return { startDate: toYMD(monday), endDate: today };
    }
    case 'last_week': {
      const day = now.getDay();
      const mondayOffset = day === 0 ? -6 : 1 - day;
      const thisMonday = new Date(now);
      thisMonday.setDate(now.getDate() + mondayOffset);
      const lastMonday = new Date(thisMonday);
      lastMonday.setDate(thisMonday.getDate() - 7);
      const lastSunday = new Date(lastMonday);
      lastSunday.setDate(lastMonday.getDate() + 6);
      return { startDate: toYMD(lastMonday), endDate: toYMD(lastSunday) };
    }
    case 'this_month': {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
      return { startDate: toYMD(first), endDate: toYMD(last) };
    }
    case 'last_month': {
      const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const last = new Date(now.getFullYear(), now.getMonth(), 0);
      return { startDate: toYMD(first), endDate: toYMD(last) };
    }
    case 'last_2_months': {
      // Single calendar month, 2 months back (e.g. Aug → June 1–30). NOT a 2-month span.
      const first = new Date(now.getFullYear(), now.getMonth() - 2, 1);
      const last = new Date(now.getFullYear(), now.getMonth() - 1, 0);
      return { startDate: toYMD(first), endDate: toYMD(last) };
    }
    case 'last_3_months': {
      // Single calendar month, 3 months back (e.g. Aug → May 1–31). NOT a 3-month span.
      const first = new Date(now.getFullYear(), now.getMonth() - 3, 1);
      const last = new Date(now.getFullYear(), now.getMonth() - 2, 0);
      return { startDate: toYMD(first), endDate: toYMD(last) };
    }
    case 'this_quarter': {
      // Quarter start month (0, 3, 6, 9) → today.
      const q = Math.floor(now.getMonth() / 3);
      const first = new Date(now.getFullYear(), q * 3, 1);
      return { startDate: toYMD(first), endDate: today };
    }
    case 'last_quarter': {
      // Previous whole quarter (handles year rollover for Q1 → prev-year Q4).
      const q = Math.floor(now.getMonth() / 3);
      const lastQ = q === 0 ? 3 : q - 1;
      const year = q === 0 ? now.getFullYear() - 1 : now.getFullYear();
      const first = new Date(year, lastQ * 3, 1);
      const last = new Date(year, lastQ * 3 + 3, 0);
      return { startDate: toYMD(first), endDate: toYMD(last) };
    }
    case 'this_year': {
      const first = new Date(now.getFullYear(), 0, 1);
      return { startDate: toYMD(first), endDate: today };
    }
    default:
      return { startDate: today, endDate: today };
  }
}

/** Today's date in Africa/Lagos as YYYY-MM-DD. */
export function lagosToday(): string {
  return toYMD(new Date());
}
