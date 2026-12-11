/**
 * Saved column choices for CompactTable's "Columns" picker.
 *
 * We save the exceptions to each column's default, not the list of shown
 * columns: `_hiddenColumns` = default-on columns the user switched off,
 * `_shownColumns` = default-off columns the user switched on. A column added
 * to a table later is therefore shown to everyone (or hidden, if it is
 * `defaultVisible: false`) instead of silently hidden for every user who
 * ever changed their columns.
 *
 * `_columns` is the old format (the full list of shown columns). It is still
 * read as before, and replaced by the new keys on the user's next change.
 */

export const LEGACY_COLUMNS_KEY = '_columns';
export const HIDDEN_COLUMNS_KEY = '_hiddenColumns';
export const SHOWN_COLUMNS_KEY = '_shownColumns';

export type ColumnDefault = { key: string; defaultVisible?: boolean };

const splitKeys = (v: string | undefined): string[] => (v ?? '').split(',').filter(Boolean);

/** The hideable columns to show, from the saved prefs (if any). */
export function resolveVisibleColumnKeys(
  hideableColumns: ColumnDefault[],
  saved: Record<string, string> | null | undefined,
): string[] {
  const hidden = saved?.[HIDDEN_COLUMNS_KEY];
  const shown = saved?.[SHOWN_COLUMNS_KEY];
  if (hidden === undefined && shown === undefined && saved?.[LEGACY_COLUMNS_KEY]) {
    return splitKeys(saved[LEGACY_COLUMNS_KEY]);
  }
  const hiddenSet = new Set(splitKeys(hidden));
  const shownSet = new Set(splitKeys(shown));
  return hideableColumns
    .filter((c) => (c.defaultVisible === false ? shownSet.has(c.key) : !hiddenSet.has(c.key)))
    .map((c) => c.key);
}

/**
 * The prefs blob to save after the user changes columns. Keeps every other
 * saved key (filters, date preset) and drops the old `_columns` list.
 * Both keys are always written (even empty) so the old list is never read again.
 */
export function withColumnVisibility(
  existing: Record<string, string> | null | undefined,
  hideableColumns: ColumnDefault[],
  visibleKeys: string[],
): Record<string, string> {
  const visible = new Set(visibleKeys);
  const next: Record<string, string> = { ...(existing ?? {}) };
  delete next[LEGACY_COLUMNS_KEY];
  next[HIDDEN_COLUMNS_KEY] = hideableColumns
    .filter((c) => c.defaultVisible !== false && !visible.has(c.key))
    .map((c) => c.key)
    .join(',');
  next[SHOWN_COLUMNS_KEY] = hideableColumns
    .filter((c) => c.defaultVisible === false && visible.has(c.key))
    .map((c) => c.key)
    .join(',');
  return next;
}
