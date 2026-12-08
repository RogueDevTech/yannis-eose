import type { MetaFunction } from '@remix-run/node';
import { useRouteLoaderData } from '@remix-run/react';
import { TutorialsPage } from '~/features/tutorials/TutorialsPage';

export const meta: MetaFunction = () => [{ title: 'Tutorials · Yannis EOSE' }];

/** Static catalog, no data to load: the admin layout already signed the user in. */
export default function TutorialsRoute() {
  const adminData = useRouteLoaderData('routes/admin') as { user?: { role?: string } } | undefined;
  return <TutorialsPage role={adminData?.user?.role ?? null} />;
}
