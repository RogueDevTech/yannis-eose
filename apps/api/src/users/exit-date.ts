/**
 * A leaver's exit date = their LAST WORKING DAY. Payroll pays fixed pay up to it
 * and keeps the person only for periods up to it; the attendance grid shows them
 * only for months up to it.
 *
 * Why HR picks it (ticket 2026-12-14): the app used to stamp the deactivation
 * day. A clean-up on 2026-12-08 deactivated 38 people at once, many of whom had
 * left in November, and every one of them landed in the December attendance
 * grid and the December payroll register.
 */

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Returns an error message, or null when `day` is a valid last working day. */
export function lastWorkingDayError(
  day: string,
  today: string,
  dateOfJoining: string | null | undefined,
): string | null {
  if (!YMD.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    return 'Last working day must be a date (YYYY-MM-DD).';
  }
  if (day > today) return 'Last working day cannot be in the future.';
  const joined = dateOfJoining ? String(dateOfJoining).slice(0, 10) : null;
  if (joined && day < joined) return `Last working day cannot be before the joining date (${joined}).`;
  return null;
}
