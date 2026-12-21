import { json } from '@remix-run/node';
import { apiRequest } from '~/lib/api.server';
import { extractApiErrorMessage } from '~/lib/api-error';

/** Read the Add Account form. */
export function readCreateAccountForm(formData: FormData) {
  return {
    code: formData.get('code')?.toString() ?? '',
    name: formData.get('name')?.toString() ?? '',
    rootType: formData.get('rootType')?.toString() ?? '',
    accountType: formData.get('accountType')?.toString() || null,
    isGroup: formData.get('isGroup')?.toString() === 'true',
    parentAccountId: formData.get('parentAccountId')?.toString() || null,
    description: formData.get('description')?.toString() || null,
  };
}

/**
 * Edit, deactivate, reactivate and delete an account. Shared by Chart of Accounts
 * and Account Config. Returns null when the intent is something else.
 */
export async function handleAccountIntent(intent: string | undefined, formData: FormData, cookie: string) {
  const accountId = formData.get('accountId')?.toString() ?? '';
  const calls: Record<string, { procedure: string; body: object }> = {
    updateAccount: {
      procedure: 'updateAccount',
      body: {
        accountId,
        name: formData.get('name')?.toString()?.trim() ?? '',
        ...(formData.has('description') ? { description: formData.get('description')?.toString() ?? '' } : {}),
      },
    },
    deactivateAccount: { procedure: 'deactivateAccount', body: { accountId } },
    reactivateAccount: { procedure: 'reactivateAccount', body: { accountId } },
    deleteAccount: { procedure: 'deleteAccount', body: { accountId } },
  };
  const call = intent ? calls[intent] : undefined;
  if (!call) return null;
  const res = await apiRequest<unknown>(`/trpc/generalLedger.${call.procedure}`, {
    method: 'POST',
    cookie,
    body: call.body,
  });
  if (!res.ok) {
    return json({ error: extractApiErrorMessage(res.data) }, { status: 400 });
  }
  return json({ success: true });
}
