import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Link, useFetcher, useLocation, useSearchParams } from '@remix-run/react';
import { Button } from '~/components/ui/button';
import { Modal } from '~/components/ui/modal';
import { useFetcherToast } from '~/components/ui/toast';
import { PageNotification } from '~/components/ui/page-notification';
import { Tabs } from '~/components/ui/tabs';
import { usePwaInstall } from '~/hooks/usePwaInstall';
import { ROLE_LABELS } from './types';
import { useAppTheme } from '~/hooks/useAppTheme';
import { useFontScale } from '~/hooks/useFontScale';
import { APP_THEMES, previewRgb, THEME_PREVIEW_BRAND_HEX, THEME_PREVIEW_RGB } from '~/lib/theme';
import { FONT_SCALES } from '~/lib/font-scale';
import { isNotificationSoundEnabled, setNotificationSoundEnabled } from '~/lib/notification-sound-preference';
import { isAdminLevel } from '~/lib/rbac';
import { playNotificationSound } from '~/lib/notification-sound';
import { SettingsPushPanel } from './SettingsPushPanel';
import { PageHeader } from '~/components/ui/page-header';
import { ModalFetcherInlineError, useFetcherActionSurface } from '~/hooks/use-fetcher-action-surface';
import { humanizeZodIssuesString } from '~/lib/api-error';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { TextInput } from '~/components/ui/text-input';
import { NumberInput } from '~/components/ui/number-input';
import { Collapsible } from '~/components/ui/collapsible';
import { StatusBadge } from '~/components/ui/status-badge';
import { STRICT_PHONE_MODE_KEY, isStrictPhoneModeOn } from '@yannis/shared';

interface SettingsUser {
  id: string;
  name: string;
  email: string;
  role: string;
  permissions?: string[];
}

interface SystemSetting {
  key: string;
  value: Record<string, unknown>;
  updatedBy: string | null;
  updatedAt: string;
}

interface NotificationTypeConfig {
  type: string;
  label: string;
  description: string;
  mandatory: boolean;
  category: string;
  emailEnabled: boolean;
}

interface NotificationEmailConfig {
  configurable: NotificationTypeConfig[];
  mandatory: NotificationTypeConfig[];
}

interface VoipProviderInfo {
  name: 'africas_talking';
  displayName: string;
  configured: boolean;
  requiredEnvVars: string[];
  supportsBrowserClient: boolean;
}
interface VoipActiveInfo {
  enabled: boolean;
  provider: 'africas_talking';
  providerDisplayName: string;
  supportsBrowserClient: boolean;
}
export interface SettingsVoipState {
  active: VoipActiveInfo;
  providers: VoipProviderInfo[];
}

interface MyNotificationPrefItem {
  type: string;
  label: string;
  description: string;
  category: string;
  enabled: boolean;
}

interface MyNotificationPrefs {
  items: MyNotificationPrefItem[];
  preferences: Record<string, boolean>;
}

interface SettingsPageProps {
  user: SettingsUser | null;
  systemSettings?: SystemSetting[];
  notificationEmailConfig?: NotificationEmailConfig | null;
  /** SuperAdmin/Admin only: active provider + list of all providers for the picker. */
  voipState?: SettingsVoipState | null;
  /** Per-user notification preferences (visible to all roles). */
  myNotificationPrefs?: MyNotificationPrefs | null;
  /** Group name shown for SuperAdmin when scoped to a branch group. */
  activeGroupName?: string | null;
}

export type SettingsTabId =
  | 'profile'
  | 'security'
  | 'notifications'
  | 'push'
  | 'system'
  | 'orgEmails';


function ThemeAppearanceOption({
  theme: t,
  selected,
  onSelect,
}: {
  theme: (typeof APP_THEMES)[number];
  selected: boolean;
  onSelect: () => void;
}) {
  const p = t.preview;
  const preview =
    t.id === 'system' ? (
      <div
        className="mb-2 h-[4.75rem] w-full overflow-hidden rounded-lg shadow-sm ring-1 ring-black/[0.06] dark:ring-white/[0.08] flex flex-col"
        aria-hidden
      >
        <div className="flex h-2.5 w-full shrink-0">
          <div
            className="h-full w-1/2 border-b border-r border-black/[0.06]"
            style={{
              backgroundColor: previewRgb(THEME_PREVIEW_RGB.light.logoStrip),
              borderBottomColor: previewRgb(THEME_PREVIEW_RGB.light.border),
            }}
          />
          <div
            className="h-full w-1/2 border-b"
            style={{
              backgroundColor: previewRgb(THEME_PREVIEW_RGB.ink.logoStrip),
              borderBottomColor: previewRgb(THEME_PREVIEW_RGB.ink.border),
            }}
          />
        </div>
        <div className="flex min-h-0 flex-1 min-w-0">
          {([THEME_PREVIEW_RGB.light, THEME_PREVIEW_RGB.ink] as const).map((side, i) => (
            <div
              key={i}
              className={`flex w-1/2 gap-0.5 p-0.5 ${i === 0 ? 'border-r border-black/[0.06]' : ''}`}
              style={{ backgroundColor: previewRgb(side.canvas) }}
            >
              <div
                className="w-[22%] shrink-0 rounded-sm"
                style={{
                  backgroundColor: previewRgb(side.elevated),
                  boxShadow: `inset 0 0 0 1px ${previewRgb(side.border)}`,
                }}
              />
              <div
                className="relative min-w-0 flex-1 rounded-sm"
                style={{
                  backgroundColor: previewRgb(side.elevated),
                  boxShadow: `inset 0 0 0 1px ${previewRgb(side.border)}`,
                }}
              >
                <div
                  className="absolute left-1 top-1 h-0.5 w-6 max-w-[55%] rounded-full opacity-35"
                  style={{ backgroundColor: previewRgb(side.fg) }}
                />
                <div
                  className="absolute bottom-1 right-1 h-1.5 w-6 rounded-full"
                  style={{ backgroundColor: THEME_PREVIEW_BRAND_HEX }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    ) : (
      <div
        className="mb-2 h-[4.75rem] w-full overflow-hidden rounded-lg shadow-sm ring-1 ring-black/[0.06] dark:ring-white/[0.08]"
        aria-hidden
      >
        <div className="h-2.5 w-full border-b" style={{ backgroundColor: previewRgb(p.logoStrip), borderColor: previewRgb(p.border) }} />
        <div className="flex h-[calc(100%-0.625rem)] gap-1 p-1" style={{ backgroundColor: previewRgb(p.canvas) }}>
          <div
            className="w-[24%] shrink-0 rounded-sm"
            style={{
              backgroundColor: previewRgb(p.elevated),
              boxShadow: `inset 0 0 0 1px ${previewRgb(p.border)}`,
            }}
          />
          <div
            className="relative min-w-0 flex-1 rounded-sm"
            style={{
              backgroundColor: previewRgb(p.elevated),
              boxShadow: `inset 0 0 0 1px ${previewRgb(p.border)}`,
            }}
          >
            <div
              className="absolute left-1.5 top-1.5 h-1 w-9 max-w-[55%] rounded-full opacity-35"
              style={{ backgroundColor: previewRgb(p.fg) }}
            />
            <div
              className="absolute bottom-1.5 right-1.5 h-2 w-8 rounded-full"
              style={{ backgroundColor: THEME_PREVIEW_BRAND_HEX }}
            />
          </div>
        </div>
      </div>
    );
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      aria-label={`${t.label} theme`}
      className={`rounded-xl border p-2.5 text-left transition-colors ${
        selected
          ? 'border-brand-500 bg-brand-50 dark:bg-brand-900/30 ring-1 ring-brand-500/30'
          : 'border-app-border hover:bg-app-hover/50'
      }`}
    >
      {preview}
      <span
        className={`text-sm font-medium ${
          selected ? 'text-brand-800 dark:text-brand-200' : 'text-app-fg-muted'
        }`}
      >
        {t.label}
      </span>
    </button>
  );
}

function tabLabel(tab: SettingsTabId): string {
  switch (tab) {
    case 'profile':
      return 'Profile';
    case 'security':
      return 'Security';
    case 'notifications':
      return 'Notifications';
    case 'push':
      return 'Push';
    case 'system':
      return 'System';
    case 'orgEmails':
      return 'Org email';
    default:
      return tab;
  }
}

const NOTIFICATION_CATEGORY_LABELS: Record<string, string> = {
  orders: 'Orders',
  marketing: 'Marketing',
  finance: 'Finance',
  logistics: 'Logistics',
  hr: 'Payroll & HR',
  approvals: 'Approvals',
  account: 'Account',
};

function NotificationPreferenceToggle({
  checked,
  onToggle,
  ariaLabel,
}: {
  checked: boolean;
  onToggle: () => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-surface-900 ${
        checked ? 'bg-brand-600' : 'bg-app-border'
      }`}
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
    >
      <span
        className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
      />
    </button>
  );
}

export function SettingsPage({
  user,
  systemSettings = [],
  notificationEmailConfig,
  voipState,
  myNotificationPrefs,
  activeGroupName,
}: SettingsPageProps) {
  const fetcher = useFetcher();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const installAnchorRef = useRef<HTMLDivElement | null>(null);

  // Treat SUPER_ADMIN, ADMIN, and SUPPORT identically for settings visibility (System + OrgEmails tabs).
  const isSuperAdmin = isAdminLevel(user);

  const allowedTabs = useMemo((): SettingsTabId[] => {
    return isSuperAdmin
      ? ['profile', 'security', 'notifications', 'push', 'system', 'orgEmails']
      : ['profile', 'security', 'notifications', 'push'];
  }, [isSuperAdmin]);

  const resolveTab = useCallback(
    (raw: string | null): SettingsTabId => {
      if (raw && allowedTabs.includes(raw as SettingsTabId)) return raw as SettingsTabId;
      return 'profile';
    },
    [allowedTabs],
  );

  const [activeTab, setActiveTab] = useState<SettingsTabId>(() => resolveTab(searchParams.get('tab')));

  useEffect(() => {
    setActiveTab(resolveTab(searchParams.get('tab')));
  }, [searchParams, resolveTab]);

  const handleTabChange = useCallback(
    (value: string) => {
      const next = resolveTab(value);
      setActiveTab(next);
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('tab', next);
      if (next !== 'system') {
        nextParams.delete('section');
        nextParams.delete('branchId');
      }
      setSearchParams(nextParams, { replace: true });
    },
    [resolveTab, searchParams, setSearchParams],
  );
  const [profileName, setProfileName] = useState(user?.name ?? '');
  const { themeId, setTheme, activeTheme } = useAppTheme();
  const { fontScaleId, setFontScale, activeScale } = useFontScale();
  const [soundEnabled, setSoundEnabled] = useState(() =>
    typeof window !== 'undefined' ? isNotificationSoundEnabled() : true,
  );
  const { canInstall, install, canPromptInstall, isIosManualInstall, isInstalled } = usePwaInstall();

  // CS dispatch strategy: derived from settings, local state for form selection
  const csDispatchSetting = systemSettings.find((s) => s.key === 'CS_DISPATCH_STRATEGY');
  const rawStrategy = csDispatchSetting?.value?.strategy;
  const dispatchStrategyFromSettings: 'manual' | 'load_balanced' | 'performance' | 'claim' =
    rawStrategy === 'performance'
      ? 'performance'
      : rawStrategy === 'claim'
        ? 'claim'
        : rawStrategy === 'load_balanced'
          ? 'load_balanced'
          : 'manual';
  const [selectedDispatchStrategy, setSelectedDispatchStrategy] = useState<'manual' | 'load_balanced' | 'performance' | 'claim'>(dispatchStrategyFromSettings);

  // Claim cap setting
  const claimCapSetting = systemSettings.find((s) => s.key === 'CS_CLAIM_CAP');
  const claimCapFromSettings = typeof claimCapSetting?.value?.cap === 'number' ? claimCapSetting.value.cap : 2;
  const [localClaimCap, setLocalClaimCap] = useState<number>(claimCapFromSettings);

  // Marketing profitability config — target ROAS where score caps at 1.0, plus the green/red
  // threshold used by the Team page Profitability column and the Leaderboard ROAS pill.
  // Defaults: target=3x, green=2.5x (CEO directive 2026-05-03).
  const profitabilitySetting = systemSettings.find((s) => s.key === 'MARKETING_PROFITABILITY');
  const profitabilityTargetSaved =
    typeof profitabilitySetting?.value?.targetRoas === 'number' ? profitabilitySetting.value.targetRoas : 3;
  const profitabilityThresholdSaved =
    typeof profitabilitySetting?.value?.greenThreshold === 'number'
      ? profitabilitySetting.value.greenThreshold
      : 2.5;
  const [localProfitabilityTarget, setLocalProfitabilityTarget] = useState<number>(profitabilityTargetSaved);
  const [localProfitabilityThreshold, setLocalProfitabilityThreshold] = useState<number>(profitabilityThresholdSaved);

  // Strict Ad Spend Mode — blocks MBs from using the app when they have unfilled ad spend dates.
  // Default is true (enabled) — `enabled !== false` so null/missing = enabled.
  const strictAdSpendSetting = systemSettings.find((s) => s.key === 'STRICT_AD_SPEND_MODE');
  const isStrictAdSpendEnabled = strictAdSpendSetting?.value?.['enabled'] !== false;
  const [localStrictAdSpend, setLocalStrictAdSpend] = useState(isStrictAdSpendEnabled);
  const isStrictPhoneEnabled = isStrictPhoneModeOn(
    systemSettings.find((s) => s.key === STRICT_PHONE_MODE_KEY)?.value,
  );
  const [localStrictPhone, setLocalStrictPhone] = useState(isStrictPhoneEnabled);

  // Local state for notification email toggles (configurable types only)
  const [enabledTypes, setEnabledTypes] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const initial: Record<string, boolean> = {};
    notificationEmailConfig?.configurable?.forEach((c) => {
      initial[c.type] = c.emailEnabled;
    });
    setEnabledTypes(initial);
  }, [notificationEmailConfig]);

  // Local state for the per-user notification opt-out toggles. Default = enabled
  // unless the server says explicitly false. Saved as `{type: boolean}` map.
  const [myNotifEnabled, setMyNotifEnabled] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const initial: Record<string, boolean> = {};
    myNotificationPrefs?.items?.forEach((item) => {
      initial[item.type] = item.enabled;
    });
    setMyNotifEnabled(initial);
  }, [myNotificationPrefs]);

  const myNotifGroupedItems = useMemo(() => {
    const groups: Record<string, MyNotificationPrefItem[]> = {};
    (myNotificationPrefs?.items ?? []).forEach((item) => {
      const key = item.category;
      if (!groups[key]) groups[key] = [];
      groups[key].push(item);
    });
    return groups;
  }, [myNotificationPrefs]);

  const myNotifSavedMap = useMemo(() => {
    const m: Record<string, boolean> = {};
    (myNotificationPrefs?.items ?? []).forEach((item) => {
      m[item.type] = item.enabled;
    });
    return m;
  }, [myNotificationPrefs]);

  const myNotifHasChanges = useMemo(() => {
    return Object.keys(myNotifEnabled).some(
      (k) => myNotifEnabled[k] !== myNotifSavedMap[k],
    );
  }, [myNotifEnabled, myNotifSavedMap]);

  const settingsSurface = useFetcherActionSurface(fetcher);
  const actionData = fetcher.data as { error?: string; success?: boolean; message?: string } | undefined;
  const [dismissedError, setDismissedError] = useState(false);
  const [confirmSystemOpen, setConfirmSystemOpen] = useState(false);
  const systemFormRef = useRef<HTMLFormElement | null>(null);
  const [dismissedSuccess, setDismissedSuccess] = useState(false);

  const systemSettingsErrorInline =
    confirmSystemOpen && settingsSurface.errorMatchingIntent('updateSystemSettings');

  useFetcherToast(fetcher.data, {
    successMessage: 'Settings saved',
    skipErrorToast: Boolean(systemSettingsErrorInline),
  });

  useEffect(() => {
    if (actionData?.error) setDismissedError(false);
    if (actionData?.success) setDismissedSuccess(false);
  }, [actionData?.error, actionData?.success]);

  useEffect(() => {
    if (fetcher.state === 'idle' && actionData?.success) {
      setConfirmSystemOpen(false);
    }
  }, [fetcher.state, actionData?.success]);

  // Derive feature flag states from system settings
  const voipSetting = systemSettings.find((s) => s.key === 'VOIP_ENABLED');
  const isVoipEnabled = voipSetting?.value?.['enabled'] === true;

  // Local state for System tab: user can toggle all then submit once
  const [localVoipEnabled, setLocalVoipEnabled] = useState(isVoipEnabled);
  useEffect(() => {
    setLocalVoipEnabled(isVoipEnabled);
  }, [isVoipEnabled]);
  useEffect(() => {
    setSelectedDispatchStrategy(dispatchStrategyFromSettings);
  }, [dispatchStrategyFromSettings]);
  useEffect(() => {
    setLocalClaimCap(claimCapFromSettings);
  }, [claimCapFromSettings]);
  useEffect(() => {
    setLocalProfitabilityTarget(profitabilityTargetSaved);
  }, [profitabilityTargetSaved]);
  useEffect(() => {
    setLocalProfitabilityThreshold(profitabilityThresholdSaved);
  }, [profitabilityThresholdSaved]);
  useEffect(() => {
    setLocalStrictAdSpend(isStrictAdSpendEnabled);
  }, [isStrictAdSpendEnabled]);
  useEffect(() => {
    setLocalStrictPhone(isStrictPhoneEnabled);
  }, [isStrictPhoneEnabled]);

  useEffect(() => {
    if (location.hash !== '#install-app') return;
    setActiveTab('profile');
    setSearchParams({ tab: 'profile' }, { replace: true });
    requestAnimationFrame(() => {
      installAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }, [location.hash, location.pathname, setSearchParams]);

  const hasSystemChanges =
    localVoipEnabled !== isVoipEnabled ||
    selectedDispatchStrategy !== dispatchStrategyFromSettings ||
    localClaimCap !== claimCapFromSettings ||
    localProfitabilityTarget !== profitabilityTargetSaved ||
    localProfitabilityThreshold !== profitabilityThresholdSaved ||
    localStrictAdSpend !== isStrictAdSpendEnabled ||
    localStrictPhone !== isStrictPhoneEnabled;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Settings"
        description="Manage account and system settings."
        mobileInlineActions
        actions={<PageRefreshButton className="hidden md:inline-flex" />}
      />

      <MobileDateFilterRow hideDate />

      <Tabs
        value={activeTab}
        onChange={handleTabChange}
        tabs={allowedTabs.map((tab) => ({
          value: tab,
          label: tabLabel(tab),
        }))}
      />

      {actionData?.error &&
        !dismissedError &&
        !systemSettingsErrorInline && (
        <PageNotification
          variant="error"
          message={humanizeZodIssuesString(actionData.error)}
          durationMs={5000}
          onDismiss={() => setDismissedError(true)}
        />
      )}
      {actionData?.success && !dismissedSuccess && (
        <PageNotification
          variant="success"
          message={actionData.message ?? 'Settings saved.'}
          durationMs={5000}
          onDismiss={() => setDismissedSuccess(true)}
        />
      )}

      {/* Profile Tab — accordion layout matching System tab */}
      {activeTab === 'profile' && (
        <div className="space-y-4">
          {/* Account Information — open by default */}
          <div className="card">
            <Collapsible
              defaultOpen
              contentClassName="mt-4"
              trigger={
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.501 20.118a7.5 7.5 0 0 1 14.998 0A17.933 17.933 0 0 1 12 21.75c-2.676 0-5.216-.584-7.499-1.632Z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Account Information</h3>
                    <p className="text-sm text-app-fg-muted">Profile details and display name</p>
                  </div>
                </div>
              }
            >
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="rounded-lg border border-app-border p-4 space-y-4">
                  <div className="flex items-center gap-4">
                    <div className="w-14 h-14 rounded-full bg-brand-100 dark:bg-brand-700/30 flex items-center justify-center">
                      <span className="text-lg font-bold text-brand-600 dark:text-brand-400">
                        {(user?.name ?? '?').split(' ').map((n: string) => n[0]).join('').toUpperCase().slice(0, 2)}
                      </span>
                    </div>
                    <div>
                      <p className="text-base font-semibold text-app-fg">{user?.name ?? 'Unknown'}</p>
                      <p className="text-sm text-app-fg-muted">{ROLE_LABELS[user?.role ?? ''] ?? user?.role}</p>
                    </div>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-app-fg-muted uppercase tracking-wider">Email</label>
                    <p className="text-sm text-app-fg mt-1">{user?.email ?? 'Not set'}</p>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-app-fg-muted uppercase tracking-wider">Role</label>
                    <p className="text-sm text-app-fg mt-1">{ROLE_LABELS[user?.role ?? ''] ?? user?.role ?? 'Not set'}</p>
                  </div>
                </div>

                <fetcher.Form method="post" className="rounded-lg border border-app-border p-4 space-y-4">
                  <h4 className="text-sm font-semibold text-app-fg">Edit Profile</h4>
                  <input type="hidden" name="intent" value="updateProfile" />
                  <TextInput
                    id="name"
                    name="name"
                    label="Display Name"
                    type="text"
                    value={profileName}
                    onChange={(e) => setProfileName(e.target.value)}
                    required
                  />
                  <Button type="submit" variant="primary" size="sm" loading={fetcher.state === 'submitting'} loadingText="Saving...">
                    Save Changes
                  </Button>
                </fetcher.Form>
              </div>
            </Collapsible>
          </div>

          {/* Appearance */}
          <div className="card">
            <Collapsible
              contentClassName="mt-4"
              trigger={
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4.098 19.902a3.75 3.75 0 0 0 5.304 0l6.401-6.402M6.75 21A3.75 3.75 0 0 1 3 17.25V4.125C3 3.504 3.504 3 4.125 3h5.25c.621 0 1.125.504 1.125 1.125v4.072M6.75 21a3.75 3.75 0 0 0 3.75-3.75V8.197M6.75 21h13.125c.621 0 1.125-.504 1.125-1.125v-5.25c0-.621-.504-1.125-1.125-1.125h-4.072M10.5 8.197l2.88-2.88c.438-.439 1.15-.439 1.59 0l3.712 3.713c.44.44.44 1.152 0 1.59l-2.879 2.88M6.75 17.25h.008v.008H6.75v-.008Z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Appearance</h3>
                    <p className="text-sm text-app-fg-muted">Theme and text size</p>
                  </div>
                </div>
              }
            >
              <div className="space-y-6">
                <div>
                  <p className="text-xs text-app-fg-muted mb-3">
                    Current theme: <span className="font-medium text-app-fg">{activeTheme.label}</span>
                  </p>
                  <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {APP_THEMES.map((t) => (
                      <ThemeAppearanceOption
                        key={t.id}
                        theme={t}
                        selected={themeId === t.id}
                        onSelect={() => setTheme(t.id)}
                      />
                    ))}
                  </div>
                </div>

                <div>
                  <p className="text-xs text-app-fg-muted mb-3">
                    Text size: <span className="font-medium text-app-fg">{activeScale.label}</span>
                  </p>
                  <div className="grid grid-cols-3 gap-3">
                    {FONT_SCALES.map((s) => {
                      const selected = fontScaleId === s.id;
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => setFontScale(s.id)}
                          className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border px-3 py-4 transition ${
                            selected
                              ? 'border-brand-500 bg-brand-50 dark:bg-brand-900/20 ring-2 ring-brand-500/30'
                              : 'border-app-border bg-app-elevated hover:border-app-border-strong'
                          }`}
                          aria-pressed={selected}
                        >
                          <span
                            className="font-semibold text-app-fg leading-none"
                            style={{ fontSize: `${s.rootPx + 6}px` }}
                          >
                            {s.sample}
                          </span>
                          <span className="text-xs text-app-fg-muted">{s.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </Collapsible>
          </div>

          {/* Notification Sound */}
          <div className="card">
            <Collapsible
              contentClassName="mt-4"
              trigger={
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Notification Sound</h3>
                    <p className="text-sm text-app-fg-muted">{soundEnabled ? 'Sound on' : 'Sound off'}</p>
                  </div>
                </div>
              }
            >
              <div className="flex items-center justify-between rounded-lg border border-app-border px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-app-fg">{soundEnabled ? 'Sound on' : 'Sound off'}</p>
                  <p className="text-xs text-app-fg-muted mt-0.5">
                    {soundEnabled ? 'You will hear a chime for new notifications.' : 'Notifications arrive silently.'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={soundEnabled}
                  onClick={() => {
                    const next = !soundEnabled;
                    setSoundEnabled(next);
                    setNotificationSoundEnabled(next);
                    if (next) playNotificationSound();
                  }}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 ${
                    soundEnabled ? 'bg-brand-600' : 'bg-surface-300 dark:bg-surface-600'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm ring-0 transition-transform duration-200 ease-in-out ${
                      soundEnabled ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>
            </Collapsible>
          </div>

          {/* Filter Preferences — direct link, no accordion */}
          <Link
            to="/admin/settings/filter-preferences"
            prefetch="intent"
            className="card flex items-center gap-3 hover:border-brand-300 dark:hover:border-brand-700 transition-colors"
          >
            <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center shrink-0">
              <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 3c2.755 0 5.455.232 8.083.678.533.09.917.556.917 1.096v1.044a2.25 2.25 0 0 1-.659 1.591l-5.432 5.432a2.25 2.25 0 0 0-.659 1.591v2.927a2.25 2.25 0 0 1-1.244 2.013L9.75 21v-6.568a2.25 2.25 0 0 0-.659-1.591L3.659 7.409A2.25 2.25 0 0 1 3 5.818V4.774c0-.54.384-1.006.917-1.096A48.32 48.32 0 0 1 12 3Z" />
              </svg>
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="text-lg font-semibold text-app-fg">Filter Preferences</h3>
              <p className="text-sm text-app-fg-muted">Set default filters for each page</p>
            </div>
            <svg className="w-5 h-5 text-app-fg-muted shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
            </svg>
          </Link>

          {/* Install App */}
          {!isInstalled && (
            <div ref={installAnchorRef} id="install-app" className="card scroll-mt-24">
              <Collapsible
                contentClassName="mt-4"
                trigger={
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                      <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 0 0 6 3.75v16.5a2.25 2.25 0 0 0 2.25 2.25h7.5A2.25 2.25 0 0 0 18 20.25V3.75a2.25 2.25 0 0 0-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" />
                      </svg>
                    </div>
                    <div>
                      <h3 className="text-lg font-semibold text-app-fg">Install App</h3>
                      <p className="text-sm text-app-fg-muted">Add to home screen for faster access</p>
                    </div>
                  </div>
                }
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between rounded-lg border border-app-border px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-app-fg">Add to home screen</p>
                    <p className="text-xs text-app-fg-muted mt-0.5">
                      {isIosManualInstall
                        ? 'On iPhone or iPad (Safari or Chrome), use Share, then Add to Home Screen.'
                        : 'Install Yannis for faster launch and better offline behavior.'}
                    </p>
                    {isIosManualInstall ? (
                      <details className="mt-2 rounded-lg border border-app-border bg-app-hover px-2.5 py-2">
                        <summary className="cursor-pointer text-xs font-semibold text-app-fg-muted">
                          Show steps
                        </summary>
                        <ol className="mt-2 list-decimal space-y-1 pl-4 text-xs text-app-fg-muted">
                          <li>Tap Share in the browser toolbar (often at the bottom on iPhone).</li>
                          <li>Tap Add to Home Screen.</li>
                          <li>Tap Add to finish.</li>
                        </ol>
                      </details>
                    ) : null}
                  </div>
                  {isIosManualInstall ? null : (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      className="shrink-0 self-end sm:self-start"
                      disabled={!canInstall && !canPromptInstall}
                      onClick={() => void install()}
                    >
                      Install App
                    </Button>
                  )}
                </div>
              </Collapsible>
            </div>
          )}
        </div>
      )}

      {/* Security Tab */}
      {activeTab === 'security' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <fetcher.Form method="post" className="card">
            <h3 className="text-lg font-semibold text-app-fg mb-4">Change Password</h3>
            <input type="hidden" name="intent" value="changePassword" />
            <div className="space-y-4">
              <TextInput
                id="currentPassword"
                name="currentPassword"
                label="Current Password"
                type="password"
                required
                autoComplete="current-password"
              />
              <TextInput
                id="newPassword"
                name="newPassword"
                label="New Password"
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
              />
              <TextInput
                id="confirmPassword"
                name="confirmPassword"
                label="Confirm New Password"
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
              />
              <Button type="submit" variant="primary" size="sm" loading={fetcher.state === 'submitting'} loadingText="Updating...">
                Change Password
              </Button>
            </div>
          </fetcher.Form>

        </div>
      )}

      {/* Notifications Tab — per-user opt-outs (in-app + push + email gate together) */}
      {activeTab === 'notifications' && (
        <div className="space-y-6">
          <fetcher.Form method="post" className="space-y-6">
            <input type="hidden" name="intent" value="updateMyNotificationPreferences" />
            <input type="hidden" name="preferences" value={JSON.stringify(myNotifEnabled)} />

            <div className="card">
              <div className="mb-4 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                <div className="min-w-0">
                  <h3 className="text-lg font-semibold text-app-fg">My notifications</h3>
                  <p className="mt-0.5 text-sm text-app-fg-muted">
                    Choose which notifications you receive. Turning a type off stops all delivery
                    for that type: in-app, push, and email. You can turn it back on any time.
                  </p>
                </div>
                {myNotificationPrefs && myNotificationPrefs.items.length > 0 && (
                  <div className="flex w-full flex-col gap-2 sm:w-auto sm:shrink-0 sm:flex-row sm:items-center">
                    <span className="text-xs font-medium text-app-fg-muted sm:whitespace-nowrap">
                      Toggle all
                    </span>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="min-h-[2.25rem] flex-1 sm:flex-initial"
                        onClick={() => {
                          const allOn: Record<string, boolean> = {};
                          myNotificationPrefs.items.forEach((i) => {
                            allOn[i.type] = true;
                          });
                          setMyNotifEnabled(allOn);
                        }}
                      >
                        Enable all
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="min-h-[2.25rem] flex-1 sm:flex-initial"
                        onClick={() => {
                          const allOff: Record<string, boolean> = {};
                          myNotificationPrefs.items.forEach((i) => {
                            allOff[i.type] = false;
                          });
                          setMyNotifEnabled(allOff);
                        }}
                      >
                        Disable all
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {!myNotificationPrefs ? (
                <p className="text-sm text-app-fg-muted">Loading notification settings…</p>
              ) : myNotificationPrefs.items.length === 0 ? (
                <p className="text-sm text-app-fg-muted">
                  No optional notifications for your role. Action-required alerts always
                  reach you so you don&apos;t miss anything urgent.
                </p>
              ) : (
                <div className="space-y-4 sm:space-y-6">
                  {Object.keys(myNotifGroupedItems)
                    .sort()
                    .map((category) => (
                      <div key={category}>
                        <h4 className="mb-2 text-sm font-medium text-app-fg-muted sm:mb-3">
                          {NOTIFICATION_CATEGORY_LABELS[category] ?? category}
                        </h4>
                        <div className="space-y-2 sm:space-y-3">
                          {myNotifGroupedItems[category]!.map((item) => {
                            const enabled = myNotifEnabled[item.type] ?? false;
                            const aria = `Toggle notifications for ${item.label}`;
                            const flip = () =>
                              setMyNotifEnabled((prev) => ({
                                ...prev,
                                [item.type]: !prev[item.type],
                              }));
                            return (
                              <div
                                key={item.type}
                                className="rounded-lg border border-app-border px-2.5 py-2 sm:flex sm:items-center sm:justify-between sm:gap-4 sm:px-4 sm:py-3"
                              >
                                <div className="min-w-0 flex-1 sm:pr-4">
                                  <div className="flex items-start justify-between gap-2">
                                    <p className="min-w-0 flex-1 text-sm font-medium leading-snug text-app-fg">
                                      {item.label}
                                    </p>
                                    <div className="shrink-0 pt-0.5 sm:hidden">
                                      <NotificationPreferenceToggle
                                        checked={enabled}
                                        onToggle={flip}
                                        ariaLabel={aria}
                                      />
                                    </div>
                                  </div>
                                  <p className="mt-1 text-xs leading-snug text-app-fg-muted sm:mt-0.5">
                                    {item.description}
                                  </p>
                                </div>
                                <div className="hidden shrink-0 sm:flex sm:items-center">
                                  <NotificationPreferenceToggle
                                    checked={enabled}
                                    onToggle={flip}
                                    ariaLabel={aria}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}

                  <div className="flex flex-col gap-2 border-t border-app-border pt-4 sm:flex-row sm:items-center">
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      className="w-full min-h-[2.5rem] sm:w-auto"
                      disabled={!myNotifHasChanges || fetcher.state === 'submitting'}
                      loading={fetcher.state === 'submitting'}
                      loadingText="Saving..."
                    >
                      Save notification preferences
                    </Button>
                    {myNotifHasChanges && (
                      <span className="text-xs text-app-fg-muted sm:ml-3">
                        You have unsaved changes
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </fetcher.Form>
        </div>
      )}

      {activeTab === 'push' && <SettingsPushPanel userId={user?.id ?? null} />}

      {/* System Tab — grouped form: toggle VOIP, Sales routing + distribution then submit once */}
      {activeTab === 'system' && (
        <div className="space-y-4">
          {activeGroupName && isSuperAdmin && (
            <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-brand-50 dark:bg-brand-900/20 border border-brand-200 dark:border-brand-800">
              <svg className="w-4 h-4 text-brand-600 dark:text-brand-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 21h19.5m-18-18v18m10.5-18v18m6-13.5V21M6.75 6.75h.75m-.75 3h.75m-.75 3h.75m3-6h.75m-.75 3h.75m-.75 3h.75M6.75 21v-3.375c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21" />
              </svg>
              <p className="text-sm font-medium text-brand-700 dark:text-brand-300">
                Settings for: <strong>{activeGroupName}</strong>
              </p>
            </div>
          )}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {isSuperAdmin ? (
            <fetcher.Form method="post" className="contents" ref={systemFormRef}>
              <input type="hidden" name="intent" value="updateSystemSettings" />
              <input type="hidden" name="voipEnabled" value={localVoipEnabled ? 'true' : 'false'} />
              <input type="hidden" name="csDispatchStrategy" value={selectedDispatchStrategy} />
              <input type="hidden" name="claimCap" value={String(localClaimCap)} />
              <input
                type="hidden"
                name="profitabilityTargetRoas"
                value={String(localProfitabilityTarget)}
              />
              <input
                type="hidden"
                name="profitabilityGreenThreshold"
                value={String(localProfitabilityThreshold)}
              />
              <input type="hidden" name="strictAdSpendEnabled" value={String(localStrictAdSpend)} />
              <input type="hidden" name="strictPhoneEnabled" value={String(localStrictPhone)} />

              {/* VOIP Integration */}
              <div className="card lg:col-span-2">
                <Collapsible
                  contentClassName="mt-4"
                  trigger={
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                        <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 002.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 01-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 00-1.091-.852H4.5A2.25 2.25 0 002.25 4.5v2.25z" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="text-lg font-semibold text-app-fg">VOIP Integration</h3>
                        <p className="text-sm text-app-fg-muted">Africa's Talking phone-to-phone bridging for Sales closers</p>
                      </div>
                    </div>
                  }
                >
                <div className="rounded-lg border border-app-border p-4 space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex-1">
                      <div className="flex items-center gap-3 mb-1">
                        <p className="text-sm font-semibold text-app-fg">
                          VOIP Calling{voipState ? ` (${voipState.active.providerDisplayName})` : ''}
                        </p>
                        <StatusBadge status={localVoipEnabled ? 'Enabled' : 'Disabled'} />
                      </div>
                      <p className="text-xs text-app-fg-muted leading-relaxed">
                        {localVoipEnabled
                          ? voipState?.active.supportsBrowserClient === false
                            ? `Agents click Call → ${voipState.active.providerDisplayName} dials the agent's phone, then bridges to the customer. Calls are tracked and the 15-second confirm gate is enforced. Orders are locked for 15 minutes during calls.`
                            : 'Agents use the browser SDK to call customers. Calls are tracked, recorded, and the 15-second confirm gate is enforced. Orders are locked for 15 minutes during calls.'
                          : 'VOIP is off. Agents will log manual calls. Less control over the call process.'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setLocalVoipEnabled(!localVoipEnabled)}
                      className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-surface-900 ${
                        localVoipEnabled ? 'bg-brand-600' : 'bg-app-border'
                      }`}
                      disabled={fetcher.state === 'submitting'}
                      role="switch"
                      aria-checked={localVoipEnabled}
                      aria-label="Toggle VOIP"
                    >
                      <span
                        className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                          localVoipEnabled ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>

                  {/* Provider picker — separate fetcher so it submits on change rather than waiting
                      for the System tab's main Save button. Surfaces unconfigured providers with a
                      tooltip listing the env vars they need. */}
                  {voipState && (
                    <VoipProviderPicker active={voipState.active.provider} providers={voipState.providers} />
                  )}
                </div>
                </Collapsible>
              </div>

              {/* CS order routing — evaluated before distribution */}
              <div className="card lg:col-span-2">
                <Link
                  to="/admin/settings/cs-order-routing"
                  className="flex items-center gap-3"
                >
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M7.5 21 3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5"
                      />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Sales routing</h3>
                    <p className="text-sm text-app-fg-muted">
                      Which branch handles each new marketing order.
                    </p>
                  </div>
                </Link>
              </div>

              {/* CS order distribution — org default; per-squad overrides on each branch */}
              <div className="card lg:col-span-2">
                <Collapsible
                  contentClassName="mt-4"
                  trigger={
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                        <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6A2.25 2.25 0 006 3.75h2.25A2.25 2.25 0 0010.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="text-lg font-semibold text-app-fg">CS dispatch</h3>
                        <p className="text-sm text-app-fg-muted">
                          Which closer in the branch takes the order.
                        </p>
                      </div>
                    </div>
                  }
                >
                <div className="rounded-lg border border-app-border p-4">
                  <p className="text-xs text-app-fg-muted mb-3">
                    Branch admins and heads can set per-Sales-squad dispatch (manual, load-balanced, performance, claim, claim cap) under{' '}
                    <strong className="text-app-fg">Admin → Branches → branch → Sales team</strong>, keyed to the squad that services the order after routing.
                  </p>
                  <div className="space-y-3">
                    <label className="flex items-start gap-3 cursor-pointer rounded-lg border border-app-border p-4 hover:bg-app-hover/50 has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50 dark:has-[:checked]:bg-brand-700/20">
                      <input
                        type="radio"
                        name="strategy"
                        value="manual"
                        checked={selectedDispatchStrategy === 'manual'}
                        onChange={() => setSelectedDispatchStrategy('manual')}
                        className="mt-1 text-brand-600 border-app-border focus:ring-brand-500"
                      />
                      <div>
                        <p className="text-sm font-medium text-app-fg">Manual assignment</p>
                        <p className="text-xs text-app-fg-muted mt-0.5">
                          No auto-assignment. New orders sit in the Unassigned queue until Head of CS assigns them. Agents cannot claim or pull orders themselves.
                        </p>
                      </div>
                    </label>
                    <label className="flex items-start gap-3 cursor-pointer rounded-lg border border-app-border p-4 hover:bg-app-hover/50 has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50 dark:has-[:checked]:bg-brand-700/20">
                      <input
                        type="radio"
                        name="strategy"
                        value="load_balanced"
                        checked={selectedDispatchStrategy === 'load_balanced'}
                        onChange={() => setSelectedDispatchStrategy('load_balanced')}
                        className="mt-1 text-brand-600 border-app-border focus:ring-brand-500"
                      />
                      <div>
                        <p className="text-sm font-medium text-app-fg">Load balanced</p>
                        <p className="text-xs text-app-fg-muted mt-0.5">
                          Distribute by current workload: agents with fewer pending orders get new orders first. Tie-break: most idle.
                        </p>
                      </div>
                    </label>
                    <label className="flex items-start gap-3 cursor-pointer rounded-lg border border-app-border p-4 hover:bg-app-hover/50 has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50 dark:has-[:checked]:bg-brand-700/20">
                      <input
                        type="radio"
                        name="strategy"
                        value="performance"
                        checked={selectedDispatchStrategy === 'performance'}
                        onChange={() => setSelectedDispatchStrategy('performance')}
                        className="mt-1 text-brand-600 border-app-border focus:ring-brand-500"
                      />
                      <div>
                        <p className="text-sm font-medium text-app-fg">Performance</p>
                        <p className="text-xs text-app-fg-muted mt-0.5">
                          Prioritise higher performers: agents with better delivery rate and confirmation rate get more orders, even if they already have more pending. Capacity limit still applies.
                        </p>
                      </div>
                    </label>
                    <label className="flex items-start gap-3 cursor-pointer rounded-lg border border-app-border p-4 hover:bg-app-hover/50 has-[:checked]:border-brand-500 has-[:checked]:bg-brand-50 dark:has-[:checked]:bg-brand-700/20">
                      <input
                        type="radio"
                        name="strategy"
                        value="claim"
                        checked={selectedDispatchStrategy === 'claim'}
                        onChange={() => setSelectedDispatchStrategy('claim')}
                        className="mt-1 text-brand-600 border-app-border focus:ring-brand-500"
                      />
                      <div>
                        <p className="text-sm font-medium text-app-fg">Claim mode</p>
                        <p className="text-xs text-app-fg-muted mt-0.5">
                          Orders are not auto-assigned. They appear in a shared Claim Queue visible to all available agents. First agent to click "Claim" takes the order. Atomic lock prevents double-claiming.
                        </p>
                      </div>
                    </label>
                  </div>

                  {/* Claim cap — only shown when claim mode is selected */}
                  {selectedDispatchStrategy === 'claim' && (
                    <div className="mt-4 p-4 rounded-lg bg-app-hover border border-app-border">
                      <label htmlFor="claim-cap-input" className="text-xs font-medium text-app-fg-muted uppercase tracking-wider">
                        Claim cap (max orders per agent)
                      </label>
                      <p className="text-xs text-app-fg-muted mt-0.5 mb-2">
                        An agent cannot claim new orders if they already have this many unconfirmed orders. Enforced server-side.
                      </p>
                      <div className="flex items-center gap-3">
                        <NumberInput
                          id="claim-cap-input"
                          min={1}
                          max={20}
                          fallbackValue={2}
                          value={localClaimCap}
                          onValueChange={setLocalClaimCap}
                          wrapperClassName="w-24"
                        />
                        <span className="text-xs text-app-fg-muted">orders (1–20)</span>
                      </div>
                    </div>
                  )}

                  <p className="text-xs text-app-fg-muted mt-3">
                    Saved: <strong>{
                      dispatchStrategyFromSettings === 'performance'
                        ? 'Performance'
                        : dispatchStrategyFromSettings === 'claim'
                          ? `Claim (cap: ${claimCapFromSettings})`
                          : dispatchStrategyFromSettings === 'load_balanced'
                            ? 'Load balanced'
                            : 'Manual assignment'
                    }</strong>
                    {hasSystemChanges && ': you have unsaved changes'}
                  </p>
                </div>
                </Collapsible>
              </div>

              {/* Follow-up order config — auto-pull stale orders into follow-up pipeline */}
              <div className="card lg:col-span-2">
                <Link
                  to="/admin/settings/follow-up-config"
                  className="flex items-center gap-3"
                >
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Follow up order config</h3>
                    <p className="text-sm text-app-fg-muted">
                      Auto-pull stale orders into follow-up for CS to rework.
                    </p>
                  </div>
                </Link>
              </div>

              {/* Duplicate rules — per-company switches for every duplicate rule */}
              <div className="card lg:col-span-2">
                <Link
                  to="/admin/settings/duplicate-rules"
                  className="flex items-center gap-3"
                >
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 0 1 1.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 0 0-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 0 1-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 0 0-3.375-3.375h-1.5a1.125 1.125 0 0 1-1.125-1.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H9.75" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Duplicate rules</h3>
                    <p className="text-sm text-app-fg-muted">
                      Block, flag or switch off each duplicate rule for this company.
                    </p>
                  </div>
                </Link>
              </div>

              {/* Cart order routing — which branch receives abandoned cart orders */}
              <div className="card lg:col-span-2">
                <Link
                  to="/admin/settings/cart-order-routing"
                  className="flex items-center gap-3"
                >
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 3h1.386c.51 0 .955.343 1.087.835l.383 1.437M7.5 14.25a3 3 0 0 0-3 3h15.75m-12.75-3h11.218c1.121-2.3 2.1-4.684 2.924-7.138a60.114 60.114 0 0 0-16.536-1.84M7.5 14.25 5.106 5.272M6 20.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm12.75 0a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Cart order config</h3>
                    <p className="text-sm text-app-fg-muted">
                      Configure which branch receives cart orders from abandoned carts.
                    </p>
                  </div>
                </Link>
              </div>

              {/* Marketing Profitability — target ROAS + green/red threshold */}
              <div className="card lg:col-span-2">
                <Collapsible
                  contentClassName="mt-4"
                  trigger={
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                        <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="text-lg font-semibold text-app-fg">Marketing profitability</h3>
                        <p className="text-sm text-app-fg-muted">
                          True ROAS = revenue from delivered orders ÷ approved ad spend. Drives the
                          Profitability column on Team Analysis and the ROAS pill on the leaderboard.
                        </p>
                      </div>
                    </div>
                  }
                >
                <div className="rounded-lg border border-app-border p-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="profit-target-roas" className="text-xs font-medium text-app-fg-muted uppercase tracking-wider">
                      Target ROAS (score caps at 1.0)
                    </label>
                    <p className="text-xs text-app-fg-muted mt-0.5 mb-2">
                      The True ROAS multiple that maps to a perfect 1.0 profitability score.
                    </p>
                    <div className="flex items-center gap-2">
                      <NumberInput
                        id="profit-target-roas"
                        coerce="decimal"
                        min={0.1}
                        max={50}
                        fallbackValue={3}
                        value={localProfitabilityTarget}
                        onValueChange={setLocalProfitabilityTarget}
                        wrapperClassName="w-28"
                      />
                      <span className="text-xs text-app-fg-muted">x</span>
                    </div>
                  </div>
                  <div>
                    <label htmlFor="profit-green-threshold" className="text-xs font-medium text-app-fg-muted uppercase tracking-wider">
                      Green/red threshold
                    </label>
                    <p className="text-xs text-app-fg-muted mt-0.5 mb-2">
                      At/above this ROAS the buyer is shown in green; below it, red.
                    </p>
                    <div className="flex items-center gap-2">
                      <NumberInput
                        id="profit-green-threshold"
                        coerce="decimal"
                        min={0.1}
                        max={50}
                        fallbackValue={2.5}
                        value={localProfitabilityThreshold}
                        onValueChange={setLocalProfitabilityThreshold}
                        wrapperClassName="w-28"
                      />
                      <span className="text-xs text-app-fg-muted">x</span>
                    </div>
                  </div>
                  <p className="sm:col-span-2 text-xs text-app-fg-muted">
                    Saved: <strong>target {profitabilityTargetSaved}x · green ≥ {profitabilityThresholdSaved}x</strong>
                    {(localProfitabilityTarget !== profitabilityTargetSaved ||
                      localProfitabilityThreshold !== profitabilityThresholdSaved) && ': you have unsaved changes'}
                  </p>
                </div>
                </Collapsible>
              </div>

              {/* Strict Ad Spend Mode — blocks MBs with unfilled dates */}
              <div className="card lg:col-span-2">
                <Collapsible
                  contentClassName="mt-4"
                  trigger={
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                        <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="text-lg font-semibold text-app-fg">Strict ad spend mode</h3>
                        <p className="text-sm text-app-fg-muted">
                          Block Media Buyers from using the app until they fill all missing ad spend dates.
                        </p>
                      </div>
                    </div>
                  }
                >
                <div className="rounded-lg border border-app-border p-4 space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex-1">
                      <div className="flex items-center gap-3 mb-1">
                        <p className="text-sm font-semibold text-app-fg">Enforce ad spend logging</p>
                        <StatusBadge status={localStrictAdSpend ? 'Enabled' : 'Disabled'} />
                      </div>
                      <p className="text-xs text-app-fg-muted leading-relaxed">
                        {localStrictAdSpend
                          ? 'Media Buyers with unfilled ad spend dates (older than 2 days) are blocked with a modal until they fill all missing dates. They can only access Expenses and Funding pages.'
                          : 'Media Buyers can use the app freely without filling ad spend backlog.'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setLocalStrictAdSpend(!localStrictAdSpend)}
                      className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-surface-900 ${
                        localStrictAdSpend ? 'bg-brand-600' : 'bg-app-border'
                      }`}
                      disabled={fetcher.state === 'submitting'}
                      role="switch"
                      aria-checked={localStrictAdSpend}
                      aria-label="Toggle strict ad spend mode"
                    >
                      <span
                        className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                          localStrictAdSpend ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>
                </div>
                </Collapsible>
              </div>

              {/* Strict Phone Mode */}
              <div className="card lg:col-span-2">
                <Collapsible
                  contentClassName="mt-4"
                  trigger={
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                        <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="text-lg font-semibold text-app-fg">Strict phone mode</h3>
                        <p className="text-sm text-app-fg-muted">
                          Hide customer phone numbers from Media Buyers and Heads of Marketing.
                        </p>
                      </div>
                    </div>
                  }
                >
                <div className="rounded-lg border border-app-border p-4 space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex-1">
                      <div className="flex items-center gap-3 mb-1">
                        <p className="text-sm font-semibold text-app-fg">Hide phones from marketing</p>
                        <StatusBadge status={localStrictPhone ? 'Enabled' : 'Disabled'} />
                      </div>
                      <p className="text-xs text-app-fg-muted leading-relaxed">
                        {localStrictPhone
                          ? 'Media Buyers and Heads of Marketing see masked numbers on order pages. Applies to this company only. Exports are not affected.'
                          : 'Media Buyers and Heads of Marketing see the full number on orders they can open. Applies to this company only. Exports are not affected.'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setLocalStrictPhone(!localStrictPhone)}
                      className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-surface-900 ${
                        localStrictPhone ? 'bg-brand-600' : 'bg-app-border'
                      }`}
                      disabled={fetcher.state === 'submitting'}
                      role="switch"
                      aria-checked={localStrictPhone}
                      aria-label="Toggle strict phone mode"
                    >
                      <span
                        className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                          localStrictPhone ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </button>
                  </div>
                </div>
                </Collapsible>
              </div>

              {/* Company Groups — multi-company boundary. Admin-level only. */}
              {isAdminLevel(user) && (
              <div className="card lg:col-span-2">
                <Link
                  to="/admin/settings/branch-groups"
                  className="flex items-center gap-3"
                >
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 21h19.5m-18-18v18m10.5-18v18m6-13.5V21M6.75 6.75h.75m-.75 3h.75m-.75 3h.75m3-6h.75m-.75 3h.75m-.75 3h.75M6.75 21v-3.375c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21M3 3h12m-.75 4.5H21m-3.75 3H21" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Company groups</h3>
                    <p className="text-sm text-app-fg-muted">
                      Group branches into companies for data isolation.
                    </p>
                  </div>
                </Link>
              </div>
              )}

              {/* Country & Currency — multi-currency config. Admin-level only. */}
              {isAdminLevel(user) && (
              <div className="card lg:col-span-2">
                <Link
                  to="/admin/settings/currencies"
                  className="flex items-center gap-3"
                >
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0 0c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3M3.6 9h16.8M3.6 15h16.8" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Countries and currencies</h3>
                    <p className="text-sm text-app-fg-muted">
                      Add currencies and set FX rates for multi-currency operations.
                    </p>
                  </div>
                </Link>
              </div>
              )}

              <div className="card lg:col-span-2 pt-4 border-t border-app-border">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={!hasSystemChanges || fetcher.state === 'submitting'}
                  loading={fetcher.state === 'submitting'}
                  loadingText="Saving..."
                  onClick={() => setConfirmSystemOpen(true)}
                >
                  Save system settings
                </Button>
              </div>
            </fetcher.Form>
          ) : (
            <>
              {/* Read-only cards for non–SuperAdmin */}
              <div className="card lg:col-span-2">
                <Collapsible
                  contentClassName="mt-4"
                  trigger={
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                        <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 002.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 01-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 00-1.091-.852H4.5A2.25 2.25 0 002.25 4.5v2.25z" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="text-lg font-semibold text-app-fg">VOIP Integration</h3>
                        <p className="text-sm text-app-fg-muted">Africa's Talking phone-to-phone bridging for Sales closers</p>
                      </div>
                    </div>
                  }
                >
                <div className="rounded-lg border border-app-border p-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex-1">
                      <p className="text-sm font-semibold text-app-fg">VOIP Calling (Africa&apos;s Talking)</p>
                      <p className="text-xs text-app-fg-muted mt-1">{isVoipEnabled ? 'Enabled' : 'Disabled'}</p>
                    </div>
                    <div
                      className={`relative inline-flex h-6 w-11 flex-shrink-0 rounded-full border-2 border-transparent opacity-50 cursor-not-allowed ${
                        isVoipEnabled ? 'bg-brand-600' : 'bg-app-border'
                      }`}
                      title="Only Super Admin can change this"
                    >
                      <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 ${isVoipEnabled ? 'translate-x-5' : 'translate-x-0'}`} />
                    </div>
                  </div>
                </div>
                </Collapsible>
              </div>
              <div className="card lg:col-span-2">
                <Collapsible
                  contentClassName="mt-4"
                  trigger={
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                        <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6A2.25 2.25 0 006 3.75h2.25A2.25 2.25 0 0010.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z" />
                        </svg>
                      </div>
                      <div>
                        <h3 className="text-lg font-semibold text-app-fg">CS dispatch: which closer?</h3>
                        <p className="text-sm text-app-fg-muted">
                          After routing picks a CS branch, dispatch picks which closer in that branch takes the order.
                        </p>
                      </div>
                    </div>
                  }
                >
                <div className="rounded-lg border border-app-border p-4">
                  <p className="text-sm text-app-fg-muted">
                    Only Super Admin can configure CS dispatch. Current: <strong>{
                      dispatchStrategyFromSettings === 'performance'
                        ? 'Performance'
                        : dispatchStrategyFromSettings === 'claim'
                          ? `Claim (cap: ${claimCapFromSettings})`
                          : dispatchStrategyFromSettings === 'load_balanced'
                            ? 'Load balanced'
                            : 'Manual assignment'
                    }</strong>.
                  </p>
                </div>
                </Collapsible>
              </div>
            </>
          )}
        </div>
        </div>
      )}

      {/* Org-wide notification email routing — SuperAdmin only */}
      {activeTab === 'orgEmails' && (
        <div className="space-y-6">
          {notificationEmailConfig ? (
            <fetcher.Form method="post" className="space-y-6">
              <input type="hidden" name="intent" value="updateNotificationEmailConfig" />
              <input type="hidden" name="enabledTypes" value={JSON.stringify(enabledTypes)} />

              <div className="card lg:col-span-2">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-700/20 flex items-center justify-center">
                    <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold text-app-fg">Notification Emails</h3>
                    <p className="text-sm text-app-fg-muted">
                      Choose which notification types also send email. Mandatory types always send email.
                    </p>
                  </div>
                </div>

                {/* Mandatory — always on, no toggle */}
                <div className="mb-6">
                  <h4 className="text-sm font-medium text-app-fg-muted mb-3">Always send email (action required)</h4>
                  <div className="space-y-3">
                    {notificationEmailConfig.mandatory.map((item) => (
                      <div
                        key={item.type}
                        className="flex items-center justify-between py-3 px-4 rounded-lg border border-app-border bg-app-hover"
                      >
                        <div>
                          <p className="text-sm font-medium text-app-fg">{item.label}</p>
                          <p className="text-xs text-app-fg-muted mt-0.5">{item.description}</p>
                        </div>
                        <span className="inline-flex items-center gap-1 rounded-full bg-success-50 dark:bg-success-700/20 px-2.5 py-0.5 text-xs font-medium text-success-700 dark:text-success-400">
                          Always on
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Configurable — toggles */}
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="text-sm font-medium text-app-fg-muted">Configurable (toggle to enable/disable email)</h4>
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-app-fg-muted">Toggle all:</span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          const allOn: Record<string, boolean> = {};
                          notificationEmailConfig.configurable.forEach((c) => { allOn[c.type] = true; });
                          setEnabledTypes(allOn);
                        }}
                      >
                        Enable all
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          const allOff: Record<string, boolean> = {};
                          notificationEmailConfig.configurable.forEach((c) => { allOff[c.type] = false; });
                          setEnabledTypes(allOff);
                        }}
                      >
                        Disable all
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-3">
                    {notificationEmailConfig.configurable.map((item) => (
                      <div
                        key={item.type}
                        className="flex items-center justify-between py-3 px-4 rounded-lg border border-app-border"
                      >
                        <div className="flex-1">
                          <p className="text-sm font-medium text-app-fg">{item.label}</p>
                          <p className="text-xs text-app-fg-muted mt-0.5">{item.description}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setEnabledTypes((prev) => ({
                              ...prev,
                              [item.type]: !prev[item.type],
                            }))
                          }
                          className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-2 dark:focus:ring-offset-surface-900 ${
                            enabledTypes[item.type] ? 'bg-brand-600' : 'bg-app-border'
                          }`}
                          role="switch"
                          aria-checked={enabledTypes[item.type]}
                          aria-label={`Toggle email for ${item.label}`}
                        >
                          <span
                            className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                              enabledTypes[item.type] ? 'translate-x-5' : 'translate-x-0'
                            }`}
                          />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="mt-6 pt-4 border-t border-app-border">
                  <Button type="submit" variant="primary" size="sm" loading={fetcher.state === 'submitting'} loadingText="Saving...">
                    Save notification email settings
                  </Button>
                </div>
              </div>
            </fetcher.Form>
          ) : (
            <div className="card">
              <p className="text-sm text-app-fg-muted">
                Loading notification settings...
              </p>
            </div>
          )}
        </div>
      )}

      {confirmSystemOpen && (
        <Modal
          open
          onClose={() => {
            if (fetcher.state !== 'submitting') setConfirmSystemOpen(false);
          }}
          maxWidth="max-w-md"
          contentClassName="p-6"
        >
          <h3 className="text-lg font-semibold text-app-fg mb-2">Apply system settings?</h3>
          <p className="text-sm text-app-fg-muted mb-4">
            These changes affect everyone in the org: VOIP availability, the Sales dispatch strategy,
            and the default app theme. Are you sure you want to apply them now?
          </p>
          <ModalFetcherInlineError
            message={settingsSurface.errorMatchingIntent('updateSystemSettings')}
            className="mb-4"
          />
          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setConfirmSystemOpen(false)}
              disabled={fetcher.state === 'submitting'}
            >
              Back
            </Button>
            <Button
              type="button"
              variant="primary"
              loading={fetcher.state === 'submitting'}
              loadingText="Saving..."
              onClick={() => systemFormRef.current?.requestSubmit()}
            >
              Yes, apply
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/**
 * Provider picker — separate fetcher so switching submits immediately. Shows every registered
 * provider; unconfigured providers are disabled with a tooltip listing the env vars the admin
 * needs to set on the API server. The active provider's row is highlighted.
 *
 * Submits via intent=`setVoipProvider` to the route action, which calls `voip.setProvider`.
 */
function VoipProviderPicker({
  active,
  providers,
}: {
  active: 'africas_talking';
  providers: Array<{
    name: 'africas_talking';
    displayName: string;
    configured: boolean;
    requiredEnvVars: string[];
    supportsBrowserClient: boolean;
  }>;
}) {
  const switchFetcher = useFetcher<{ success?: boolean; error?: string; message?: string }>();
  const voipSwitchSurface = useFetcherActionSurface(switchFetcher);
  const isSubmitting = switchFetcher.state === 'submitting';
  const submittingProvider = (switchFetcher.formData?.get('provider') as string | null) ?? null;

  useFetcherToast(switchFetcher.data, {
    successMessage: 'VoIP provider updated',
    skipErrorToast: !!voipSwitchSurface.friendlyError,
  });

  return (
    <div className="border-t border-app-border pt-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-app-fg-muted mb-2">
        Active VOIP Provider
      </p>
      <div className="space-y-2">
        {providers.map((p) => {
          const isActive = p.name === active;
          const isPending = isSubmitting && submittingProvider === p.name;
          const disabled = !p.configured || isActive || isSubmitting;
          return (
            <div
              key={p.name}
              className={`flex items-center justify-between gap-3 rounded-md border p-3 ${
                isActive
                  ? 'border-brand-300 bg-brand-50/40 dark:border-brand-700 dark:bg-brand-900/10'
                  : 'border-app-border bg-app-elevated'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-medium text-app-fg">{p.displayName}</p>
                  {isActive && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-brand-100 dark:bg-brand-900/40 px-2 py-0.5 text-micro font-semibold uppercase tracking-wide text-brand-700 dark:text-brand-300">
                      Active
                    </span>
                  )}
                  {!p.configured && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-warning-100 dark:bg-warning-900/30 px-2 py-0.5 text-micro font-semibold uppercase tracking-wide text-warning-700 dark:text-warning-400">
                      Not configured
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-app-fg-muted">
                  {p.supportsBrowserClient
                    ? 'Browser SDK. Agent talks via the dashboard.'
                    : "Phone-to-phone. Provider rings the agent's phone, then bridges to the customer."}
                </p>
                {/* env-var hint removed — credential setup is documented in the runbook. */}
              </div>
              <switchFetcher.Form method="post">
                <input type="hidden" name="intent" value="setVoipProvider" />
                <input type="hidden" name="provider" value={p.name} />
                <Button
                  type="submit"
                  variant={isActive ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={disabled}
                  loading={isPending}
                  loadingText="Switching…"
                >
                  {isActive ? 'Active' : 'Use this'}
                </Button>
              </switchFetcher.Form>
            </div>
          );
        })}
      </div>
      <ModalFetcherInlineError
        className="mt-2"
        message={voipSwitchSurface.errorMatchingIntent('setVoipProvider')}
      />
      {switchFetcher.data?.success && switchFetcher.data.message && (
        <p className="mt-2 text-xs text-success-700 dark:text-success-400">
          {switchFetcher.data.message}
        </p>
      )}
    </div>
  );
}
