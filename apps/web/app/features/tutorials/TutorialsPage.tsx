import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from '@remix-run/react';
import { PageHeader } from '~/components/ui/page-header';
import { SearchInput } from '~/components/ui/search-input';
import { EmptyState } from '~/components/ui/empty-state';
import { Modal } from '~/components/ui/modal';
import { Tabs } from '~/components/ui/tabs';
import { Collapsible } from '~/components/ui/collapsible';
import {
  TUTORIALS,
  TUTORIALS_DRIVE_FOLDER_URL,
  driveEmbedUrl,
  driveViewUrl,
  formatLength,
  isPublished,
  searchTutorials,
  suggestedFor,
  type Tutorial,
} from './catalog';

const WATCHED_KEY = 'yannis.tutorials.watched';

function readWatched(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(WATCHED_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function lengthLine(t: Tutorial): string {
  const bits: string[] = [];
  if (t.desktop) bits.push(`Computer ${formatLength(t.desktop.seconds)}`);
  if (t.mobile) bits.push(`Phone ${formatLength(t.mobile.seconds)}`);
  return bits.join(' · ');
}

const PlayIcon = ({ className = '' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M8 5.14v13.72a1 1 0 001.5.86l11-6.86a1 1 0 000-1.72l-11-6.86A1 1 0 008 5.14z" />
  </svg>
);

function Meta({ t, watched }: { t: Tutorial; watched: boolean }) {
  const published = isPublished(t);
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-app-fg-muted">
      {published ? <span>{lengthLine(t)}</span> : <span className="italic">Coming soon</span>}
      {watched && published ? (
        <span className="inline-flex items-center gap-1 text-success-600 dark:text-success-400">
          <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path fillRule="evenodd" d="M16.7 5.3a1 1 0 010 1.4l-8 8a1 1 0 01-1.4 0l-4-4a1 1 0 111.4-1.4L8 12.58l7.3-7.3a1 1 0 011.4 0z" clipRule="evenodd" />
          </svg>
          Watched
        </span>
      ) : null}
    </span>
  );
}

function NumberTile({ t }: { t: Tutorial }) {
  const published = isPublished(t);
  return (
    <span
      className={[
        'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-xs font-semibold',
        published
          ? 'bg-brand-50 text-brand-600 dark:bg-brand-900/30 dark:text-brand-300'
          : 'bg-app-hover text-app-fg-muted',
      ].join(' ')}
      aria-hidden="true"
    >
      {t.id}
    </span>
  );
}

/** Suggested and search results: a card. Every video opens, even before it is uploaded. */
function TutorialCard({ t, watched, onOpen }: { t: Tutorial; watched: boolean; onOpen: (t: Tutorial) => void }) {
  const published = isPublished(t);
  return (
    <button
      type="button"
      onClick={() => onOpen(t)}
      className="group flex w-full items-start gap-3 rounded-lg border border-app-border bg-app-elevated p-3 text-left transition-colors hover:border-brand-400 hover:bg-app-hover md:p-4"
    >
      <NumberTile t={t} />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="block font-medium text-app-fg">{t.title}</span>
        <span className="block text-sm text-app-fg-muted line-clamp-2">{t.summary}</span>
        <Meta t={t} watched={watched} />
      </span>
      {published ? <PlayIcon className="mt-2 h-5 w-5 shrink-0 text-app-fg-muted group-hover:text-brand-500" /> : null}
    </button>
  );
}

/** Inside a series: a dense row. */
function TutorialRow({ t, watched, onOpen }: { t: Tutorial; watched: boolean; onOpen: (t: Tutorial) => void }) {
  const published = isPublished(t);
  return (
    <button
      type="button"
      onClick={() => onOpen(t)}
      className="group flex w-full items-center gap-3 px-1 py-2.5 text-left transition-colors hover:bg-app-hover md:rounded-lg md:px-3"
    >
      <NumberTile t={t} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-app-fg">{t.title}</span>
        <span className="hidden text-sm text-app-fg-muted md:line-clamp-1">{t.summary}</span>
        <Meta t={t} watched={watched} />
      </span>
      <PlayIcon
        className={[
          'h-5 w-5 shrink-0',
          published ? 'text-app-fg-muted group-hover:text-brand-500' : 'text-app-fg-muted/30',
        ].join(' ')}
      />
    </button>
  );
}

function SeriesSection({
  series,
  list,
  watched,
  defaultOpen,
  onOpen,
}: {
  series: string;
  list: Tutorial[];
  watched: Set<string>;
  defaultOpen: boolean;
  onOpen: (t: Tutorial) => void;
}) {
  const ready = list.filter(isPublished).length;
  const seen = list.filter((t) => isPublished(t) && watched.has(t.id)).length;
  return (
    <div className="card !p-3 md:!p-4">
      <Collapsible
        defaultOpen={defaultOpen}
        contentClassName="mt-3 border-t border-app-border pt-2"
        trigger={
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand-50 dark:bg-brand-700/20">
              <PlayIcon className="h-5 w-5 text-brand-600 dark:text-brand-400" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-app-fg">{series}</h2>
              <p className="text-xs text-app-fg-muted">
                {list.length} {list.length === 1 ? 'video' : 'videos'}
                {ready < list.length ? ` · ${ready} ready` : ''}
                {seen > 0 ? ` · ${seen} watched` : ''}
              </p>
            </div>
          </div>
        }
      >
        <div className="divide-y divide-app-border md:grid md:grid-cols-2 md:gap-x-4 md:divide-y-0">
          {list.map((t) => (
            <TutorialRow key={t.id} t={t} watched={watched.has(t.id)} onOpen={onOpen} />
          ))}
        </div>
      </Collapsible>
    </div>
  );
}

function TutorialPlayer({ t, onClose }: { t: Tutorial; onClose: () => void }) {
  const [version, setVersion] = useState<'desktop' | 'mobile'>(() => {
    const prefersPhone = typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches;
    if (prefersPhone && t.mobile) return 'mobile';
    return t.desktop ? 'desktop' : 'mobile';
  });
  const file = version === 'mobile' ? t.mobile : t.desktop;
  const tabs = [
    ...(t.desktop ? [{ value: 'desktop', label: 'On a computer' }] : []),
    ...(t.mobile ? [{ value: 'mobile', label: 'On a phone' }] : []),
  ];

  return (
    <Modal open onClose={onClose} maxWidth="max-w-4xl" contentClassName="p-0 max-h-[92dvh] overflow-hidden flex flex-col">
      <div className="flex items-start justify-between gap-3 px-4 pt-4 md:px-6 md:pt-5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-app-fg-muted">
            {t.id} · {t.series}
          </p>
          <h2 className="text-lg font-semibold text-app-fg">{t.title}</h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-app-fg-muted hover:bg-app-hover hover:text-app-fg"
        >
          <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
          </svg>
        </button>
      </div>
      {tabs.length > 1 ? (
        <div className="px-4 md:px-6">
          <Tabs value={version} onChange={(v) => setVersion(v as 'desktop' | 'mobile')} tabs={tabs} />
        </div>
      ) : null}
      <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-4 pt-3 md:px-6 md:pb-6 space-y-4">
        {file ? (
          <div
            className={
              version === 'mobile'
                ? 'mx-auto aspect-[9/16] h-[62dvh] max-w-full overflow-hidden rounded-lg bg-black'
                : 'aspect-video w-full overflow-hidden rounded-lg bg-black'
            }
          >
            <iframe
              key={file.driveFileId}
              title={`${t.title} (${version === 'mobile' ? 'phone' : 'computer'})`}
              src={driveEmbedUrl(file.driveFileId)}
              className="h-full w-full border-0"
              allow="autoplay; fullscreen"
              allowFullScreen
            />
          </div>
        ) : (
          <div className="flex h-36 w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-app-border bg-app-hover/40 text-center">
            <PlayIcon className="h-8 w-8 text-app-fg-muted/50" />
            <p className="text-sm font-medium text-app-fg">Video coming soon</p>
            <p className="px-6 text-xs text-app-fg-muted">Here is what it will cover.</p>
          </div>
        )}
        <div>
          <p className="text-sm text-app-fg">{t.summary}</p>
          <p className="mt-1 text-xs text-app-fg-muted">For: {t.audience}</p>
        </div>
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-app-fg-muted">In this video</p>
          <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-sm text-app-fg">
            {t.parts.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ol>
        </div>
        {file ? (
          <a
            href={driveViewUrl(file.driveFileId)}
            target="_blank"
            rel="noreferrer"
            className="inline-block text-sm text-brand-500 hover:text-brand-600 hover:underline"
          >
            Video not playing? Open it in Google Drive
          </a>
        ) : null}
      </div>
    </Modal>
  );
}

export function TutorialsPage({ role }: { role: string | null }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.get('q') ?? '';
  const openId = searchParams.get('video');
  const open = openId ? TUTORIALS.find((t) => t.id === openId) ?? null : null;

  // localStorage only exists in the browser: read after mount so SSR and hydration agree.
  const [watched, setWatched] = useState<Set<string>>(new Set());
  useEffect(() => setWatched(readWatched()), []);
  useEffect(() => {
    if (!open || !isPublished(open) || watched.has(open.id)) return;
    const next = new Set(watched).add(open.id);
    setWatched(next);
    try {
      window.localStorage.setItem(WATCHED_KEY, JSON.stringify([...next]));
    } catch {
      // Private mode: watched marks are a nicety, never block playback.
    }
  }, [open, watched]);

  const setParam = (key: 'q' | 'video', value: string | null) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true, preventScrollReset: true },
    );
  };

  const results = useMemo(() => (query.trim() ? searchTutorials(query) : null), [query]);
  const suggested = useMemo(() => suggestedFor(role, watched), [role, watched]);
  const bySeries = useMemo(() => {
    const groups = new Map<string, Tutorial[]>();
    for (const t of TUTORIALS) groups.set(t.series, [...(groups.get(t.series) ?? []), t]);
    return [...groups.entries()];
  }, []);
  const onOpen = (t: Tutorial) => setParam('video', t.id);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Tutorials"
        description="Short videos that show how to do things in Yannis."
        mobileInlineActions
        actions={
          TUTORIALS_DRIVE_FOLDER_URL ? (
            <a
              href={TUTORIALS_DRIVE_FOLDER_URL}
              target="_blank"
              rel="noreferrer"
              className="btn-secondary inline-flex items-center gap-1.5 text-sm"
            >
              <svg className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path d="M11 3a1 1 0 100 2h2.59l-6.3 6.3a1 1 0 101.42 1.4L15 6.42V9a1 1 0 102 0V4a1 1 0 00-1-1h-5z" />
                <path d="M5 5a2 2 0 00-2 2v8a2 2 0 002 2h8a2 2 0 002-2v-3a1 1 0 10-2 0v3H5V7h3a1 1 0 000-2H5z" />
              </svg>
              <span className="hidden sm:inline">All videos in Drive</span>
              <span className="sm:hidden">Drive</span>
            </a>
          ) : null
        }
      />

      <SearchInput
        defaultValue={query}
        onChange={(v) => setParam('q', v.trim() ? v : null)}
        debounceMs={200}
        placeholder="Search, e.g. approve a discount"
        aria-label="Search tutorials"
        wrapperClassName="max-w-xl"
      />

      {results ? (
        results.length > 0 ? (
          <section className="space-y-2">
            <p className="text-sm text-app-fg-muted">
              {results.length} {results.length === 1 ? 'video' : 'videos'} for “{query.trim()}”
            </p>
            <div className="grid gap-2 md:grid-cols-2">
              {results.map((t) => (
                <TutorialCard key={t.id} t={t} watched={watched.has(t.id)} onOpen={onOpen} />
              ))}
            </div>
          </section>
        ) : (
          <EmptyState
            title="No video for that yet"
            description="Try another word, or ask your head of department."
            variant="card"
          />
        )
      ) : (
        <>
          {suggested.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold text-app-fg">Suggested for you</h2>
              <div className="card !p-2 divide-y divide-app-border md:hidden">
                {suggested.map((t) => (
                  <TutorialRow key={t.id} t={t} watched={watched.has(t.id)} onOpen={onOpen} />
                ))}
              </div>
              <div className="hidden gap-2 md:grid md:grid-cols-3">
                {suggested.map((t) => (
                  <TutorialCard key={t.id} t={t} watched={watched.has(t.id)} onOpen={onOpen} />
                ))}
              </div>
            </section>
          ) : null}
          <div className="space-y-3">
            {bySeries.map(([series, list], i) => (
              <SeriesSection
                key={series}
                series={series}
                list={list}
                watched={watched}
                defaultOpen={i === 0}
                onOpen={onOpen}
              />
            ))}
          </div>
        </>
      )}

      {open ? <TutorialPlayer key={open.id} t={open} onClose={() => setParam('video', null)} /> : null}
    </div>
  );
}
