import type { LoaderFunctionArgs } from '@remix-run/node';
import { json } from '@remix-run/node';
import { apiRequest, getCurrentUser, getSessionCookie } from '~/lib/api.server';
import type { TypedInDetails } from '~/components/ui/typed-in-tag';

/** Details behind the red "Typed in" tag (Marketing Orders). Counts only, never phones. */
export async function loader({ request }: LoaderFunctionArgs) {
  const user = await getCurrentUser(request);
  if (!user) return json({ details: null, error: 'Unauthorized' }, { status: 401 });
  const orderId = new URL(request.url).searchParams.get('orderId')?.trim() ?? '';
  if (!/^[0-9a-f-]{32,36}$/i.test(orderId)) return json({ details: null, error: 'orderId is required' }, { status: 400 });
  const res = await apiRequest<unknown>(
    `/trpc/orders.typedInDetails?input=${encodeURIComponent(JSON.stringify({ orderId }))}`,
    { method: 'GET', cookie: getSessionCookie(request) },
  );
  if (!res.ok) return json({ details: null, error: 'Could not load the details' });
  const details = (res.data as { result?: { data?: TypedInDetails | null } })?.result?.data ?? null;
  return json({ details, error: null as string | null });
}
