/**
 * Staff filter (Active / Inactive / All) for leaderboards and Team Analysis.
 *
 * Reads and writes the `staff` URL param itself, so a page only drops it in.
 * Default is Active (owner 2026-12-07): the param is removed when Active is
 * picked, and any change resets `page`. Loaders read the same param with
 * `parseStaffStatusParam` from `@yannis/shared`.
 */
import { useSearchParams } from '@remix-run/react';
import {
  DEFAULT_STAFF_STATUS_FILTER,
  STAFF_STATUS_FILTER_OPTIONS,
  parseStaffStatusParam,
  type StaffStatusFilter,
} from '@yannis/shared';
import { FilterDismiss } from '~/components/ui/filter-dismiss';
import { FormSelect } from '~/components/ui/form-select';

export const STAFF_STATUS_PARAM = 'staff';

/** Current filter value + setter bound to the URL. */
export function useStaffStatusFilter(): [StaffStatusFilter, (next: StaffStatusFilter) => void] {
  const [searchParams, setSearchParams] = useSearchParams();
  const value = parseStaffStatusParam(searchParams.get(STAFF_STATUS_PARAM));
  const setValue = (next: StaffStatusFilter) => {
    const params = new URLSearchParams(searchParams);
    if (next === DEFAULT_STAFF_STATUS_FILTER) params.delete(STAFF_STATUS_PARAM);
    else params.set(STAFF_STATUS_PARAM, next);
    params.delete('page');
    setSearchParams(params, { replace: true, preventScrollReset: true });
  };
  return [value, setValue];
}

interface StaffStatusFilterSelectProps {
  /**
   * - `inline`: desktop toolbar select with a clear (x) when not on Active.
   * - `sheet`: labelled block for a filters sheet body.
   * - `sheet-box`: boxed control for `PageHeaderMobileTools` `filters`.
   */
  layout?: 'inline' | 'sheet' | 'sheet-box';
  /** `sheet` only: show the "Staff" label above the select. Default true. */
  showLabel?: boolean;
}

export function StaffStatusFilterSelect({ layout = 'inline', showLabel = true }: StaffStatusFilterSelectProps) {
  const [value, setValue] = useStaffStatusFilter();
  const isDefault = value === DEFAULT_STAFF_STATUS_FILTER;
  const options = STAFF_STATUS_FILTER_OPTIONS.map((o) => ({ value: o.value, label: o.label }));
  const onChange = (event: React.ChangeEvent<HTMLSelectElement>) =>
    setValue(parseStaffStatusParam(event.target.value));

  if (layout === 'sheet-box') {
    return (
      <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
        <FormSelect
          value={value}
          onChange={onChange}
          options={options}
          aria-label="Staff status"
          className="!bg-transparent !border-transparent !text-center"
          inlineChevron
          controlSize="sm"
          openAs="modal"
          wrapperClassName="w-full"
        />
      </div>
    );
  }

  const select = (
    <div className="relative">
      {!isDefault && <FilterDismiss onClear={() => setValue(DEFAULT_STAFF_STATUS_FILTER)} />}
      <FormSelect
        value={value}
        onChange={onChange}
        options={options}
        aria-label="Staff status"
        wrapperClassName={layout === 'sheet' ? 'w-full' : 'w-full min-w-0 sm:w-40'}
      />
    </div>
  );

  if (layout === 'sheet') {
    if (!showLabel) return select;
    return (
      <div className="space-y-1.5">
        <span className="text-xs font-medium text-app-fg-muted">Staff</span>
        {select}
      </div>
    );
  }
  return select;
}

/** Grey chip next to a name whose account is no longer active. */
export function InactiveStaffBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-full bg-app-hover px-1.5 py-0.5 text-2xs font-medium text-app-fg-muted ${className}`}
      title="Account deactivated. Shown for the period they worked."
    >
      Inactive
    </span>
  );
}
