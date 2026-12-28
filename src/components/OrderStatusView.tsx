import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Barcode,
  ChevronRight,
  DownloadCloud,
  ExternalLink,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import {
  collection,
  doc,
  getDoc,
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
  fetchAuroraProfiles,
  fetchAuroraServices,
  fetchAuroraStatus,
  fetchWebCcfBarcode,
} from '../lib/api';
import {
  PROFILE_NUMBER_REGEX,
  type FailClosedPayload,
  type OrderPointer,
  type OrderStatus,
  type SanitizedAuroraServicePackage,
  type SanitizedBarcodeResult,
  type SanitizedOrderStatus,
  type ServiceLaneId,
} from '../shared/types';
import { getServiceLane } from '../config/serviceLanes';
import { LockStatePanel, OrderStatusLabel, SystemModeLabel } from './StatusPrimitives';

type ProfileScopeTab = 'active' | 'archived' | 'completed' | 'dry_run' | 'all';

function formatTimestamp(val: unknown): string {
  if (!val) return '—';
  if (typeof val === 'string') {
    const d = new Date(val);
    return Number.isNaN(d.getTime())
      ? '—'
      : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  if (
    typeof val === 'object' &&
    val !== null &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }
  return '—';
}

export function OrderStatusView({
  onNavigateToOrders,
}: {
  onNavigateToOrders: () => void;
}) {
  const { user, isPartnerAdmin, diagnostics, instanceConfig } = useAuth();
  const { activeCustomerId, activeCustomer, activeDistributorId } = useCustomer();
  const auroraStatus = diagnostics?.systems.find((s) => s.id === 'aurora');
  const webccfStatus = diagnostics?.systems.find((s) => s.id === 'webccf');

  const [profileNumber, setProfileNumber] = useState('');
  const [lookupBusy, setLookupBusy] = useState<'aurora' | 'webccf' | 'hydrate_list' | null>(null);
  const [lookupError, setLookupError] = useState<FailClosedPayload | null>(null);
  const [auroraResult, setAuroraResult] = useState<SanitizedOrderStatus | null>(null);
  const [barcodeResult, setBarcodeResult] = useState<SanitizedBarcodeResult | null>(null);
  const [auroraServices, setAuroraServices] = useState<SanitizedAuroraServicePackage[]>([]);
  const [drillNotice, setDrillNotice] = useState('');

  const [pointers, setPointers] = useState<OrderPointer[]>([]);
  const [loadingPointers, setLoadingPointers] = useState(false);
  const [pointersError, setPointersError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeTab, setScopeTab] = useState<ProfileScopeTab>('active');

  useEffect(() => {
    setAuroraResult(null);
    setBarcodeResult(null);
    setAuroraServices([]);
    setDrillNotice('');
    setLookupError(null);
    setProfileNumber('');
    setSearchQuery('');
  }, [activeCustomerId]);

  const loadOrderPointers = useCallback(async () => {
    if (!user || !activeCustomerId) {
      setPointers([]);
      return;
    }

    setLoadingPointers(true);
    setPointersError('');
    const colPath = 'order_pointers';
    try {
      const q = query(
        collection(db, colPath),
        where('customerId', '==', activeCustomerId),
        limit(100)
      );
      const snap = await getDocs(q);
      const rows: OrderPointer[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          docId: d.id,
          customerId: String(data.customerId ?? ''),
          distributorId: String(data.distributorId ?? ''),
          profileNumber: String(data.profileNumber ?? ''),
          serviceId: String(data.serviceId ?? ''),
          laneId: (data.laneId ?? 'workplace') as ServiceLaneId,
          provider: (data.provider ?? 'screenmenow') as OrderPointer['provider'],
          status: (data.status ?? 'in_progress') as OrderStatus,
          stage: String(data.stage ?? ''),
          registrationId: String(data.registrationId ?? ''),
          dryRun: Boolean(data.dryRun),
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
        };
      });
      setPointers(rows);
    } catch (err) {
      setPointersError('Could not load order pointers for this customer.');
      handleFirestoreError(err, OperationType.LIST, colPath);
    } finally {
      setLoadingPointers(false);
    }
  }, [user, activeCustomerId]);

  useEffect(() => {
    void loadOrderPointers();
  }, [loadOrderPointers]);

  const validateLookupInputs = (): FailClosedPayload | null => {
    if (!activeCustomerId) {
      return {
        status: 403,
        code: 'TENANT_UNASSIGNED',
        error: isPartnerAdmin
          ? 'Select or create a customer in the top bar first.'
          : 'Your account is not yet assigned to a customer.',
      };
    }
    const cleanProfile = profileNumber.replace(/\D/g, '');
    if (!PROFILE_NUMBER_REGEX.test(cleanProfile)) {
      return {
        status: 400,
        code: 'VALIDATION_FAILED',
        error: 'Enter the exact 16-digit ScreenMeNow Profile #.',
      };
    }
    return null;
  };

  const requestScope: 'active' | 'archived' | 'all' =
    scopeTab === 'archived' ? 'archived' : scopeTab === 'all' ? 'all' : 'active';

  const upsertPointerSafe = async (payload: {
    docId: string;
    customerId: string;
    distributorId: string;
    profileNumber: string;
    serviceId: string;
    provider: 'aurora' | 'webccf';
    status: OrderStatus;
    stage: string;
    registrationId: string;
    dryRun: boolean;
  }) => {
    if (!user?.emailVerified) return;
    try {
      const ref = doc(db, 'order_pointers', payload.docId);
      const existing = await getDoc(ref);
      if (existing.exists()) {
        await updateDoc(ref, {
          profileNumber: payload.profileNumber,
          status: payload.status,
          stage: payload.stage.slice(0, 80),
          registrationId: payload.registrationId.slice(0, 64),
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(ref, {
          docId: payload.docId,
          customerId: payload.customerId,
          distributorId: payload.distributorId,
          profileNumber: payload.profileNumber,
          serviceId: payload.serviceId || 'standard',
          laneId: 'workplace',
          provider: payload.provider,
          status: payload.status,
          stage: payload.stage.slice(0, 80),
          registrationId: payload.registrationId.slice(0, 64),
          dryRun: payload.dryRun,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } catch {
      // non-blocking cache failure if doc is terminal
    }
  };

  // Level 2 Progressive Drill-Down: Pull active/archived Profile #s + active Services from Aurora MCP
  const handleHydrateFromAurora = async () => {
    setLookupError(null);
    setDrillNotice('');
    if (!activeCustomerId) {
      setLookupError({
        status: 403,
        code: 'TENANT_UNASSIGNED',
        system: 'aurora',
        error: isPartnerAdmin
          ? 'Select or create a customer in the top bar first.'
          : 'Your account is not yet assigned to a customer.',
      });
      return;
    }

    setLookupBusy('hydrate_list');
    try {
      const [profilesResp, servicesResp] = await Promise.all([
        fetchAuroraProfiles({
          customerId: activeCustomerId,
          scope: requestScope,
          limit: 50,
        }),
        fetchAuroraServices({ customerId: activeCustomerId }),
      ]);

      if (!profilesResp.ok) {
        setLookupError(profilesResp.error);
        return;
      }

      if (servicesResp.ok) {
        setAuroraServices(servicesResp.data.services);
      }

      for (const row of profilesResp.data.profiles) {
        await upsertPointerSafe({
          docId: `AURORA_${row.profileNumber}`,
          customerId: row.customerId,
          distributorId:
            row.distributorId || activeCustomer?.distributorId || activeDistributorId,
          profileNumber: row.profileNumber,
          serviceId: row.serviceId,
          provider: 'aurora',
          status: row.status,
          stage: row.stage,
          registrationId: '',
          dryRun: row.dryRun,
        });
      }

      setDrillNotice(
        `Hydrated ${profilesResp.data.profiles.length} Aurora profile(s)` +
          (servicesResp.ok ? ` and ${servicesResp.data.services.length} active service package(s).` : '.')
      );
      await loadOrderPointers();
    } finally {
      setLookupBusy(null);
    }
  };

  const runAuroraDetailLookup = async (targetProfile: string) => {
    setLookupError(null);
    setAuroraResult(null);
    setBarcodeResult(null);
    setProfileNumber(targetProfile);

    setLookupBusy('aurora');
    try {
      const result = await fetchAuroraStatus({
        customerId: activeCustomerId,
        profileNumber: targetProfile,
        scope: requestScope,
      });
      if (!result.ok) {
        setLookupError(result.error);
        return;
      }
      setAuroraResult(result.data);

      await upsertPointerSafe({
        docId: `AURORA_${targetProfile}`,
        customerId: result.data.customerId,
        distributorId:
          result.data.distributorId || activeCustomer?.distributorId || activeDistributorId,
        profileNumber: result.data.profileNumber,
        serviceId: result.data.serviceId || 'standard',
        provider: 'aurora',
        status: result.data.status,
        stage: result.data.stage,
        registrationId: '',
        dryRun: result.data.dryRun,
      });
      void loadOrderPointers();
    } finally {
      setLookupBusy(null);
    }
  };

  const handleAuroraLookup = async (e: FormEvent) => {
    e.preventDefault();
    const validation = validateLookupInputs();
    if (validation) {
      setLookupError(validation);
      return;
    }
    await runAuroraDetailLookup(profileNumber.replace(/\D/g, ''));
  };

  const runWebCcfLookup = async (targetProfile: string) => {
    setLookupError(null);
    setBarcodeResult(null);
    setProfileNumber(targetProfile);

    setLookupBusy('webccf');
    try {
      const result = await fetchWebCcfBarcode({
        customerId: activeCustomerId,
        profileNumber: targetProfile,
      });
      if (!result.ok) {
        setLookupError(result.error);
        return;
      }
      setBarcodeResult(result.data);

      await upsertPointerSafe({
        docId: `WEBCCF_${targetProfile}`,
        customerId: result.data.customerId,
        distributorId:
          result.data.distributorId || activeCustomer?.distributorId || activeDistributorId,
        profileNumber: result.data.profileNumber,
        serviceId: 'webccf',
        provider: 'webccf',
        status: result.data.status,
        stage: result.data.stage,
        registrationId: result.data.registrationId,
        dryRun: result.data.dryRun,
      });
      void loadOrderPointers();
    } finally {
      setLookupBusy(null);
    }
  };

  const handleWebCcfLookup = async () => {
    const validation = validateLookupInputs();
    if (validation) {
      setLookupError(validation);
      return;
    }
    await runWebCcfLookup(profileNumber.replace(/\D/g, ''));
  };

  const filteredPointers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return pointers.filter((row) => {
      if (scopeTab === 'archived' && row.status !== 'archived') return false;
      if (scopeTab === 'completed' && row.status !== 'completed') return false;
      if (scopeTab === 'dry_run' && !row.dryRun) return false;
      if (
        scopeTab === 'active' &&
        (row.status === 'archived' ||
          row.status === 'completed' ||
          row.status === 'cancelled' ||
          row.dryRun)
      ) {
        return false;
      }
      if (!q) return true;
      return (
        row.docId.toLowerCase().includes(q) ||
        row.profileNumber.toLowerCase().includes(q) ||
        row.serviceId.toLowerCase().includes(q) ||
        row.registrationId.toLowerCase().includes(q) ||
        row.stage.toLowerCase().includes(q)
      );
    });
  }, [pointers, searchQuery, scopeTab]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-border-hairline">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink-primary">
            Status, Archives &amp; WebCCF Barcodes
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary mt-1.5">
            <span className="font-mono tabular-nums text-ink-primary">
              {activeCustomer
                ? `${activeCustomer.name} (${activeCustomer.customerId})`
                : activeCustomerId || 'No customer selected'}
            </span>
            <span aria-hidden="true">·</span>
            <span>Aurora:</span>
            <SystemModeLabel status={auroraStatus} />
            <span aria-hidden="true">·</span>
            <span>WebCCF:</span>
            <SystemModeLabel status={webccfStatus} />
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-ink-muted" />
              PII Check Valve Active
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={lookupBusy !== null}
            onClick={() => void handleHydrateFromAurora()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <DownloadCloud className="w-3.5 h-3.5" />
            {lookupBusy === 'hydrate_list'
              ? 'Pulling from Aurora…'
              : 'Pull Aurora Profiles & Services'}
          </button>
          <a
            href={instanceConfig.auroraB2bPortalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            Open Aurora B2B
          </a>
          <button
            type="button"
            onClick={() => void loadOrderPointers()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* Progressive Drill-Down Breadcrumb & Hydrated Services */}
      <div className="bg-surface border border-border-hairline rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-1.5 text-ink-secondary">
          <span className="font-semibold text-ink-primary">Progressive Drill-Down:</span>
          <span className="font-mono text-accent">
            1. {activeCustomerId || 'Select Customer'}
          </span>
          <ChevronRight className="w-3.5 h-3.5 text-ink-muted" />
          <span>2. Pull Aurora Profiles</span>
          <ChevronRight className="w-3.5 h-3.5 text-ink-muted" />
          <span>3. Click any 16-digit Profile # &rarr; Aurora Detail + WebCCF Barcode</span>
        </div>
        {drillNotice && <span className="text-status-ok font-medium">{drillNotice}</span>}
      </div>

      {auroraServices.length > 0 && (
        <div className="bg-accent-soft border border-border-hairline rounded-lg px-4 py-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-ink-primary">
            Aurora Active Service Packages ({auroraServices.length}):
          </span>
          {auroraServices.map((svc) => (
            <span
              key={svc.serviceId}
              className="px-2 py-0.5 font-mono text-[11px] bg-surface border border-border-hairline rounded text-ink-primary"
            >
              {svc.serviceId}
            </span>
          ))}
        </div>
      )}

      {/* Live Fail-Closed Lookup Bar */}
      <section className="bg-surface border border-border-hairline rounded-lg p-6">
        <h2 className="text-base font-semibold text-ink-primary">
          Level 3 Profile Detail for{' '}
          <span className="font-mono text-sm">{activeCustomerId || 'Selected Customer'}</span>
        </h2>
        <p className="text-sm text-ink-secondary mt-1 leading-relaxed">
          Click any 16-digit Profile # row below or enter one manually to fetch sanitized Aurora
          milestones and hand off directly to WebCCF for the RegistrationID clinic barcode. All
          SSN, DOB, donor addresses, and raw lab/MRO results are stripped on the server.
        </p>

        <form
          onSubmit={handleAuroraLookup}
          className="mt-5 flex flex-col lg:flex-row lg:items-end gap-4"
        >
          <div className="flex-1 min-w-0">
            <label
              htmlFor="lookup-profile-number"
              className="block text-xs font-medium text-ink-secondary mb-1.5"
            >
              16-digit ScreenMeNow Profile #
            </label>
            <input
              id="lookup-profile-number"
              type="text"
              inputMode="numeric"
              value={profileNumber}
              onChange={(e) =>
                setProfileNumber(e.target.value.replace(/\D/g, '').slice(0, 16))
              }
              placeholder="0000000000000000"
              maxLength={16}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="submit"
              disabled={lookupBusy !== null}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Search className="w-4 h-4" />
              {lookupBusy === 'aurora'
                ? 'Hydrating…'
                : scopeTab === 'archived'
                  ? 'Fetch Archived Profile'
                  : 'Fetch Aurora Detail'}
            </button>
            <button
              type="button"
              disabled={lookupBusy !== null}
              onClick={handleWebCcfLookup}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Barcode className="w-4 h-4" />
              {lookupBusy === 'webccf' ? 'Checking WebCCF…' : 'Lookup WebCCF Barcode'}
            </button>
          </div>
        </form>

        {lookupError && (
          <div className="mt-5">
            <LockStatePanel error={lookupError} onDismiss={() => setLookupError(null)} />
          </div>
        )}

        {auroraResult && (
          <div className="mt-5 pt-4 border-t border-border-hairline space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-4 text-sm">
              <div>
                <p className="text-xs text-ink-muted">Profile #</p>
                <p className="font-mono text-ink-primary tabular-nums mt-0.5">
                  {auroraResult.profileNumber}
                </p>
              </div>
              <div>
                <p className="text-xs text-ink-muted">Status</p>
                <div className="mt-1">
                  <OrderStatusLabel status={auroraResult.status} />
                </div>
              </div>
              <div>
                <p className="text-xs text-ink-muted">Stage</p>
                <p className="text-ink-primary mt-0.5">{auroraResult.stage}</p>
              </div>
              <div>
                <p className="text-xs text-ink-muted">WebCCF Handoff</p>
                <button
                  type="button"
                  disabled={lookupBusy !== null}
                  onClick={() => void runWebCcfLookup(auroraResult.profileNumber)}
                  className="mt-1 inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:text-accent-hover"
                >
                  <Barcode className="w-3.5 h-3.5" />
                  Fetch Barcode for #{auroraResult.profileNumber.slice(-4)}
                </button>
              </div>
            </div>

            {auroraResult.milestones && auroraResult.milestones.length > 0 && (
              <div className="pt-3 border-t border-border-hairline/70">
                <p className="text-xs font-medium text-ink-secondary mb-2">
                  Sanitized Aurora Milestones (PII Stripped)
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {auroraResult.milestones.map((m, idx) => (
                    <div
                      key={`${m.label}-${idx}`}
                      className="px-3 py-2 rounded border border-border-hairline bg-surface-muted/50 text-xs"
                    >
                      <p className="font-medium text-ink-primary">{m.label}</p>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <OrderStatusLabel status={m.status} />
                        <span className="font-mono text-[11px] text-ink-muted">
                          {formatTimestamp(m.updatedAt)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {barcodeResult && (
          <div className="mt-5 pt-4 border-t border-border-hairline grid grid-cols-1 sm:grid-cols-4 gap-4 text-sm">
            <div>
              <p className="text-xs text-ink-muted">WebCCF RegistrationID</p>
              <p className="font-mono font-semibold text-ink-primary tabular-nums mt-0.5">
                {barcodeResult.registrationId || 'Pending'}
              </p>
            </div>
            <div>
              <p className="text-xs text-ink-muted">Profile #</p>
              <p className="font-mono text-ink-primary tabular-nums mt-0.5">
                {barcodeResult.profileNumber}
              </p>
            </div>
            <div>
              <p className="text-xs text-ink-muted">Status</p>
              <div className="mt-1">
                <OrderStatusLabel status={barcodeResult.status} />
              </div>
            </div>
            <div>
              <p className="text-xs text-ink-muted">Expires</p>
              <p className="font-mono text-ink-primary tabular-nums mt-0.5">
                {barcodeResult.expiresAt || '—'}
              </p>
            </div>
          </div>
        )}
      </section>

      {/* Order Pointers Table */}
      <section className="bg-surface border border-border-hairline rounded-lg overflow-hidden">
        <div className="p-4 border-b border-border-hairline flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-1 p-1 bg-surface-muted rounded-md self-start overflow-x-auto max-w-full">
            {(
              [
                ['active', 'Active'],
                ['archived', 'Archived'],
                ['completed', 'Completed'],
                ['dry_run', 'Dry Run'],
                ['all', 'All'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setScopeTab(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  scopeTab === key
                    ? 'bg-surface text-ink-primary shadow-sm'
                    : 'text-ink-secondary hover:text-ink-primary'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter ID, barcode, stage…"
              className="w-full pl-8 pr-3 py-1.5 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
          </div>
        </div>

        {pointersError && (
          <div className="p-4 text-xs text-status-danger border-b border-border-hairline">
            {pointersError}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-border-hairline bg-surface-muted/60 text-xs font-medium text-ink-secondary">
                <th className="py-2.5 px-4 whitespace-nowrap">Reference / Profile #</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Lane &amp; Service</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Status</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Stage</th>
                <th className="py-2.5 px-4 whitespace-nowrap">WebCCF Barcode</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Mode</th>
                <th className="py-2.5 px-4 text-right whitespace-nowrap">Updated</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-hairline text-xs">
              {!activeCustomerId ? (
                <tr>
                  <td colSpan={7} className="px-4 py-12 text-center">
                    <p className="text-sm font-medium text-ink-primary">
                      {isPartnerAdmin
                        ? 'Select a customer to hydrate profiles'
                        : 'No customer assigned yet'}
                    </p>
                    <p className="text-xs text-ink-secondary mt-1 max-w-md mx-auto leading-relaxed">
                      {isPartnerAdmin
                        ? 'Choose a customer from the top bar (or register one under Admin & Partners) to load their active and archived order pointers.'
                        : 'Once an administrator assigns your account to a ClearStar Customer ID, your order status records will appear here.'}
                    </p>
                  </td>
                </tr>
              ) : loadingPointers ? (
                Array.from({ length: 4 }).map((_, idx) => (
                  <tr key={idx} className="h-10">
                    <td className="px-4" colSpan={7}>
                      <div className="h-3.5 bg-surface-muted rounded w-3/4 animate-pulse" />
                    </td>
                  </tr>
                ))
              ) : filteredPointers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-12 text-center">
                    <p className="text-sm font-medium text-ink-primary">
                      No {scopeTab === 'all' ? '' : `${scopeTab.replace('_', ' ')} `}profiles for{' '}
                      <span className="font-mono">{activeCustomerId}</span>
                    </p>
                    <p className="text-xs text-ink-secondary mt-1 max-w-md mx-auto leading-relaxed">
                      Click Pull Aurora Profiles &amp; Services above or launch a new order in
                      7-Lane Orders.
                    </p>
                    <button
                      type="button"
                      onClick={onNavigateToOrders}
                      className="mt-4 px-3.5 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors"
                    >
                      Go to 7-Lane Orders
                    </button>
                  </td>
                </tr>
              ) : (
                filteredPointers.map((row) => {
                  const canDrill = PROFILE_NUMBER_REGEX.test(row.profileNumber);
                  return (
                    <tr
                      key={row.docId}
                      onClick={() => {
                        if (canDrill) void runAuroraDetailLookup(row.profileNumber);
                      }}
                      title={
                        canDrill
                          ? 'Click to drill down into Aurora detail & WebCCF barcode'
                          : 'Dry run reference (no 16-digit live Profile # yet)'
                      }
                      className={`h-10 transition-colors ${
                        canDrill
                          ? 'cursor-pointer hover:bg-accent-soft/60'
                          : 'hover:bg-surface-muted/40'
                      }`}
                    >
                      <td className="py-2 px-4 font-mono tabular-nums text-ink-primary whitespace-nowrap">
                        {row.profileNumber || row.docId}
                      </td>
                      <td className="py-2 px-4 whitespace-nowrap">
                        <span className="font-mono text-ink-primary">{row.serviceId}</span>
                        <span className="text-ink-muted ml-2">
                          {getServiceLane(row.laneId).eyebrow}
                        </span>
                      </td>
                      <td className="py-2 px-4 whitespace-nowrap">
                        <OrderStatusLabel status={row.status} />
                      </td>
                      <td className="py-2 px-4 text-ink-secondary max-w-[240px] truncate">
                        {row.stage || '—'}
                      </td>
                      <td className="py-2 px-4 font-mono tabular-nums text-ink-primary whitespace-nowrap">
                        {row.registrationId || '—'}
                      </td>
                      <td className="py-2 px-4 text-ink-secondary whitespace-nowrap">
                        {row.dryRun ? 'Dry Run' : 'Live'}
                      </td>
                      <td className="py-2 px-4 font-mono tabular-nums text-ink-muted text-right whitespace-nowrap">
                        {formatTimestamp(row.updatedAt)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
