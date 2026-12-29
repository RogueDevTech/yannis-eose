import type { LoaderFunctionArgs } from '@remix-run/node';
import { redirect } from '@remix-run/node';
import { resolveAssetAccess } from '@yannis/shared';
import {
  apiRequest,
  getCurrentUser,
  getSessionCookie,
  sessionCookieHeaders,
} from '~/lib/api.server';
import { createSignedAssetDownload } from '~/lib/object-storage.server';

const PRIVATE_LINK_SECONDS = 120;
const PUBLIC_LINK_SECONDS = 3600;
// Shorter than the signed link, so a cached redirect never points to an expired one.
const PUBLIC_REDIRECT_MAX_AGE = 3000;

function refuse(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
  });
}

/**
 * `/files/<storage key>` is the address saved for every upload. The bucket is
 * private: this checks who is asking, then redirects to a short-lived signed
 * link. Product images are open to everyone because order forms show them.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const key = params['*'] ?? '';
  const access = resolveAssetAccess(key, process.env['ASSET_ENV_PREFIX']);
  if (!access) return refuse('File not found', 404);

  if (access === 'public') {
    const url = await createSignedAssetDownload(key, PUBLIC_LINK_SECONDS);
    if (!url) return refuse('File storage is not configured', 503);
    return redirect(url, {
      headers: { 'Cache-Control': `public, max-age=${PUBLIC_REDIRECT_MAX_AGE}` },
    });
  }

  const user = await getCurrentUser(request);
  if (!user) {
    if (request.headers.get('Sec-Fetch-Dest') !== 'document') return refuse('Sign in first', 401);
    const { pathname } = new URL(request.url);
    return redirect(`/auth?redirectTo=${encodeURIComponent(pathname)}`, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }

  if (access === 'import' && user.role !== 'SUPER_ADMIN' && user.role !== 'SUPPORT') {
    return refuse('You do not have access to this file', 403);
  }
  if (access === 'staff-record') {
    const res = await apiRequest<{ result?: { data?: { allowed?: boolean } } }>(
      `/trpc/onboarding.canViewStaffFile?input=${encodeURIComponent(JSON.stringify({ key }))}`,
      { method: 'GET', cookie: getSessionCookie(request) },
    );
    if (!res.ok && res.status >= 500) return refuse('Could not check access. Try again.', 503);
    const data = res.data as { result?: { data?: { allowed?: boolean } } } | null | undefined;
    if (!res.ok || data?.result?.data?.allowed !== true) {
      return refuse('You do not have access to this file', 403);
    }
  }

  const url = await createSignedAssetDownload(key, PRIVATE_LINK_SECONDS);
  if (!url) return refuse('File storage is not configured', 503);
  const headers = sessionCookieHeaders(request);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  return redirect(url, { headers });
}
