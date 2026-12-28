import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Building2,
  Check,
  Cloud,
  Copy,
  DownloadCloud,
  ExternalLink,
  Eye,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Webhook,
} from 'lucide-react';
import {
  collection,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { useCustomer } from '../context/CustomerContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  fetchAuroraCustomers,
  testAuroraConnection,
  testScreenMeNowConnection,
  testWebCcfConnection,
} from '../lib/api';
import {
  ALLOWED_BILLING_MODES,
  ALLOWED_MCPS,
  ALLOWED_ROLES,
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  SAFE_ID_REGEX,
  SERVICE_ID_REGEX,
  formatBillingMode,
  formatRole,
  type BillingMode,
  type McpId,
  type TenantProfile,
  type UserRole,
} from '../shared/types';
import { SystemModeLabel } from './StatusPrimitives';

export function AdminTenantsView({
  onSwitchToCustomerView,
}: {
  onSwitchToCustomerView: () => void;
}) {
  const {
    isAdmin,
    isPartnerAdmin,
    instanceConfig,
    diagnostics,
    diagnosticsLoading,
    refreshDiagnostics,
    refreshProfile,
  } = useAuth();
  const {
    customers,
    activeCustomerId,
    activeDistributorId,
    setActiveCustomerId,
    refreshCustomers,
    saveCustomer,
  } = useCustomer();

  const [tenants, setTenants] = useState<TenantProfile[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedUid, setSelectedUid] = useState<string | null>(null);

  const [editCustomerId, setEditCustomerId] = useState('');
  const [editDistributorId, setEditDistributorId] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('customer');
  const [editBillingMode, setEditBillingMode] = useState<BillingMode>('pay_per_profile');
  const [editDefaultServiceId, setEditDefaultServiceId] = useState('');
  const [editMcps, setEditMcps] = useState<McpId[]>([]);
  const [saveBusy, setSaveBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Add customer form
  const [showAddCustomer, setShowAddCustomer] = useState(false);
  const [custIdInput, setCustIdInput] = useState('');
  const [custDistInput, setCustDistInput] = useState(activeDistributorId);
  const [custNameInput, setCustNameInput] = useState('');
  const [custBillingInput, setCustBillingInput] = useState<BillingMode>('monthly_net30');
  const [custServiceInput, setCustServiceInput] = useState('PANEL5');
  const [custStripeInput, setCustStripeInput] = useState('');
  const [custBusy, setCustBusy] = useState(false);
  const [auroraSyncBusy, setAuroraSyncBusy] = useState(false);
  const [testingSystem, setTestingSystem] = useState<McpId | null>(null);
  const [copiedWebhook, setCopiedWebhook] = useState(false);

  const webhookDisplayUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${diagnostics?.notificationWebhookPath ?? '/api/webhooks/clearstar/notify'}`
      : '/api/webhooks/clearstar/notify';

  const handleCopyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(webhookDisplayUrl);
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      // clipboard unavailable
    }
  };

  const handleTestSystemConnection = async (system: McpId) => {
    setFeedback(null);
    setTestingSystem(system);
    try {
      if (system === 'aurora') {
        const resp = await testAuroraConnection({
          customerId: activeCustomerId || undefined,
        });
        if (!resp.ok) {
          setFeedback({ type: 'err', text: resp.error.error });
          return;
        }
        setFeedback({ type: resp.data.ok ? 'ok' : 'err', text: resp.data.message });
      } else if (system === 'screenmenow') {
        const resp = await testScreenMeNowConnection();
        if (!resp.ok) {
          setFeedback({ type: 'err', text: resp.error.error });
          return;
        }
        setFeedback({ type: resp.data.ok ? 'ok' : 'err', text: resp.data.message });
      } else {
        const resp = await testWebCcfConnection();
        if (!resp.ok) {
          setFeedback({ type: 'err', text: resp.error.error });
          return;
        }
        setFeedback({ type: resp.data.ok ? 'ok' : 'err', text: resp.data.message });
      }
    } finally {
      setTestingSystem(null);
    }
  };

  const handleSyncAuroraCustomers = async () => {
    setFeedback(null);
    setAuroraSyncBusy(true);
    try {
      const resp = await fetchAuroraCustomers({
        distributorId: activeDistributorId || undefined,
        limit: 50,
      });
      if (!resp.ok) {
        setFeedback({ type: 'err', text: resp.error.error });
        return;
      }
      let imported = 0;
      for (const item of resp.data.customers) {
        if (!CUSTOMER_ID_REGEX.test(item.customerId)) continue;
        await saveCustomer({
          customerId: item.customerId,
          distributorId: item.distributorId || activeDistributorId,
          name: item.name,
          billingMode: item.billingMode,
          defaultServiceId: item.defaultServiceId || 'PANEL5',
        });
        imported += 1;
      }
      setFeedback({
        type: 'ok',
        text: `Level 1 Aurora sync complete: ${imported} customer account(s) hydrated.`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Aurora Level 1 customer sync failed.',
      });
    } finally {
      setAuroraSyncBusy(false);
    }
  };

  // Pre-provision user form (Platform Admin only)
  const [showAddUserForm, setShowAddUserForm] = useState(false);
  const [newUid, setNewUid] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [newCustomerId, setNewCustomerId] = useState('');
  const [newDistributorId, setNewDistributorId] = useState(activeDistributorId);

  const loadTenants = useCallback(async () => {
    if (!isPartnerAdmin) return;
    setLoading(true);
    const colPath = 'users';
    try {
      const q =
        !isAdmin && activeDistributorId
          ? query(collection(db, colPath), where('distributorId', '==', activeDistributorId), limit(100))
          : query(collection(db, colPath), limit(100));
      const snap = await getDocs(q);
      const rows: TenantProfile[] = snap.docs.map((d) => {
        const raw = d.data();
        return {
          uid: d.id,
          email: String(raw.email ?? ''),
          displayName: String(raw.displayName ?? ''),
          customerId: String(raw.customerId ?? ''),
          distributorId: String(raw.distributorId ?? ''),
          role: (ALLOWED_ROLES as readonly string[]).includes(String(raw.role))
            ? (String(raw.role) as UserRole)
            : 'customer',
          billingMode: (ALLOWED_BILLING_MODES as readonly string[]).includes(
            String(raw.billingMode)
          )
            ? (String(raw.billingMode) as BillingMode)
            : 'pay_per_profile',
          allowedMcps: Array.isArray(raw.allowedMcps)
            ? raw.allowedMcps
                .map(String)
                .filter((m): m is McpId => (ALLOWED_MCPS as readonly string[]).includes(m))
            : [],
          defaultServiceId:
            typeof raw.defaultServiceId === 'string' ? raw.defaultServiceId : '',
        };
      });
      setTenants(rows);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, colPath);
    } finally {
      setLoading(false);
    }
  }, [isAdmin, isPartnerAdmin, activeDistributorId]);

  useEffect(() => {
    void loadTenants();
  }, [loadTenants]);

  const selectedTenant = useMemo(
    () => tenants.find((t) => t.uid === selectedUid) ?? null,
    [tenants, selectedUid]
  );

  const selectTenantForEdit = (t: TenantProfile) => {
    setSelectedUid(t.uid);
    setEditCustomerId(t.customerId);
    setEditDistributorId(t.distributorId);
    setEditRole(t.role);
    setEditBillingMode(t.billingMode);
    setEditDefaultServiceId(t.defaultServiceId ?? '');
    setEditMcps([...t.allowedMcps]);
    setFeedback(null);
  };

  const toggleMcp = (mcp: McpId) => {
    setEditMcps((prev) =>
      prev.includes(mcp) ? prev.filter((item) => item !== mcp) : [...prev, mcp]
    );
  };

  const handleSaveCustomer = async (e: FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setCustBusy(true);
    try {
      await saveCustomer({
        customerId: custIdInput,
        distributorId: custDistInput || activeDistributorId,
        name: custNameInput,
        billingMode: custBillingInput,
        defaultServiceId: custServiceInput,
        stripeCustomerId: custStripeInput,
        isNew: true,
      });
      setFeedback({
        type: 'ok',
        text: `Saved customer ${custIdInput.trim()} and switched the portal view to it.`,
      });
      setCustIdInput('');
      setCustNameInput('');
      setCustStripeInput('');
      setCustServiceInput('PANEL5');
      setShowAddCustomer(false);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not save customer.',
      });
    } finally {
      setCustBusy(false);
    }
  };

  const handleSaveTenant = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedTenant || !isAdmin) return;
    setFeedback(null);

    const cid = editCustomerId.trim();
    const distId = editDistributorId.trim();
    if (cid && !CUSTOMER_ID_REGEX.test(cid)) {
      setFeedback({
        type: 'err',
        text: `Customer ID must be empty or match ${instanceConfig.customerIdPrefix}xxxxx.`,
      });
      return;
    }
    if (distId && !DISTRIBUTOR_ID_REGEX.test(distId)) {
      setFeedback({
        type: 'err',
        text: 'Distributor ID may contain only letters, numbers, underscores, and hyphens.',
      });
      return;
    }

    const svc = editDefaultServiceId.trim();
    if (svc && !SERVICE_ID_REGEX.test(svc)) {
      setFeedback({ type: 'err', text: 'Default Service ID contains invalid characters.' });
      return;
    }

    setSaveBusy(true);
    const path = `users/${selectedTenant.uid}`;
    try {
      await updateDoc(doc(db, 'users', selectedTenant.uid), {
        customerId: cid,
        distributorId: distId,
        role: editRole,
        billingMode: editBillingMode,
        allowedMcps: editMcps,
        defaultServiceId: svc,
        updatedAt: serverTimestamp(),
      });
      setFeedback({ type: 'ok', text: `Saved tenant settings for ${selectedTenant.email}.` });
      await Promise.all([loadTenants(), refreshCustomers(), refreshProfile()]);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: 'Could not save tenant update. Verify Platform Admin permissions.',
      });
      handleFirestoreError(err, OperationType.UPDATE, path);
    } finally {
      setSaveBusy(false);
    }
  };

  const handleCreateTenant = async (e: FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    setFeedback(null);
    const uid = newUid.trim();
    const email = newEmail.trim();
    const cid = newCustomerId.trim();
    const distId = newDistributorId.trim();

    if (!SAFE_ID_REGEX.test(uid)) {
      setFeedback({
        type: 'err',
        text: 'UID may contain only letters, numbers, underscores, and hyphens.',
      });
      return;
    }
    if (!email.includes('@')) {
      setFeedback({ type: 'err', text: 'Enter a valid email address.' });
      return;
    }
    if (cid && !CUSTOMER_ID_REGEX.test(cid)) {
      setFeedback({
        type: 'err',
        text: `Customer ID must match ${instanceConfig.customerIdPrefix}xxxxx.`,
      });
      return;
    }

    setSaveBusy(true);
    const path = `users/${uid}`;
    try {
      await setDoc(doc(db, 'users', uid), {
        uid,
        email: email.slice(0, 254),
        displayName: (newName.trim() || email.split('@')[0]).slice(0, 120),
        customerId: cid,
        distributorId: distId,
        role: 'customer',
        billingMode: 'pay_per_profile',
        allowedMcps: [] as McpId[],
        defaultServiceId: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setNewUid('');
      setNewEmail('');
      setNewName('');
      setNewCustomerId('');
      setShowAddUserForm(false);
      setFeedback({ type: 'ok', text: `Pre-provisioned tenant record for ${email}.` });
      await Promise.all([loadTenants(), refreshCustomers()]);
    } catch (err) {
      setFeedback({ type: 'err', text: 'Could not create tenant record.' });
      handleFirestoreError(err, OperationType.CREATE, path);
    } finally {
      setSaveBusy(false);
    }
  };

  const filteredTenants = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return tenants;
    return tenants.filter(
      (t) =>
        t.email.toLowerCase().includes(q) ||
        t.displayName.toLowerCase().includes(q) ||
        t.customerId.toLowerCase().includes(q) ||
        t.distributorId.toLowerCase().includes(q) ||
        t.uid.toLowerCase().includes(q)
    );
  }, [tenants, search]);

  if (!isPartnerAdmin) {
    return (
      <div className="bg-surface border border-border-hairline rounded-lg p-6">
        <div className="flex items-center gap-2 text-status-danger">
          <Lock className="w-4 h-4" />
          <h1 className="text-base font-semibold text-ink-primary">
            Admin or Partner Access Required
          </h1>
        </div>
        <p className="text-sm text-ink-secondary mt-2">
          Customer registration, partner distributor tags, and Azure MCP Gateway diagnostics are
          restricted to verified Platform Admins and Partner Admins.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-border-hairline">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink-primary">
            Admin, Partners &amp; Gateway Diagnostics
          </h1>
          <p className="text-xs text-ink-secondary mt-1.5">
            Register {instanceConfig.customerIdPrefix}xxxxx customers with Distributor attribution
            tags, inspect Azure MCP Gateway lock state, and manage RBAC allowlists.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={testingSystem !== null}
            onClick={() => void handleTestSystemConnection('aurora')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-accent" />
            {testingSystem === 'aurora' ? 'Testing Aurora…' : 'Test Aurora'}
          </button>
          <button
            type="button"
            disabled={testingSystem !== null}
            onClick={() => void handleTestSystemConnection('screenmenow')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-accent" />
            {testingSystem === 'screenmenow' ? 'Testing SMN…' : 'Test ScreenMeNow'}
          </button>
          <button
            type="button"
            disabled={testingSystem !== null}
            onClick={() => void handleTestSystemConnection('webccf')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-accent" />
            {testingSystem === 'webccf' ? 'Testing WebCCF…' : 'Test WebCCF'}
          </button>
          <button
            type="button"
            disabled={auroraSyncBusy}
            onClick={() => void handleSyncAuroraCustomers()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <DownloadCloud className="w-3.5 h-3.5" />
            {auroraSyncBusy ? 'Syncing…' : 'Sync Customers'}
          </button>
          <button
            type="button"
            disabled={diagnosticsLoading}
            onClick={() => void refreshDiagnostics()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Recheck
          </button>
          <button
            type="button"
            onClick={() => {
              setShowAddCustomer((prev) => !prev);
              setShowAddUserForm(false);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Customer
          </button>
        </div>
      </div>

      {/* Hub-and-Spoke Azure Gateway & Single-Stripe-Key Status Strip */}
      <section className="bg-surface border border-border-hairline rounded-xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Cloud className="w-4 h-4 text-accent" />
            <h2 className="text-sm font-semibold text-ink-primary">
              Upstream Transport &amp; Instance Scope
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <a
              href="/api/mcp/manifests/registry"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-accent hover:text-accent-hover font-mono"
            >
              registry.mcp.json
              <ExternalLink className="w-3 h-3" />
            </a>
            <span className="font-mono text-ink-muted">
              Contract v{diagnostics?.contractVersion ?? instanceConfig.contractVersion}
            </span>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div>
            <p className="text-ink-muted">Active Transport</p>
            <p className="font-mono font-semibold text-ink-primary mt-0.5">
              {diagnostics?.upstreamTransport ?? instanceConfig.upstreamTransport}
            </p>
            {diagnostics?.azureGatewayHost && (
              <p className="font-mono text-[11px] text-ink-muted mt-0.5 truncate">
                {diagnostics.azureGatewayHost}
              </p>
            )}
          </div>
          <div>
            <p className="text-ink-muted">Deployment Mode</p>
            <p className="font-mono font-semibold text-ink-primary mt-0.5">
              {instanceConfig.tenantMode === 'customer'
                ? `Customer Pinned (${instanceConfig.lockedCustomerId || 'unset'})`
                : `Partner / Distributor (${activeDistributorId || 'platform'})`}
            </p>
          </div>
          <div>
            <p className="text-ink-muted">Stripe Customer Portal</p>
            <p
              className={`font-medium mt-0.5 ${
                diagnostics?.stripePortalConfigured ? 'text-status-ok' : 'text-status-danger'
              }`}
            >
              {diagnostics?.stripePortalConfigured ? 'Configured' : 'Locked (403)'}
            </p>
          </div>
          <div>
            <p className="text-ink-muted">ClearStar BOID (CS_BOID)</p>
            <p
              className={`font-medium mt-0.5 ${
                diagnostics?.sharedBoidConfigured ? 'text-status-ok' : 'text-status-warn'
              }`}
            >
              {diagnostics?.sharedBoidConfigured ? 'Configured in Secrets' : 'Not set yet'}
            </p>
          </div>
        </div>
      </section>

      {/* Official ClearStar Real-Time Status Notification Webhook Card */}
      <section className="bg-surface border border-border-hairline rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Webhook className="w-4 h-4 text-accent shrink-0" />
            <h2 className="text-sm font-semibold text-ink-primary">
              ClearStar Real-Time Status Notification Webhook
            </h2>
            <span
              className={`text-[11px] font-medium px-2 py-0.5 rounded ${
                diagnostics?.clearStarNotifyTokenConfigured
                  ? 'bg-status-ok-soft text-status-ok'
                  : 'bg-status-warn-soft text-status-warn'
              }`}
            >
              {diagnostics?.clearStarNotifyTokenConfigured
                ? 'CLEARSTAR_NOTIFY_TOKEN Active'
                : 'Set CLEARSTAR_NOTIFY_TOKEN in Secrets'}
            </span>
          </div>
          <p className="text-xs text-ink-secondary leading-relaxed">
            Automatically sent as <span className="font-mono">notificationUrl</span> in{' '}
            <span className="font-mono">SendRequestEmailWithNotification2</span>. Receives{' '}
            <span className="font-mono">prof_no</span>, <span className="font-mono">custid</span>,
            and <span className="font-mono">status</span> (In Progress / Complete / Cancelled).
          </p>
          <p className="text-xs font-mono text-ink-primary bg-surface-muted px-3 py-1.5 rounded border border-border-hairline truncate select-all">
            {webhookDisplayUrl}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleCopyWebhook()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap shrink-0 self-start lg:self-center"
        >
          {copiedWebhook ? (
            <Check className="w-3.5 h-3.5 text-status-ok" />
          ) : (
            <Copy className="w-3.5 h-3.5" />
          )}
          {copiedWebhook ? 'Copied URL' : 'Copy Webhook URL'}
        </button>
      </section>

      {feedback && (
        <div
          role="status"
          className={`text-xs px-4 py-2.5 rounded-md border ${
            feedback.type === 'ok'
              ? 'bg-status-ok-soft border-status-ok/25 text-status-ok'
              : 'bg-status-danger-soft border-status-danger/25 text-status-danger'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Add Customer Form */}
      {showAddCustomer && (
        <form
          onSubmit={handleSaveCustomer}
          className="bg-surface border border-border-hairline rounded-xl p-5 space-y-4"
        >
          <h2 className="text-sm font-semibold text-ink-primary">Register Customer Account</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <input
              type="text"
              required
              value={custIdInput}
              onChange={(e) => setCustIdInput(e.target.value)}
              placeholder={`${instanceConfig.customerIdPrefix}10001`}
              maxLength={40}
              className="px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <input
              type="text"
              required
              value={custNameInput}
              onChange={(e) => setCustNameInput(e.target.value)}
              placeholder="Customer organization name"
              maxLength={120}
              className="px-3 py-2 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <input
              type="text"
              value={custDistInput}
              onChange={(e) => setCustDistInput(e.target.value)}
              placeholder="Distributor / Partner ID (optional)"
              maxLength={40}
              className="px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <select
              value={custBillingInput}
              onChange={(e) => setCustBillingInput(e.target.value as BillingMode)}
              className="px-3 py-2 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            >
              {ALLOWED_BILLING_MODES.map((m) => (
                <option key={m} value={m}>
                  {formatBillingMode(m)}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={custServiceInput}
              onChange={(e) => setCustServiceInput(e.target.value)}
              placeholder="Default Service ID (PANEL5)"
              maxLength={40}
              className="px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <input
              type="text"
              value={custStripeInput}
              onChange={(e) => setCustStripeInput(e.target.value)}
              placeholder="Stripe Customer ID (cus_xxx, optional)"
              maxLength={64}
              className="px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="submit"
              disabled={custBusy}
              className="px-4 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
            >
              {custBusy ? 'Saving…' : 'Save Customer'}
            </button>
            <button
              type="button"
              onClick={() => setShowAddCustomer(false)}
              className="px-4 py-2 text-xs font-medium text-ink-secondary hover:text-ink-primary"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Customer Directory */}
      <section className="bg-surface border border-border-hairline rounded-xl overflow-hidden">
        <div className="p-4 border-b border-border-hairline flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-ink-muted" />
            <h2 className="text-sm font-semibold text-ink-primary">
              Customer Directory ({customers.length})
            </h2>
          </div>
          <span className="text-xs text-ink-muted">
            Select a customer to hydrate billing, 7-lane ordering, and Aurora status
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-border-hairline bg-surface-muted/60 text-xs font-medium text-ink-secondary">
                <th className="py-2.5 px-4 whitespace-nowrap">Customer ID</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Name</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Distributor Tag</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Billing Mode</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Default Service</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Portal View</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-hairline text-xs">
              {customers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-ink-muted">
                    No customers registered yet. Click{' '}
                    <strong className="text-ink-primary">Add Customer</strong> above to create
                    your first {instanceConfig.customerIdPrefix}xxxxx customer.
                  </td>
                </tr>
              ) : (
                customers.map((c) => {
                  const isActive = c.customerId === activeCustomerId;
                  return (
                    <tr
                      key={c.customerId}
                      className={`h-11 transition-colors ${
                        isActive ? 'bg-accent-soft' : 'hover:bg-surface-muted/40'
                      }`}
                    >
                      <td className="py-2 px-4 font-mono tabular-nums font-medium text-ink-primary whitespace-nowrap">
                        {c.customerId}
                      </td>
                      <td className="py-2 px-4 text-ink-primary">{c.name}</td>
                      <td className="py-2 px-4 font-mono text-ink-secondary whitespace-nowrap">
                        {c.distributorId || 'Direct'}
                      </td>
                      <td className="py-2 px-4 text-ink-secondary whitespace-nowrap">
                        {formatBillingMode(c.billingMode)}
                      </td>
                      <td className="py-2 px-4 font-mono text-ink-secondary whitespace-nowrap">
                        {c.defaultServiceId || 'PANEL5'}
                      </td>
                      <td className="py-2 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => {
                            setActiveCustomerId(c.customerId);
                            onSwitchToCustomerView();
                          }}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                            isActive
                              ? 'text-accent bg-surface border border-border-strong'
                              : 'text-ink-primary bg-surface border border-border-hairline hover:bg-surface-muted'
                          }`}
                        >
                          <Eye className="w-3.5 h-3.5" />
                          {isActive ? 'Active view' : 'View as Customer'}
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Isolated 3-MCP Connection Cards (Aurora, ScreenMeNow, WebCCF) */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {(diagnostics?.systems ?? []).map((sys) => (
          <div
            key={sys.id}
            className="bg-surface border border-border-hairline rounded-xl p-5 flex flex-col justify-between gap-3"
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-ink-primary">{sys.label}</h2>
                <SystemModeLabel status={sys} />
              </div>
              <p className="text-xs font-mono text-ink-muted mt-1.5 truncate">
                {sys.baseUrlHost} · {sys.readOnly ? 'Read-only' : 'Invite / Checkout'}
              </p>
            </div>
            <div className="pt-3 border-t border-border-hairline space-y-2.5 text-xs">
              {sys.configured ? (
                <p className="text-status-ok inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  {sys.transport === 'azure_gateway'
                    ? 'Routed via Azure MCP Gateway'
                    : 'Direct AI Studio Secrets present'}
                </p>
              ) : (
                <p className="font-mono text-[11px] text-ink-secondary leading-relaxed">
                  Missing: {sys.missingEnvVars.join(', ')}
                </p>
              )}
              <div className="flex items-center justify-between gap-2 pt-1">
                <a
                  href={`/api/mcp/manifests/${sys.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-ink-muted hover:text-accent"
                >
                  {sys.id}.mcp.json
                  <ExternalLink className="w-3 h-3" />
                </a>
                <button
                  type="button"
                  disabled={testingSystem !== null}
                  onClick={() => void handleTestSystemConnection(sys.id)}
                  className="text-xs font-medium text-accent hover:text-accent-hover disabled:opacity-50"
                >
                  {testingSystem === sys.id ? 'Testing…' : 'Test connection'}
                </button>
              </div>
            </div>
          </div>
        ))}
      </section>

      {isAdmin && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-ink-secondary">
          <div className="flex flex-wrap items-center gap-3">
            <span>
              Scoped MCP Service Accounts:{' '}
              <strong className="text-ink-primary font-medium font-mono">
                {diagnostics?.serviceAccountsConfiguredCount ?? 0} active
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              External MCP Endpoint:{' '}
              <strong className="text-ink-primary font-medium">
                {diagnostics?.externalMcpTokenConfigured ? 'Enabled' : 'Locked (403)'}
              </strong>
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setShowAddUserForm((prev) => !prev);
              setShowAddCustomer(false);
            }}
            className="text-xs font-medium text-accent hover:text-accent-hover whitespace-nowrap"
          >
            {showAddUserForm ? 'Hide UID form' : '+ Pre-Provision User UID'}
          </button>
        </div>
      )}

      {showAddUserForm && isAdmin && (
        <form
          onSubmit={handleCreateTenant}
          className="bg-surface border border-border-hairline rounded-lg p-5 space-y-4"
        >
          <h3 className="text-sm font-semibold text-ink-primary">Pre-Provision User Record</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <input
              type="text"
              required
              value={newUid}
              onChange={(e) => setNewUid(e.target.value)}
              placeholder="Firebase Auth UID"
              maxLength={128}
              className="px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <input
              type="email"
              required
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="user@company.com"
              maxLength={254}
              className="px-3 py-2 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Display name"
              maxLength={120}
              className="px-3 py-2 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <input
              type="text"
              value={newCustomerId}
              onChange={(e) => setNewCustomerId(e.target.value)}
              placeholder={`${instanceConfig.customerIdPrefix}10001`}
              maxLength={40}
              className="px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
            <input
              type="text"
              value={newDistributorId}
              onChange={(e) => setNewDistributorId(e.target.value)}
              placeholder="Distributor ID"
              maxLength={40}
              className="px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="submit"
              disabled={saveBusy}
              className="px-4 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
            >
              Create record
            </button>
            <button
              type="button"
              onClick={() => setShowAddUserForm(false)}
              className="px-4 py-2 text-xs font-medium text-ink-secondary hover:text-ink-primary"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* User Tenant Mappings */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
        <section className="xl:col-span-2 bg-surface border border-border-hairline rounded-lg overflow-hidden">
          <div className="p-4 border-b border-border-hairline flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-ink-primary">
              Users &amp; Tenant Assignments ({tenants.length})
            </h2>
            <div className="relative w-56">
              <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search email, customer, partner…"
                className="w-full pl-8 pr-3 py-1.5 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-border-hairline bg-surface-muted/60 text-xs font-medium text-ink-secondary">
                  <th className="py-2.5 px-4 whitespace-nowrap">User</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Customer · Distributor</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Role</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Allowed MCPs</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-hairline text-xs">
                {loading ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-ink-muted">
                      Loading users…
                    </td>
                  </tr>
                ) : filteredTenants.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-ink-muted">
                      No matching users found.
                    </td>
                  </tr>
                ) : (
                  filteredTenants.map((t) => {
                    const active = t.uid === selectedUid;
                    return (
                      <tr
                        key={t.uid}
                        onClick={() => selectTenantForEdit(t)}
                        className={`cursor-pointer transition-colors ${
                          active ? 'bg-accent-soft' : 'hover:bg-surface-muted/40'
                        }`}
                      >
                        <td className="py-2.5 px-4">
                          <div className="font-medium text-ink-primary">
                            {t.displayName || 'Unnamed'}
                          </div>
                          <div className="text-ink-muted mt-0.5">{t.email}</div>
                        </td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-ink-primary whitespace-nowrap">
                          {t.customerId || 'Unassigned'}
                          {t.distributorId ? ` · ${t.distributorId}` : ''}
                        </td>
                        <td className="py-2.5 px-4 text-ink-secondary whitespace-nowrap">
                          {formatRole(t.role)} · {formatBillingMode(t.billingMode)}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-ink-secondary whitespace-nowrap">
                          {t.allowedMcps.length > 0 ? t.allowedMcps.join(', ') : 'None'}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="bg-surface border border-border-hairline rounded-lg p-5">
          {!selectedTenant ? (
            <div className="py-8 text-center">
              <p className="text-sm font-medium text-ink-primary">Select a user row</p>
              <p className="text-xs text-ink-secondary mt-1 leading-relaxed">
                Assign Customer ID, Partner/Distributor ID, billing mode, role, and permitted
                ClearStar MCP tools.
              </p>
            </div>
          ) : (
            <form onSubmit={handleSaveTenant} className="space-y-4">
              <div className="pb-3 border-b border-border-hairline">
                <h3 className="text-sm font-semibold text-ink-primary">
                  {selectedTenant.displayName || selectedTenant.email}
                </h3>
                <p className="text-xs text-ink-muted mt-0.5 font-mono break-all">
                  {selectedTenant.email}
                </p>
              </div>

              <div>
                <label
                  htmlFor="edit-customer-id"
                  className="block text-xs font-medium text-ink-secondary mb-1"
                >
                  Assigned Customer ID
                </label>
                <input
                  id="edit-customer-id"
                  type="text"
                  disabled={!isAdmin}
                  list="registered-customers-list"
                  value={editCustomerId}
                  onChange={(e) => setEditCustomerId(e.target.value)}
                  placeholder={`${instanceConfig.customerIdPrefix}10001`}
                  maxLength={40}
                  className="w-full px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent disabled:opacity-70"
                />
                <datalist id="registered-customers-list">
                  {customers.map((c) => (
                    <option key={c.customerId} value={c.customerId}>
                      {c.name}
                    </option>
                  ))}
                </datalist>
              </div>

              <div>
                <label
                  htmlFor="edit-distributor-id"
                  className="block text-xs font-medium text-ink-secondary mb-1"
                >
                  Partner / Distributor ID
                </label>
                <input
                  id="edit-distributor-id"
                  type="text"
                  disabled={!isAdmin}
                  value={editDistributorId}
                  onChange={(e) => setEditDistributorId(e.target.value)}
                  placeholder="DIST_PARTNER01"
                  maxLength={40}
                  className="w-full px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent disabled:opacity-70"
                />
              </div>

              <div>
                <label
                  htmlFor="edit-role"
                  className="block text-xs font-medium text-ink-secondary mb-1"
                >
                  Role
                </label>
                <select
                  id="edit-role"
                  disabled={!isAdmin}
                  value={editRole}
                  onChange={(e) => setEditRole(e.target.value as UserRole)}
                  className="w-full px-3 py-2 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent disabled:opacity-70"
                >
                  {ALLOWED_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {formatRole(r)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="edit-billing"
                  className="block text-xs font-medium text-ink-secondary mb-1"
                >
                  Billing mode
                </label>
                <select
                  id="edit-billing"
                  disabled={!isAdmin}
                  value={editBillingMode}
                  onChange={(e) => setEditBillingMode(e.target.value as BillingMode)}
                  className="w-full px-3 py-2 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent disabled:opacity-70"
                >
                  {ALLOWED_BILLING_MODES.map((m) => (
                    <option key={m} value={m}>
                      {formatBillingMode(m)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="edit-default-service"
                  className="block text-xs font-medium text-ink-secondary mb-1"
                >
                  Default ScreenMeNow Service ID
                </label>
                <input
                  id="edit-default-service"
                  type="text"
                  disabled={!isAdmin}
                  value={editDefaultServiceId}
                  onChange={(e) => setEditDefaultServiceId(e.target.value)}
                  placeholder="PANEL5"
                  maxLength={40}
                  className="w-full px-3 py-2 text-xs font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent disabled:opacity-70"
                />
              </div>

              <div>
                <span className="block text-xs font-medium text-ink-secondary mb-2">
                  Allowed ClearStar MCPs
                </span>
                <div className="space-y-2">
                  {ALLOWED_MCPS.map((mcp) => (
                    <label
                      key={mcp}
                      className="flex items-center gap-2.5 text-xs text-ink-primary cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        disabled={!isAdmin}
                        checked={editMcps.includes(mcp)}
                        onChange={() => toggleMcp(mcp)}
                        className="rounded border-border-strong text-accent focus:ring-accent"
                      />
                      <span className="font-mono">{mcp}</span>
                    </label>
                  ))}
                </div>
              </div>

              {isAdmin ? (
                <button
                  type="submit"
                  disabled={saveBusy}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  {saveBusy ? 'Saving…' : 'Save User Permissions'}
                </button>
              ) : (
                <p className="text-xs text-ink-muted">
                  Platform Admin role is required to modify RBAC allowlists.
                </p>
              )}
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
