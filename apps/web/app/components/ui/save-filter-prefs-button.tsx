import { useState, useCallback, useEffect, useContext } from 'react';
import { useSearchParams } from '@remix-run/react';
import { FilterPrefsContext, assertSaved, buildSavedFilters, hasSavedFilterValues } from '~/hooks/useFilterPreferences';
import { useToast } from '~/components/ui/toast';

function BookmarkOutlineIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0 1 11.186 0Z" />
    </svg>
  );
}

function BookmarkFilledIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path fillRule="evenodd" d="M6.32 2.577a49.255 49.255 0 0 1 11.36 0c1.497.174 2.57 1.46 2.57 2.93V21a.75.75 0 0 1-1.085.67L12 18.089l-7.165 3.583A.75.75 0 0 1 3.75 21V5.507c0-1.47 1.073-2.756 2.57-2.93Z" clipRule="evenodd" />
    </svg>
  );
}

const API_PATH = '/api/filter-preferences';

interface SaveFilterPrefsButtonProps {
  pageKey: string;
  /** Pass from useFilterPreferences hook to avoid duplicate fetches. */
  hasSavedPrefs?: boolean;
  /** Whether current URL filters differ from saved prefs. */
  filtersChanged?: boolean;
  className?: string;
}

/**
 * One click saves the current filters as this page's defaults (server-side,
 * per user, so they follow the user across refreshes and browsers). No modal.
 * When defaults exist, a "Clear saved filters" button sits beside it.
 */
export function SaveFilterPrefsButton({ pageKey, hasSavedPrefs: hasSavedPrefsProp = false, filtersChanged = false, className = '' }: SaveFilterPrefsButtonProps) {
  const [searchParams] = useSearchParams();
  const [saving, setSaving] = useState(false);
  // localHasSaved mirrors the prop; mutations flip it locally for instant feedback.
  const [localHasSaved, setLocalHasSaved] = useState(hasSavedPrefsProp);
  const { toast } = useToast();
  const { prefs, setPagePrefs } = useContext(FilterPrefsContext);

  useEffect(() => {
    setLocalHasSaved(hasSavedPrefsProp);
  }, [hasSavedPrefsProp]);

  const isSavedAndCurrent = localHasSaved && !filtersChanged;

  const doSave = useCallback(() => {
    // A preset range ("Today", "This month") is saved by name so it stays current.
    const filters = buildSavedFilters(searchParams, prefs[pageKey]);
    if (!hasSavedFilterValues(filters)) {
      toast.info('No filters to save');
      return;
    }

    setSaving(true);
    fetch(API_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent: 'upsert', pageKey, filters }),
    })
      .then(assertSaved)
      .then(() => { setLocalHasSaved(true); setPagePrefs(pageKey, filters); toast.success('Filters saved'); })
      .catch(() => toast.error('Could not save filters'))
      .finally(() => setSaving(false));
  }, [searchParams, pageKey, toast, setPagePrefs, prefs]);

  const doClear = useCallback(() => {
    setSaving(true);
    fetch(API_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent: 'delete', pageKey }),
    })
      .then(assertSaved)
      .then(() => { setLocalHasSaved(false); setPagePrefs(pageKey, null); toast.info('Saved filters cleared'); })
      .catch(() => toast.error('Could not clear saved filters'))
      .finally(() => setSaving(false));
  }, [pageKey, toast, setPagePrefs]);

  return (
    <>
      <button
        type="button"
        onClick={doSave}
        disabled={saving}
        className={`btn-secondary btn-sm gap-1.5 ${className}`}
        title={isSavedAndCurrent ? 'These filters are your saved defaults' : 'Save current filters as default'}
      >
        {isSavedAndCurrent ? (
          <BookmarkFilledIcon className="h-4 w-4 text-brand-500 dark:text-brand-400" />
        ) : (
          <BookmarkOutlineIcon className="h-4 w-4" />
        )}
        <span>{saving ? 'Saving…' : isSavedAndCurrent ? 'Saved filters' : 'Save filters'}</span>
      </button>
      {localHasSaved && (
        <button
          type="button"
          onClick={doClear}
          disabled={saving}
          className={`btn-ghost btn-sm text-app-fg-muted ${className}`}
          title="Go back to this page's normal filters"
        >
          Clear saved filters
        </button>
      )}
    </>
  );
}
