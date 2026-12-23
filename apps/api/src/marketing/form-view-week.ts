/**
 * This week vs last week (Monday to Sunday, Lagos days) for the Form Analytics
 * week chart. Pure date logic; the counts come from
 * `MarketingService.getFormViewsByDay`.
 */
export interface FormViewDayCount {
  day: string;
  viewsRaw: number;
  viewsUnique: number;
}

export interface FormViewWeekDay {
  /** This week's date (YYYY-MM-DD), Monday first. */
  date: string;
  /** Same weekday last week. */
  lastWeekDate: string;
  /** null = the day has not come yet (the line stops at today). */
  viewsRaw: number | null;
  viewsUnique: number | null;
  lastWeekViewsRaw: number;
  lastWeekViewsUnique: number;
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday of the week that holds `day` (YYYY-MM-DD). */
export function weekMonday(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((dow + 6) % 7));
}

export function buildFormViewWeek(today: string, counts: FormViewDayCount[]): FormViewWeekDay[] {
  const byDay = new Map(counts.map((c) => [c.day, c]));
  const monday = weekMonday(today);
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDays(monday, i);
    const lastWeekDate = addDays(date, -7);
    const cur = byDay.get(date);
    const last = byDay.get(lastWeekDate);
    const future = date > today;
    return {
      date,
      lastWeekDate,
      viewsRaw: future ? null : (cur?.viewsRaw ?? 0),
      viewsUnique: future ? null : (cur?.viewsUnique ?? 0),
      lastWeekViewsRaw: last?.viewsRaw ?? 0,
      lastWeekViewsUnique: last?.viewsUnique ?? 0,
    };
  });
}
