import type { LoaderFunctionArgs } from '@remix-run/node';
import { json } from '@remix-run/node';
import { apiRequest, getSessionCookie, requirePermissionOrRoles } from '~/lib/api.server';

/** Ledger lines a bank statement line could match (Bank Reconciliation > Match). */
export interface BankReconCandidate {
  id: string;
  postingDate: string;
  amount: number;
  description: string;
  exact: boolean;
}

export async function loader({ request }: LoaderFunctionArgs) {
  await requirePermissionOrRoles(request, {
    roles: ['SUPER_ADMIN', 'ADMIN', 'FINANCE_OFFICER', 'ACCOUNTANT'],
    permission: 'accounting.read',
  });
  const lineId = new URL(request.url).searchParams.get('lineId') ?? '';
  if (!lineId) return json({ candidates: [] as BankReconCandidate[] });
  const res = await apiRequest<unknown>(
    `/trpc/generalLedger.bankReconMatchCandidates?input=${encodeURIComponent(JSON.stringify({ lineId }))}`,
    { method: 'GET', cookie: getSessionCookie(request) },
  );
  if (!res.ok) return json({ candidates: [] as BankReconCandidate[], error: 'Could not load ledger lines' });
  const candidates = (res.data as { result?: { data?: BankReconCandidate[] } })?.result?.data ?? [];
  return json({ candidates });
}
