import { Link, useLocation } from '@remix-run/react';
import { tutorialForPath } from '~/features/tutorials/catalog';

/**
 * "How it works" link beside a page title, shown only when a published tutorial
 * explains the current page. Rendered by PageHeader, so every page gets it.
 */
export function TutorialHint() {
  const { pathname } = useLocation();
  const t = tutorialForPath(pathname);
  if (!t) return null;
  return (
    <Link
      to={`/admin/tutorials?video=${t.id}`}
      prefetch="intent"
      title={`Watch: ${t.title}`}
      aria-label={`Watch the tutorial: ${t.title}`}
      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-app-border px-2 text-xs font-medium text-app-fg-muted transition-colors hover:border-brand-400 hover:text-brand-600"
    >
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M8 5.14v13.72a1 1 0 001.5.86l11-6.86a1 1 0 000-1.72l-11-6.86A1 1 0 008 5.14z" />
      </svg>
      <span className="hidden md:inline">How it works</span>
    </Link>
  );
}
