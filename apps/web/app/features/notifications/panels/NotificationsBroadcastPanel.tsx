import { useFetcher } from '@remix-run/react';
import { useState, useId, useRef, useEffect, useCallback } from 'react';
import { Button } from '~/components/ui/button';
import { FormSelect } from '~/components/ui/form-select';
import { SearchInput } from '~/components/ui/search-input';
import { TextInput } from '~/components/ui/text-input';
import { Textarea } from '~/components/ui/textarea';
import { InlineNotification } from '~/components/ui/inline-notification';
import { PageNotification } from '~/components/ui/page-notification';
import { humanizeZodIssuesString } from '~/lib/api-error';
import { UserPicker, type UserResult } from './PushUserPicker';

// ─── Constants ───────────────────────────────────────────────────────────────

const PAGE_SIZE = 20;
const TITLE_MAX = 80;
const BODY_MAX = 120;

// ─── Role helpers ─────────────────────────────────────────────────────────────

type RoleOption = { value: string; label: string };

const ALL_ROLES: RoleOption[] = [
  { value: 'SUPER_ADMIN', label: 'Super Admin' },
  { value: 'BRANCH_ADMIN', label: 'Branch Admin' },
  { value: 'HEAD_OF_MARKETING', label: 'Head of Marketing' },
  { value: 'MEDIA_BUYER', label: 'Media Buyer' },
  { value: 'HEAD_OF_CS', label: 'Head of CS' },
  { value: 'CS_CLOSER', label: 'Sales Closer' },
  { value: 'FINANCE_OFFICER', label: 'Finance Officer' },
  { value: 'HEAD_OF_LOGISTICS', label: 'Head of Logistics' },
  { value: 'LOGISTICS_MANAGER', label: 'Logistics Manager' },
  { value: 'TPL_MANAGER', label: '3PL Manager' },
  { value: 'STOCK_MANAGER', label: 'Stock Manager' },
  { value: 'HR_MANAGER', label: 'HR Manager' },
  { value: 'SUPPORT', label: 'Support' },
  { value: 'AUDITOR', label: 'Auditor' },
];

const ROLE_LABELS: Record<string, string> = Object.fromEntries(ALL_ROLES.map((r) => [r.value, r.label]));

function getRolesForActor(actorRole: string): RoleOption[] {
  switch (actorRole) {
    case 'HEAD_OF_CS':
      return ALL_ROLES.filter((r) => r.value === 'CS_CLOSER');
    case 'HEAD_OF_MARKETING':
      return ALL_ROLES.filter((r) => r.value === 'MEDIA_BUYER');
    case 'HEAD_OF_LOGISTICS':
      return ALL_ROLES.filter((r) =>
        ['HEAD_OF_LOGISTICS', 'LOGISTICS_MANAGER', 'TPL_MANAGER', 'STOCK_MANAGER'].includes(r.value),
      );
    default:
      return ALL_ROLES;
  }
}

// ─── Types ───────────────────────────────────────────────────────────────────

type TargetType = 'ALL' | 'ROLE' | 'USER';


export interface NotificationsBroadcastPanelProps {
  actorRole: string;
}


// ─── Main panel ───────────────────────────────────────────────────────────────

export function NotificationsBroadcastPanel({ actorRole }: NotificationsBroadcastPanelProps) {
  const fetcher = useFetcher<{
    success?: boolean;
    recipientCount?: number;
    pushDeliveryCount?: number;
    error?: string;
  }>();
  const titleId = useId();
  const bodyId = useId();

  const [targetType, setTargetType] = useState<TargetType>('ALL');
  const [targetRole, setTargetRole] = useState('');
  const [targetUser, setTargetUser] = useState<UserResult | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [dismissedSuccess, setDismissedSuccess] = useState(false);

  const isSubmitting = fetcher.state !== 'idle';
  const actionData = fetcher.data;
  const availableRoles = getRolesForActor(actorRole);

  useEffect(() => {
    if (actionData?.success) setDismissedSuccess(false);
  }, [actionData?.success]);

  const canSubmit =
    title.length > 0 &&
    title.length <= TITLE_MAX &&
    body.length <= BODY_MAX &&
    (targetType !== 'ROLE' || targetRole !== '') &&
    (targetType !== 'USER' || targetUser !== null);

  const radioPillClass =
    'flex cursor-pointer items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition-colors border-app-border bg-app-elevated text-app-fg ' +
    'has-[:checked]:border-brand-500 has-[:checked]:bg-brand-500/10 has-[:checked]:text-brand-700 ' +
    'dark:has-[:checked]:border-brand-400 dark:has-[:checked]:bg-brand-900/30 dark:has-[:checked]:text-brand-300';

  const selectClass =
    'block w-full rounded-lg border border-app-border bg-app-elevated py-2 pl-3 pr-8 text-sm text-app-fg focus:outline-none focus:ring-2 focus:ring-brand-500';

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-app-fg">Broadcast push</h2>
        <p className="mt-0.5 text-xs text-app-fg-muted">
          Send a message to staff phones and browsers that have notifications on.
        </p>
      </div>

      {actionData?.success && !dismissedSuccess && (
        <PageNotification
          variant="success"
          title="Broadcast sent"
          message={[
            `Sent to ${actionData.recipientCount} ${actionData.recipientCount !== 1 ? 'people' : 'person'}.`,
            typeof actionData.pushDeliveryCount === 'number' && actionData.pushDeliveryCount > 0
              ? `It reached ${actionData.pushDeliveryCount} device${actionData.pushDeliveryCount !== 1 ? 's' : ''}.`
              : actionData.pushDeliveryCount === 0 && (actionData.recipientCount ?? 0) > 0
                ? 'No device got it: nobody chosen has notifications turned on.'
                : '',
          ].filter(Boolean).join(' ')}
          durationMs={3000}
          onDismiss={() => setDismissedSuccess(true)}
        />
      )}

      {actionData?.error ? (
        <InlineNotification variant="danger" message={humanizeZodIssuesString(actionData.error)} />
      ) : null}

      <div className="grid gap-4 lg:grid-cols-12 lg:items-start">
        <div className="space-y-4 lg:col-span-7 min-w-0">
          <fetcher.Form method="post" className="space-y-4">
            <input type="hidden" name="intent" value="broadcast" />
            {targetType === 'USER' && targetUser && (
              <input type="hidden" name="targetUserId" value={targetUser.id} />
            )}

            {/* ── Audience card ── */}
            <div className="card overflow-visible p-0">
              <div className="px-4 py-3 border-b border-app-border">
                <h3 className="text-sm font-semibold text-app-fg">Audience</h3>
                <p className="text-xs text-app-fg-muted">Who receives this push.</p>
              </div>

              <div className="space-y-3 px-4 py-3">
                {/* Target type pills */}
                <div className="grid grid-cols-3 gap-2 sm:flex sm:flex-wrap">
                  {(
                    [
                      { value: 'ALL', label: 'Everyone' },
                      { value: 'ROLE', label: 'By role' },
                      { value: 'USER', label: 'One user' },
                    ] as { value: TargetType; label: string }[]
                  ).map(({ value, label }) => (
                    <label key={value} className={radioPillClass}>
                      <input
                        type="radio"
                        name="targetType"
                        value={value}
                        checked={targetType === value}
                        onChange={() => {
                          setTargetType(value);
                          setTargetUser(null);
                          setTargetRole('');
                        }}
                        className="sr-only"
                      />
                      {label}
                    </label>
                  ))}
                </div>

                {targetType === 'ROLE' && (
                  <div>
                    <FormSelect
                      id="broadcast-role"
                      name="targetRole"
                      label="Role"
                      value={targetRole}
                      onChange={(e) => setTargetRole(e.target.value)}
                      placeholder="Select a role…"
                      options={availableRoles.map((r) => ({ value: r.value, label: r.label }))}
                      className={selectClass}
                    />
                  </div>
                )}

                {targetType === 'USER' && (
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <label className="text-sm font-medium text-app-fg-muted">User</label>
                      {targetUser && !targetUser.hasPushSubscription && (
                        <span className="text-xs text-amber-600 dark:text-amber-400">
                          Not connected, may not receive push
                        </span>
                      )}
                    </div>
                    <UserPicker value={targetUser} onChange={setTargetUser} />
                  </div>
                )}
              </div>
            </div>

            {/* ── Message card ── */}
            <div className="card overflow-hidden p-0">
              <div className="px-4 py-3 border-b border-app-border">
                <h3 className="text-sm font-semibold text-app-fg">Message</h3>
                <p className="text-xs text-app-fg-muted">Shown on the lock screen.</p>
              </div>
              <div className="space-y-3 px-4 py-3">
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label htmlFor={titleId} className="text-sm font-medium text-app-fg-muted">
                      Title
                    </label>
                    <span
                      className={`text-xs tabular-nums ${title.length > TITLE_MAX ? 'text-danger-500' : 'text-app-fg-muted'}`}
                    >
                      {title.length}/{TITLE_MAX}
                    </span>
                  </div>
                  <TextInput
                    id={titleId}
                    type="text"
                    name="title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    maxLength={TITLE_MAX}
                    placeholder="Short headline…"
                  />
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label htmlFor={bodyId} className="text-sm font-medium text-app-fg-muted">
                      Body
                    </label>
                    <span
                      className={`text-xs tabular-nums ${body.length > BODY_MAX ? 'text-danger-500' : 'text-app-fg-muted'}`}
                    >
                      {body.length}/{BODY_MAX}
                    </span>
                  </div>
                  <Textarea
                    id={bodyId}
                    name="body"
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    maxLength={BODY_MAX}
                    rows={4}
                    placeholder="Supporting text…"
                    showCount
                    className="min-h-[100px] resize-y"
                  />
                </div>
              </div>
            </div>

            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={!canSubmit}
              loading={isSubmitting}
              loadingText="Sending…"
            >
              Send push
            </Button>
          </fetcher.Form>
        </div>

        {/* ── Preview — hidden on mobile, visible from lg ── */}
        <div className="hidden lg:block lg:col-span-5">
          <div className="card overflow-hidden p-0 lg:sticky lg:top-4">
            <div className="border-b border-app-border px-5 py-4">
              <h3 className="text-sm font-semibold text-app-fg">Preview</h3>
              <p className="mt-0.5 text-xs text-app-fg-muted">Approximate device appearance.</p>
            </div>
            <div className="px-5 py-4">
              <NotificationPreview title={title} body={body} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Notification preview widget ─────────────────────────────────────────────

function NotificationPreview({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-2xl border border-app-border bg-app-hover/80 p-3">
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-micro font-medium text-app-fg-muted">9:41</span>
        <div className="flex items-center gap-1 text-app-fg-muted">
          <svg className="h-2.5 w-2.5" fill="currentColor" viewBox="0 0 24 24" aria-hidden>
            <path d="M1.5 8.353c6.075-5.804 15.426-5.804 21.5 0l-1.835 1.836a12.75 12.75 0 00-17.83 0L1.5 8.353z" />
            <path d="M5.096 12.04a9.75 9.75 0 0113.808 0l-1.835 1.835a7.25 7.25 0 00-10.138 0L5.096 12.04z" />
            <circle cx="12" cy="17.5" r="2" />
          </svg>
          <svg className="h-2.5 w-3.5" fill="currentColor" viewBox="0 0 24 24" aria-hidden>
            <rect x="2" y="7" width="18" height="10" rx="2" />
            <path d="M22 11v2a1 1 0 000-2z" />
          </svg>
        </div>
      </div>
      <div className="rounded-xl border border-app-border bg-app-elevated px-3 py-2.5 shadow-card dark:shadow-none">
        <div className="mb-1.5 flex items-center gap-1.5">
          <div className="flex h-4 w-4 items-center justify-center rounded-sm bg-brand-500">
            <span className="text-2xs font-bold text-white">Y</span>
          </div>
          <span className="text-micro font-semibold uppercase tracking-wide text-app-fg-muted">Yannis EOSE</span>
          <span className="ml-auto text-micro text-app-fg-muted">now</span>
        </div>
        <p className="text-sm font-semibold leading-snug text-app-fg">
          {title || <span className="text-app-fg-muted">Notification title</span>}
        </p>
        <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-app-fg-muted">
          {body || <span className="text-app-fg-muted/80">Body text appears here…</span>}
        </p>
      </div>
    </div>
  );
}
