import { useEffect, useState } from 'react';
import { useRouteLoaderData } from '@remix-run/react';

type BranchEntry = { id: string; name: string };

/** Branch id -> name, from the admin layout's (streamed) branch list. Empty until it resolves. */
export function useBranchNames(): Record<string, string> {
  const data = useRouteLoaderData('routes/admin') as
    | { branches?: Promise<BranchEntry[]> | BranchEntry[] }
    | undefined;
  const source = data?.branches;
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    let live = true;
    Promise.resolve(source)
      .then((list) => {
        if (!live || !Array.isArray(list)) return;
        setNames(Object.fromEntries(list.map((b) => [b.id, b.name])));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [source]);
  return names;
}
