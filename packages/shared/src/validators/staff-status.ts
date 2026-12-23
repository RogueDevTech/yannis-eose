import { z } from 'zod';

/**
 * Staff status filter for leaderboards and Team Analysis pages.
 * Default is 'active' (owner 2026-12-07): leavers are hidden unless the viewer
 * picks Inactive or All. A leaver only appears for a period they had activity.
 */
export const STAFF_STATUS_FILTERS = ['active', 'inactive', 'all'] as const;
export type StaffStatusFilter = (typeof STAFF_STATUS_FILTERS)[number];
export const DEFAULT_STAFF_STATUS_FILTER: StaffStatusFilter = 'active';

export const staffStatusFilterSchema = z.enum(STAFF_STATUS_FILTERS);

export const STAFF_STATUS_FILTER_OPTIONS: ReadonlyArray<{ value: StaffStatusFilter; label: string }> = [
  { value: 'active', label: 'Active staff' },
  { value: 'inactive', label: 'Inactive staff' },
  { value: 'all', label: 'All staff' },
];

/** Reads the `staff` URL param; anything unknown falls back to the default. */
export function parseStaffStatusParam(raw: string | null | undefined): StaffStatusFilter {
  return (STAFF_STATUS_FILTERS as readonly string[]).includes(raw ?? '')
    ? (raw as StaffStatusFilter)
    : DEFAULT_STAFF_STATUS_FILTER;
}

/** True when a row whose account is (or is not) active passes the filter. */
export function matchesStaffStatus(isActive: boolean, filter: StaffStatusFilter): boolean {
  if (filter === 'all') return true;
  return filter === 'active' ? isActive : !isActive;
}

/** Account statuses of someone who no longer works here. PENDING = invited, not a leaver. */
export const LEAVER_STATUSES = ['INACTIVE', 'DEACTIVATED', 'ARCHIVED'] as const;
