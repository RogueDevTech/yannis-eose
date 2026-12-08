// A searchable staff picker for push notifications: name, email, role, and whether the
// person can receive push. Used by Broadcast and by Automations ("Specific user").
import { useFetcher } from '@remix-run/react';
import { useState, useRef, useEffect, useCallback } from 'react';
import { SearchInput } from '~/components/ui/search-input';
import { formatRoleLabel } from '~/components/ui/role-badge';

const PAGE_SIZE = 20;

export type UserResult = {
  id: string;
  name: string;
  email: string;
  role: string;
  hasPushSubscription: boolean;
};

// ─── Avatar helpers ───────────────────────────────────────────────────────────

function getInitials(name: string): string {
  return name
    .split(' ')
    .slice(0, 2)
    .map((n) => (n[0] ?? ''))
    .join('')
    .toUpperCase();
}

const AVATAR_COLORS = [
  'bg-violet-500',
  'bg-indigo-500',
  'bg-sky-500',
  'bg-teal-500',
  'bg-emerald-500',
  'bg-amber-500',
  'bg-rose-500',
  'bg-pink-500',
];

function avatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length] ?? 'bg-violet-500';
}

// ─── Push badge ───────────────────────────────────────────────────────────────

function PushBadge({ active }: { active: boolean }) {
  if (active) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success-100 px-1.5 py-0.5 text-micro font-medium text-success-700 dark:bg-success-900/30 dark:text-success-400">
        <span className="h-1.5 w-1.5 rounded-full bg-success-500" />
        Push on
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-app-hover px-1.5 py-0.5 text-micro font-medium text-app-fg-muted">
      <span className="h-1.5 w-1.5 rounded-full bg-app-fg-muted/40" />
      Not connected
    </span>
  );
}

// ─── User row (shared between dropdown list and selected state) ───────────────

function UserRow({ user }: { user: UserResult }) {
  return (
    <>
      <div
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white ${avatarColor(user.name)}`}
      >
        {getInitials(user.name)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-app-fg">{user.name}</span>
          <PushBadge active={user.hasPushSubscription} />
        </div>
        <p className="truncate text-xs text-app-fg-muted">
          {formatRoleLabel(user.role)} · {user.email}
        </p>
      </div>
    </>
  );
}

// ─── UserPicker ───────────────────────────────────────────────────────────────

interface UserPickerProps {
  value: UserResult | null;
  onChange: (user: UserResult | null) => void;
}

export function UserPicker({ value, onChange }: UserPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<UserResult[]>([]);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);

  const fetcher = useFetcher<{ users: UserResult[] }>();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const sentinelRef = useRef<HTMLLIElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Track what fetch is currently in-flight so we know which state to update
  const pendingOffsetRef = useRef<number>(0);
  const pendingQueryRef = useRef<string>('');
  const isInitialFetchRef = useRef(false);

  // ── Build fetch URL ──
  const buildUrl = useCallback((q: string, off: number) => {
    const params = new URLSearchParams({
      intent: 'searchUsers',
      q,
      limit: String(PAGE_SIZE),
      offset: String(off),
    });
    return `/admin/notifications?${params.toString()}`;
  }, []);

  // ── Fetch first page (reset) ──
  const fetchFirstPage = useCallback(
    (q: string) => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        setLoadingInitial(true);
        setUsers([]);
        setOffset(0);
        setHasMore(true);
        setActiveIdx(-1);
        pendingOffsetRef.current = 0;
        pendingQueryRef.current = q;
        isInitialFetchRef.current = true;
        fetcher.load(buildUrl(q, 0));
      }, 220);
    },
    [fetcher, buildUrl],
  );

  // ── Fetch next page ──
  const fetchNextPage = useCallback(
    (q: string, currentOffset: number) => {
      if (loadingMore || !hasMore) return;
      setLoadingMore(true);
      pendingOffsetRef.current = currentOffset;
      pendingQueryRef.current = q;
      isInitialFetchRef.current = false;
      fetcher.load(buildUrl(q, currentOffset));
    },
    [fetcher, buildUrl, loadingMore, hasMore],
  );

  // ── Handle fetch response ──
  useEffect(() => {
    if (fetcher.state !== 'idle' || !fetcher.data) return;

    const incoming = fetcher.data.users ?? [];
    const wasInitial = isInitialFetchRef.current;

    if (wasInitial) {
      setUsers(incoming);
      setLoadingInitial(false);
    } else {
      setUsers((prev) => {
        const existingIds = new Set(prev.map((u) => u.id));
        return [...prev, ...incoming.filter((u) => !existingIds.has(u.id))];
      });
      setLoadingMore(false);
    }

    const nextOffset = pendingOffsetRef.current + incoming.length;
    setOffset(nextOffset);
    setHasMore(incoming.length === PAGE_SIZE);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data]);

  // ── Open dropdown: load first page immediately ──
  const openDropdown = useCallback(() => {
    setOpen(true);
    fetchFirstPage(query);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [fetchFirstPage, query]);

  // ── Close on outside click ──
  useEffect(() => {
    function handler(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // ── Infinite scroll sentinel via IntersectionObserver ──
  useEffect(() => {
    if (!open || !sentinelRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const first = entries[0];
        if (first?.isIntersecting && hasMore && !loadingMore && !loadingInitial) {
          fetchNextPage(query, offset);
        }
      },
      { root: listRef.current, threshold: 0.1 },
    );
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [open, hasMore, loadingMore, loadingInitial, fetchNextPage, query, offset]);

  // ── Keyboard navigation ──
  function handleKeyDown(e: React.KeyboardEvent) {
    if (!open) {
      if (e.key === 'Enter' || e.key === 'ArrowDown') openDropdown();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => Math.min(i + 1, users.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && activeIdx >= 0) {
      e.preventDefault();
      const picked = users[activeIdx];
      if (picked) selectUser(picked);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  }

  // Scroll active row into view
  useEffect(() => {
    if (activeIdx >= 0 && listRef.current) {
      const item = listRef.current.children[activeIdx] as HTMLElement | undefined;
      item?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIdx]);

  function selectUser(u: UserResult) {
    onChange(u);
    setOpen(false);
    setQuery('');
    setUsers([]);
    setOffset(0);
    setHasMore(true);
    setActiveIdx(-1);
  }

  function clearSelection() {
    onChange(null);
  }

  function handleQueryChange(q: string) {
    setQuery(q);
    fetchFirstPage(q);
  }

  // ── If a user is already selected, show their card ──
  if (value) {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-app-border bg-app-elevated px-3 py-2.5">
        <UserRow user={value} />
        <button
          type="button"
          onClick={clearSelection}
          className="ml-1 shrink-0 rounded p-1 text-app-fg-muted hover:bg-app-hover hover:text-app-fg"
          aria-label="Clear selection"
        >
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative">
      {/* Trigger button — looks like an input when closed */}
      {!open ? (
        <button
          type="button"
          onClick={openDropdown}
          className="input flex w-full items-center gap-2 text-left text-app-fg-muted"
        >
          <svg
            className="h-4 w-4 shrink-0 text-app-fg-muted/70"
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={1.8}
            stroke="currentColor"
            aria-hidden
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"
            />
          </svg>
          <span className="text-sm">Select a user…</span>
          <svg
            className="ml-auto h-4 w-4 shrink-0 text-app-fg-muted/50"
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={2}
            stroke="currentColor"
            aria-hidden
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
          </svg>
        </button>
      ) : (
        // Search input shown inside dropdown
        <div className="relative">
          <SearchInput
            ref={inputRef}
            value={query}
            onChange={handleQueryChange}
            onKeyDown={handleKeyDown}
            placeholder="Search by name or email…"
            className="pr-9"
            clearable={false}
            autoComplete="off"
            aria-autocomplete="list"
            aria-expanded
            role="combobox"
            withSubmitButton={false}
          />
          {loadingInitial && (
            <svg
              className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-app-fg-muted"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
          )}
        </div>
      )}

      {/* Dropdown list */}
      {open && (
        <ul
          ref={listRef}
          role="listbox"
          className="absolute z-50 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-app-border bg-app-elevated shadow-lg"
        >
          {!loadingInitial && users.length === 0 && (
            <li className="px-4 py-3 text-sm text-app-fg-muted">
              {query.length > 0 ? 'No users found.' : 'No active users.'}
            </li>
          )}

          {users.map((u, i) => (
            <li
              key={u.id}
              role="option"
              aria-selected={i === activeIdx}
              onMouseDown={(e) => {
                e.preventDefault();
                selectUser(u);
              }}
              onMouseEnter={() => setActiveIdx(i)}
              className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 transition-colors ${
                i === activeIdx ? 'bg-brand-50 dark:bg-brand-900/20' : 'hover:bg-app-hover'
              }`}
            >
              <UserRow user={u} />
            </li>
          ))}

          {/* Infinite scroll sentinel */}
          {hasMore && (
            <li ref={sentinelRef} className="flex items-center justify-center py-3">
              {loadingMore ? (
                <svg
                  className="h-4 w-4 animate-spin text-app-fg-muted"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
              ) : (
                // Invisible spacer so the observer fires before hitting the bottom
                <span className="h-1" />
              )}
            </li>
          )}

          {!hasMore && users.length > 0 && (
            <li className="px-4 py-2 text-center text-xs text-app-fg-muted/60">
              {users.length} user{users.length !== 1 ? 's' : ''} shown
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
