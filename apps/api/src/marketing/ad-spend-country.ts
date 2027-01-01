/**
 * Which country does ad spend belong to? One definition, used by every CPA /
 * ROAS figure that follows the top-bar country.
 *
 * Media buyers log ONE ₦ amount per day with no form and no country, so a
 * country view used to drop all of it: Ad spend ₦0, CPA ₦0, ROAS 0.00x.
 *
 * Rule, per spend row:
 *   1. Logged against a form: 100% to that form's country.
 *   2. No form: split by the countries of the buyer's own funnel orders on that
 *      Lagos day (same company). One country that day = exact; several = by
 *      share of orders, an estimate.
 *   3. No orders that day: the buyer's order share over the 30 days before it.
 *   4. No orders at all: the company's base country.
 *
 * Shares always add up to 1, so the countries add up to "All countries". The
 * share depends only on the row's own day, never on the date filter picked.
 */

export const SPEND_COUNTRY_LOOKBACK_DAYS = 30;

/** Ad spend summed per buyer × company × Lagos day × form country. */
export type SpendDayRow = {
  mediaBuyerId: string;
  groupId: string | null;
  /** Lagos calendar day, YYYY-MM-DD. */
  day: string;
  /** The form's country, or null when the spend was logged with no form. */
  formCurrency: string | null;
  total: number;
};

/** Funnel orders per buyer × company × Lagos day × country. */
export type OrderDayRow = {
  mediaBuyerId: string | null;
  groupId: string | null;
  day: string;
  currencyCode: string;
  orders: number;
};

/** Calendar-day arithmetic on a YYYY-MM-DD string (no timezone involved). */
export function shiftDay(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Returns a function giving the part of a spend row that belongs to `countryCode`. */
export function buildSpendCountryPlacer(
  orderRows: OrderDayRow[],
  baseCodeByGroup: Map<string, string>,
  countryCode: string,
): (row: SpendDayRow) => number {
  const target = countryCode.toUpperCase();
  type Tally = { all: number; target: number };
  const byBuyer = new Map<string, Map<string, Tally>>();
  for (const r of orderRows) {
    if (!r.mediaBuyerId) continue;
    const key = `${r.mediaBuyerId}|${r.groupId ?? ''}`;
    const days = byBuyer.get(key) ?? new Map<string, Tally>();
    const tally = days.get(r.day) ?? { all: 0, target: 0 };
    tally.all += r.orders;
    if (r.currencyCode.toUpperCase() === target) tally.target += r.orders;
    days.set(r.day, tally);
    byBuyer.set(key, days);
  }

  return (row) => {
    if (row.formCurrency) return row.formCurrency.toUpperCase() === target ? row.total : 0;

    const days = byBuyer.get(`${row.mediaBuyerId}|${row.groupId ?? ''}`);
    const sameDay = days?.get(row.day);
    if (sameDay && sameDay.all > 0) return (row.total * sameDay.target) / sameDay.all;

    const from = shiftDay(row.day, -SPEND_COUNTRY_LOOKBACK_DAYS);
    const recent: Tally = { all: 0, target: 0 };
    for (const [day, tally] of days ?? []) {
      if (day < from || day >= row.day) continue;
      recent.all += tally.all;
      recent.target += tally.target;
    }
    if (recent.all > 0) return (row.total * recent.target) / recent.all;

    return (baseCodeByGroup.get(row.groupId ?? '') ?? 'NGN') === target ? row.total : 0;
  };
}
