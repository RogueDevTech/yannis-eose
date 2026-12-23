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
 * shows them only up to that month. Starts empty on purpose: a default of today
 * put people who left in November on the December payroll (ticket 2026-12-23).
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
      hint="The last day they actually worked. Fixed pay stops on this day."
    />
  );
}
