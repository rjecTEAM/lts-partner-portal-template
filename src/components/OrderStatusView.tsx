import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Barcode, ExternalLink, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import {
  collection,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { useCustomer } from '../context/CustomerContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { fetchAuroraStatus, fetchWebCcfBarcode } from '../lib/api';
import {
  PROFILE_NUMBER_REGEX,
  type FailClosedPayload,
  type OrderPointer,
  type OrderStatus,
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
  const [lookupBusy, setLookupBusy] = useState<'aurora' | 'webccf' | null>(null);
  const [lookupError, setLookupError] = useState<FailClosedPayload | null>(null);
  const [auroraResult, setAuroraResult] = useState<SanitizedOrderStatus | null>(null);
  const [barcodeResult, setBarcodeResult] = useState<SanitizedBarcodeResult | null>(null);

  const [pointers, setPointers] = useState<OrderPointer[]>([]);
  const [loadingPointers, setLoadingPointers] = useState(false);
  const [pointersError, setPointersError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeTab, setScopeTab] = useState<ProfileScopeTab>('active');

  useEffect(() => {
    setAuroraResult(null);
    setBarcodeResult(null);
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

  const handleAuroraLookup = async (e: FormEvent) => {
    e.preventDefault();
    setLookupError(null);
    setAuroraResult(null);
    setBarcodeResult(null);

    const validation = validateLookupInputs();
    if (validation) {
      setLookupError(validation);
      return;
    }

    const cleanProfile = profileNumber.replace(/\D/g, '');
    setLookupBusy('aurora');
    try {
      const result = await fetchAuroraStatus({
        customerId: activeCustomerId,
        profileNumber: cleanProfile,
        scope: requestScope,
      });
      if (!result.ok) {
        setLookupError(result.error);
        return;
      }
      setAuroraResult(result.data);

      if (user?.emailVerified) {
        const docId = `AURORA_${cleanProfile}`;
        try {
          await setDoc(doc(db, 'order_pointers', docId), {
            docId,
            customerId: result.data.customerId,
            distributorId:
              result.data.distributorId || activeCustomer?.distributorId || activeDistributorId,
            profileNumber: result.data.profileNumber,
            serviceId: result.data.serviceId || 'standard',
            laneId: 'workplace',
            provider: 'aurora',
            status: result.data.status,
            stage: result.data.stage.slice(0, 80),
            registrationId: '',
            dryRun: result.data.dryRun,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          void loadOrderPointers();
        } catch {
          // non-blocking cache failure if doc is terminal
        }
      }
    } finally {
      setLookupBusy(null);
    }
  };

  const handleWebCcfLookup = async () => {
    setLookupError(null);
    setAuroraResult(null);
    setBarcodeResult(null);

    const validation = validateLookupInputs();
    if (validation) {
      setLookupError(validation);
      return;
    }

    const cleanProfile = profileNumber.replace(/\D/g, '');
    setLookupBusy('webccf');
    try {
      const result = await fetchWebCcfBarcode({
        customerId: activeCustomerId,
        profileNumber: cleanProfile,
      });
      if (!result.ok) {
        setLookupError(result.error);
        return;
      }
      setBarcodeResult(result.data);

      if (user?.emailVerified) {
        const docId = `WEBCCF_${cleanProfile}`;
        try {
          await setDoc(doc(db, 'order_pointers', docId), {
            docId,
            customerId: result.data.customerId,
            distributorId:
              result.data.distributorId || activeCustomer?.distributorId || activeDistributorId,
            profileNumber: result.data.profileNumber,
            serviceId: 'webccf',
            laneId: 'workplace',
            provider: 'webccf',
            status: result.data.status,
            stage: result.data.stage.slice(0, 80),
            registrationId: result.data.registrationId.slice(0, 64),
            dryRun: result.data.dryRun,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          void loadOrderPointers();
        } catch {
          // non-blocking cache failure
        }
      }
    } finally {
      setLookupBusy(null);
    }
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

      {/* Live Fail-Closed Lookup Bar */}
      <section className="bg-surface border border-border-hairline rounded-lg p-6">
        <h2 className="text-base font-semibold text-ink-primary">
          Request Profile for{' '}
          <span className="font-mono text-sm">{activeCustomerId || 'Selected Customer'}</span>
        </h2>
        <p className="text-sm text-ink-secondary mt-1 leading-relaxed">
          Fetches active or archived profile status from Aurora (matching the selected tab below)
          or RegistrationID clinic barcode from WebCCF. All SSN, DOB, donor addresses, and raw
          lab/MRO results are stripped on the server before reaching this portal.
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
                  : 'Fetch Aurora Status'}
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
          <div className="mt-5 pt-4 border-t border-border-hairline grid grid-cols-1 sm:grid-cols-4 gap-4 text-sm">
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
              <p className="text-xs text-ink-muted">Customer ID</p>
              <p className="font-mono text-ink-primary tabular-nums mt-0.5">
                {auroraResult.customerId}
              </p>
            </div>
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
                      Non-PII status and barcode records appear here once fetched from Aurora or
                      created through 7-Lane Orders.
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
                filteredPointers.map((row) => (
                  <tr key={row.docId} className="h-10 hover:bg-surface-muted/40 transition-colors">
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
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
