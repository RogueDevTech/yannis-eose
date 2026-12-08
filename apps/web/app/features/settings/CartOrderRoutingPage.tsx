import { useState } from 'react';
import { useFetcher } from '@remix-run/react';
import { PageHeader } from '~/components/ui/page-header';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { CompactTable } from '~/components/ui/compact-table';
import { Modal } from '~/components/ui/modal';
import { Button } from '~/components/ui/button';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { TextInput } from '~/components/ui/text-input';
import { FormSelect } from '~/components/ui/form-select';
import { useCurrenciesCatalog, useHasMultipleCurrencies } from '~/contexts/currencies-catalog-context';
import { StatusBadge } from '~/components/ui/status-badge';
import { TableActionButton } from '~/components/ui/table-action-button';
import { EmptyState } from '~/components/ui/empty-state';
import { useFetcherToast } from '~/components/ui/toast';
import { useCloseOnFetcherSuccess } from '~/hooks/useCloseOnFetcherSuccess';

// ── Types ────────────────────────────────────────────────────────────

interface RoutingRule {
  id: string;
  name: string;
  sourceBranchId: string | null;
  sourceBranchName: string | null;
  targetBranchId: string | null;
  targetBranchName: string | null;
  teamId: string | null;
  teamName: string | null;
  /** Multi-country: currency this rule targets. null = any country. */
  currencyCode: string | null;
  priority: number;
  enabled: boolean;
}

interface Branch { id: string; name: string; status?: string }
interface Team { id: string; name: string | null; department: string }

interface Props {
  rules: RoutingRule[];
  branches: Branch[];
  teams?: Team[];
}

// ── Component ───────────────────────────────────────────────────────

export function CartOrderRoutingPage({ rules, branches, teams = [] }: Props) {
  const [editRule, setEditRule] = useState<RoutingRule | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RoutingRule | null>(null);

  return (
    <div>
      <PageHeader
        title="Cart order routing"
        description="Configure which branch receives cart orders pulled from abandoned carts."
        backTo="/admin/settings"
        mobileInlineActions
        actions={
          <PageHeaderMobileTools
            sheetTitle="Actions"
            triggerAriaLabel="Cart routing actions"
            showMobileRefresh={false}
            desktopActions
            desktopActionsLabel="Actions"
            desktop={null}
            sheet={({ closeSheet }) => (
              <Button
                className="h-12 w-full justify-center"
                onClick={() => {
                  closeSheet();
                  setShowCreate(true);
                }}
              >
                Add rule
              </Button>
            )}
          />
        }
      />

      <MobileDateFilterRow hideDate />

      <RulesTab
        rules={rules}
        onEdit={setEditRule}
        onDelete={setDeleteTarget}
      />

      {(showCreate || editRule) && (
        <RuleFormModal
          rule={editRule}
          branches={branches}
          teams={teams}
          onClose={() => { setShowCreate(false); setEditRule(null); }}
        />
      )}

      {deleteTarget && (
        <DeleteConfirmModal
          rule={deleteTarget}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}

// ── Rules Tab ───────────────────────────────────────────────────────

function RulesTab({
  rules,
  onEdit,
  onDelete,
}: {
  rules: RoutingRule[];
  onEdit: (r: RoutingRule) => void;
  onDelete: (r: RoutingRule) => void;
}) {
  // Multi-country: only surface the country once the company runs 2+ active
  // currencies, matching the picker's visibility in the rule form.
  const currencies = useCurrenciesCatalog();
  const showCurrency = useHasMultipleCurrencies();

  /** Country label for a rule: the country name for its currency, or "Any
   *  country" for a NULL catch-all. */
  const countryLabelForRule = (r: RoutingRule): string => {
    if (!r.currencyCode) return 'Any country';
    const code = r.currencyCode.toUpperCase();
    return currencies.find((c) => c.code.toUpperCase() === code)?.countryName ?? code;
  };

  if (rules.length === 0) {
    return (
      <EmptyState
        title="No routing rules"
        description="Cart orders will use the campaign's branch as fallback. Add a rule to route them to a specific branch."
      />
    );
  }

  return (
    <>
      {/* Mobile cards */}
      <div className="flex flex-col gap-2 sm:hidden">
        {rules.map((r) => (
          <button
            key={r.id}
            type="button"
            className="w-full rounded-lg border border-gray-200 bg-white p-3 text-left dark:border-gray-700 dark:bg-gray-800"
            onClick={() => onEdit(r)}
          >
            <div className="flex items-center justify-between">
              <span className="font-medium text-sm">{r.name}</span>
              <StatusBadge status={r.enabled ? 'ACTIVE' : 'INACTIVE'} />
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
              <span>
                {r.sourceBranchName ?? 'All branches'} → {r.targetBranchName ?? 'Form branch'}
              </span>
              {showCurrency && (
                <span className="shrink-0 rounded-full bg-app-hover px-1.5 py-0.5 text-[10px] font-medium text-app-fg">
                  {countryLabelForRule(r)}
                </span>
              )}
            </div>
            <div className="mt-1 text-xs text-gray-400">Priority: {r.priority}</div>
          </button>
        ))}
      </div>

      {/* Desktop table */}
      <div className="hidden sm:block">
        <CompactTable
          rowKey={(r: RoutingRule) => r.id}
          columns={[
            { key: 'priority', header: '#', render: (r: RoutingRule) => <span className="text-xs text-app-fg-muted">{r.priority}</span>, className: 'w-12 text-center' },
            { key: 'name', header: 'Rule Name', render: (r: RoutingRule) => <span className="font-medium text-sm">{r.name}</span> },
            { key: 'source', header: 'Source', render: (r: RoutingRule) => r.sourceBranchName ?? 'All branches' },
            { key: 'target', header: 'Target', render: (r: RoutingRule) => r.targetBranchName ?? 'Form branch' },
            ...(showCurrency
              ? [{ key: 'country', header: 'Country', render: (r: RoutingRule) => countryLabelForRule(r) }]
              : []),
            { key: 'enabled', header: '', render: (r: RoutingRule) => <StatusBadge status={r.enabled ? 'ACTIVE' : 'INACTIVE'} /> },
            {
              key: 'actions', header: '',
              render: (r: RoutingRule) => (
                <div className="flex gap-1">
                  <TableActionButton onClick={() => onEdit(r)}>Edit</TableActionButton>
                  <TableActionButton variant="danger" onClick={() => onDelete(r)}>Delete</TableActionButton>
                </div>
              ),
            },
          ]}
          rows={rules}
        />
      </div>
    </>
  );
}

// ── Rule Form Modal ─────────────────────────────────────────────────

function RuleFormModal({
  rule,
  branches,
  teams = [],
  onClose,
}: {
  rule: RoutingRule | null;
  branches: Branch[];
  teams?: Team[];
  onClose: () => void;
}) {
  const isEdit = !!rule;
  const fetcher = useFetcher();
  useFetcherToast(fetcher.data, { successMessage: isEdit ? 'Rule updated' : 'Rule created' });
  useCloseOnFetcherSuccess(fetcher, onClose);

  const [name, setName] = useState(rule?.name ?? '');
  const [sourceBranchId, setSourceBranchId] = useState<string | null>(rule?.sourceBranchId ?? null);
  const [targetBranchId, setTargetBranchId] = useState<string | null>(rule?.targetBranchId ?? null);
  const [teamId, setTeamId] = useState<string | null>(rule?.teamId ?? null);
  const [currencyCode, setCurrencyCode] = useState<string>(rule?.currencyCode ?? '');
  const [priority, setPriority] = useState(String(rule?.priority ?? 0));
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);

  // Multi-country: only expose the country picker once the company runs 2+
  // active currencies. Options deduped by code (catalog repeats per company).
  const currencies = useCurrenciesCatalog();
  const showCurrency = useHasMultipleCurrencies();
  const currencyOptions = (() => {
    const seen = new Set<string>();
    const opts = [{ value: '', label: 'Any country' }];
    for (const c of currencies) {
      if (!c.active) continue;
      const code = c.code.toUpperCase();
      if (seen.has(code)) continue;
      seen.add(code);
      opts.push({ value: code, label: c.countryName ? `${c.countryName} (${code})` : code });
    }
    return opts;
  })();

  const branchOptions = branches
    .filter((b) => !b.status || b.status === 'ACTIVE')
    .map((b) => ({ value: b.id, label: b.name }));

  const handleSubmit = () => {
    const payload: Record<string, unknown> = {
      name,
      sourceBranchId: sourceBranchId || null,
      targetBranchId: targetBranchId || null,
      teamId: teamId || null,
      // '' = any country (null). Only meaningful with 2+ currencies.
      currencyCode: currencyCode || null,
      priority: parseInt(priority, 10) || 0,
      enabled,
    };
    if (isEdit) payload.ruleId = rule.id;

    fetcher.submit(
      { intent: isEdit ? 'updateRule' : 'createRule', json: JSON.stringify(payload) },
      { method: 'POST' },
    );
  };

  return (
    <Modal open onClose={onClose} maxWidth="max-w-lg">
      <div className="border-b border-app-border px-4 pt-4 pb-3">
        <h2 className="text-lg font-semibold text-app-fg">{isEdit ? 'Edit routing rule' : 'New routing rule'}</h2>
      </div>
      <div className="space-y-4 p-4">
        <TextInput
          label="Rule name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder='e.g. "Lagos carts to Lagos CS"'
        />

        <SearchableSelect
          label="Source branch (marketing)"
          placeholder="All branches (no filter)"
          options={branchOptions}
          value={sourceBranchId ?? ''}
          onChange={(v) => setSourceBranchId(v || null)}
          clearable
        />
        <p className="text-xs text-gray-500 dark:text-gray-400 -mt-2">
          Only route carts from campaigns in this branch. Leave empty to match all.
        </p>

        <SearchableSelect
          label="Target branch (CS)"
          placeholder="Keep on the form's branch"
          options={branchOptions}
          value={targetBranchId ?? ''}
          onChange={(v) => setTargetBranchId(v || null)}
          clearable
        />
        <p className="text-xs text-gray-500 dark:text-gray-400 -mt-2">
          Route matching cart orders to this branch. Leave empty to keep them on the form's branch.
        </p>

        {showCurrency && currencyOptions.length > 1 && (
          <>
            <FormSelect
              label="Country"
              value={currencyCode}
              onChange={(e) => setCurrencyCode(e.target.value)}
              options={currencyOptions}
            />
            <p className="text-xs text-gray-500 dark:text-gray-400 -mt-2">
              Only route carts of this country's currency. A country-specific rule wins over an Any country rule.
            </p>
          </>
        )}

        {teams.length > 0 && (
          <>
            <SearchableSelect
              label="Target team (optional)"
              placeholder="Any closer in the branch"
              options={teams
                .filter((t) => !targetBranchId || t.department === 'CS')
                .map((t) => ({ value: t.id, label: t.name || 'Unnamed team' }))}
              value={teamId ?? ''}
              onChange={(v) => setTeamId(v || null)}
              clearable
            />
            <p className="text-xs text-gray-500 dark:text-gray-400 -mt-2">
              Auto-assign only to closers in this team. Leave empty for any closer in the branch.
            </p>
          </>
        )}

        <TextInput
          label="Priority"
          type="number"
          value={priority}
          onChange={(e) => setPriority(e.target.value)}
          placeholder="0"
        />
        <p className="text-xs text-gray-500 dark:text-gray-400 -mt-2">
          Higher number = evaluated first. First matching rule wins.
        </p>

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="h-4 w-4 rounded border-gray-300"
          />
          Enabled
        </label>
      </div>
      <div className="flex justify-end gap-2 border-t border-app-border px-4 py-3">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button
          onClick={handleSubmit}
          disabled={!name.trim() || fetcher.state !== 'idle'}
        >
          {fetcher.state !== 'idle' ? 'Saving…' : isEdit ? 'Save' : 'Create'}
        </Button>
      </div>
    </Modal>
  );
}

// ── Delete Confirm Modal ────────────────────────────────────────────

function DeleteConfirmModal({
  rule,
  onClose,
}: {
  rule: RoutingRule;
  onClose: () => void;
}) {
  const fetcher = useFetcher();
  useFetcherToast(fetcher.data, { successMessage: 'Rule deleted' });
  useCloseOnFetcherSuccess(fetcher, onClose);

  // Multi-country: name the country this rule covers so it is clear which
  // scope stops routing. Other countries' rules are untouched.
  const currencies = useCurrenciesCatalog();
  const showCurrency = useHasMultipleCurrencies();
  const countryLabel =
    showCurrency && rule.currencyCode
      ? currencies.find((c) => c.code.toUpperCase() === rule.currencyCode!.toUpperCase())?.countryName ??
        rule.currencyCode
      : null;

  return (
    <Modal open onClose={onClose} maxWidth="max-w-sm">
      <div className="p-4">
        <h2 className="text-lg font-semibold text-app-fg">Delete routing rule</h2>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
          Delete rule <strong>{rule.name}</strong>?{' '}
          {countryLabel
            ? `${countryLabel} cart orders will no longer be routed by this rule. Other countries' rules stay in place.`
            : 'Cart orders will no longer be routed by this rule.'}
        </p>
      </div>
      <div className="flex justify-end gap-2 border-t border-app-border px-4 py-3">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button
          variant="danger"
          onClick={() =>
            fetcher.submit({ intent: 'deleteRule', ruleId: rule.id }, { method: 'POST' })
          }
          disabled={fetcher.state !== 'idle'}
        >
          {fetcher.state !== 'idle' ? 'Deleting…' : 'Delete'}
        </Button>
      </div>
    </Modal>
  );
}
