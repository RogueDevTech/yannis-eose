import { DateInput } from './date-input';
import { lagosToday } from '~/lib/date-presets';

interface LastWorkingDayFieldProps {
  /** Form field name. The server saves it as the person's exit date. */
  name?: string;
  /** Joining date (YYYY-MM-DD): the earliest allowed day. */
  dateOfJoining?: string | null;
  /** id of the <form> this field belongs to, when it sits outside it. */
  form?: string;
}

/**
 * The day a leaver last worked. Payroll pays up to it and the attendance grid
 * shows them only up to that month. Defaults to today; HR picks the real day
 * when someone stopped working earlier (ticket 2026-12-14).
 */
export function LastWorkingDayField({ name = 'lastWorkingDay', dateOfJoining, form }: LastWorkingDayFieldProps) {
  const today = lagosToday();
  const min = dateOfJoining ? String(dateOfJoining).slice(0, 10) : undefined;
  return (
    <DateInput
      id={`${name}-input`}
      name={name}
      form={form}
      label="Last working day"
      required
      max={today}
      min={min}
      defaultValue={today}
      hint="Payroll pays up to this day. Attendance shows them only up to this month."
    />
  );
}
