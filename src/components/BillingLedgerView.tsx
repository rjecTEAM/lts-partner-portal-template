import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CreditCard,
  Download,
  ExternalLink,
  FileSpreadsheet,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldCheck,
  TrendingUp,
  Upload,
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
import { requestBillingReconciliation, requestStripeBillingPortal } from '../lib/api';
import {
  ALLOWED_BILLING_MODES,
  ALLOWED_COMMISSION_MODELS,
  formatBillingMode,
  formatCommissionModel,
  type BillingMode,
  type BillingStatementEntry,
  type CommissionLedgerEntry,
  type CommissionModel,
  type FailClosedPayload,
  type MergedRateCardItem,
  type PayoutStatus,
  type ReconciliationStatus,
  type ServiceLaneId,
} from '../shared/types';
import {
  buildCommissionCsv,
  buildStatementsCsv,
  calculateOrderSplit,
  formatCents,
} from '../shared/billing';
import { RateCardImportArraySchema } from '../config/billingRateCard';
import { getServiceLane } from '../config/serviceLanes';
import {
  LockStatePanel,
  PayoutStatusLabel,
  ReconciliationStatusLabel,
} from './StatusPrimitives';

type BillingSubTab = 'statements' | 'commissions' | 'rate_card';

function formatDate(val: unknown): string {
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

function triggerCsvDownload(filename: string, csvText: string) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function BillingLedgerView({
  onNavigateToOrders,
}: {
  onNavigateToOrders: () => void;
}) {
  const { user, isAdmin, isPartnerAdmin, instanceConfig, diagnostics } = useAuth();
  const {
    activeCustomerId,
    activeCustomer,
    activeDistributorId,
    partnerRateCard,
    saveRateCardItems,
  } = useCustomer();

  const [subTab, setSubTab] = useState<BillingSubTab>('statements');
  const [statements, setStatements] = useState<BillingStatementEntry[]>([]);
  const [commissions, setCommissions] = useState<CommissionLedgerEntry[]>([]);
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [search, setSearch] = useState('');
  const [modeFilter, setModeFilter] = useState<'all' | BillingMode>('all');

  const [portalBusy, setPortalBusy] = useState(false);
  const [reconcileBusy, setReconcileBusy] = useState(false);
  const [actionError, setActionError] = useState<FailClosedPayload | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Rate card editor + OneDrive JSON importer state (admin/partner only)
  const [draftRates, setDraftRates] = useState<MergedRateCardItem[]>([]);
  const [rateBusy, setRateBusy] = useState(false);
  const [showJsonImport, setShowJsonImport] = useState(false);
  const [jsonInput, setJsonInput] = useState('');

  useEffect(() => {
    setDraftRates(partnerRateCard.map((r) => ({ ...r })));
  }, [partnerRateCard]);

  const loadBillingData = useCallback(async () => {
    if (!user) {
      setStatements([]);
      setCommissions([]);
      return;
    }

    setLoadingLedger(true);
    try {
      if (activeCustomerId) {
        const stmtSnap = await getDocs(
          query(
            collection(db, 'billing_statements'),
            where('customerId', '==', activeCustomerId),
            limit(100)
          )
        );
        const rows: BillingStatementEntry[] = stmtSnap.docs.map((d) => {
          const raw = d.data();
          return {
            docId: d.id,
            customerId: String(raw.customerId ?? ''),
            distributorId: String(raw.distributorId ?? ''),
            profileNumber: String(raw.profileNumber ?? ''),
            serviceId: String(raw.serviceId ?? ''),
            laneId: (raw.laneId ?? 'workplace') as ServiceLaneId,
            billingMode: (raw.billingMode ?? 'pay_per_profile') as BillingMode,
            retailCents: Math.max(0, Math.round(Number(raw.retailCents ?? 0))),
            stripeInvoiceId: String(raw.stripeInvoiceId ?? ''),
            stripePaymentIntentId: String(raw.stripePaymentIntentId ?? ''),
            reconciliationStatus: (raw.reconciliationStatus ??
              'pending_charge') as ReconciliationStatus,
            dryRun: Boolean(raw.dryRun),
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
          };
        });
        setStatements(rows);
      } else {
        setStatements([]);
      }

      if (isPartnerAdmin) {
        const col = collection(db, 'commission_ledger');
        const commQuery =
          !isAdmin && activeDistributorId
            ? query(col, where('distributorId', '==', activeDistributorId), limit(100))
            : activeCustomerId
              ? query(col, where('customerId', '==', activeCustomerId), limit(100))
              : query(col, limit(100));

        const commSnap = await getDocs(commQuery);
        const commRows: CommissionLedgerEntry[] = commSnap.docs.map((d) => {
          const raw = d.data();
          return {
            docId: d.id,
            distributorId: String(raw.distributorId ?? ''),
            customerId: String(raw.customerId ?? ''),
            profileNumber: String(raw.profileNumber ?? ''),
            serviceId: String(raw.serviceId ?? ''),
            laneId: (raw.laneId ?? 'workplace') as ServiceLaneId,
            billingMode: (raw.billingMode ?? 'pay_per_profile') as BillingMode,
            retailCents: Math.max(0, Math.round(Number(raw.retailCents ?? 0))),
            wholesaleCents: Math.max(0, Math.round(Number(raw.wholesaleCents ?? 0))),
            stripeFeeCents: Math.max(0, Math.round(Number(raw.stripeFeeCents ?? 0))),
            partnerNetCents: Math.max(0, Math.round(Number(raw.partnerNetCents ?? 0))),
            ltsNetCents: Math.max(0, Math.round(Number(raw.ltsNetCents ?? 0))),
            stripePaymentIntentId: String(raw.stripePaymentIntentId ?? ''),
            stripeInvoiceId: String(raw.stripeInvoiceId ?? ''),
            stripeTransferId: String(raw.stripeTransferId ?? ''),
            payoutStatus: (raw.payoutStatus ?? 'pending_settlement') as PayoutStatus,
            dryRun: Boolean(raw.dryRun),
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
          };
        });
        setCommissions(commRows);
      } else {
        setCommissions([]);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'billing_statements');
    } finally {
      setLoadingLedger(false);
    }
  }, [user, activeCustomerId, isAdmin, isPartnerAdmin, activeDistributorId]);

  useEffect(() => {
    void loadBillingData();
  }, [loadBillingData]);

  const handleOpenStripePortal = async () => {
    setActionError(null);
    setPortalBusy(true);
    try {
      const result = await requestStripeBillingPortal({
        customerId: activeCustomerId || undefined,
        returnUrl: window.location.href,
      });
      if (!result.ok) {
        setActionError(result.error);
        return;
      }
      window.open(result.data.portalUrl, '_blank', 'noopener,noreferrer');
    } finally {
      setPortalBusy(false);
    }
  };

  const handleSyncAzureBilling = async () => {
    setActionError(null);
    setFeedback(null);
    setReconcileBusy(true);
    try {
      const result = await requestBillingReconciliation({
        customerId: activeCustomerId || undefined,
      });
      if (!result.ok) {
        setActionError(result.error);
        return;
      }

      if (user?.emailVerified) {
        for (const stmt of result.data.statements) {
          if (!stmt.docId) continue;
          try {
            const ref = doc(db, 'billing_statements', stmt.docId);
            const existing = await getDoc(ref);
            if (existing.exists()) {
              await updateDoc(ref, {
                profileNumber: stmt.profileNumber,
                serviceId: stmt.serviceId,
                laneId: stmt.laneId,
                billingMode: stmt.billingMode,
                retailCents: stmt.retailCents,
                stripeInvoiceId: stmt.stripeInvoiceId,
                stripePaymentIntentId: stmt.stripePaymentIntentId,
                reconciliationStatus: stmt.reconciliationStatus,
                dryRun: stmt.dryRun,
                updatedAt: serverTimestamp(),
              });
            } else {
              await setDoc(ref, {
                ...stmt,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
          } catch {
            // non-blocking per-row write guard for non-admin updates
          }
        }
        if (isPartnerAdmin) {
          for (const comm of result.data.commissions) {
            if (!comm.docId) continue;
            try {
              const ref = doc(db, 'commission_ledger', comm.docId);
              const existing = await getDoc(ref);
              if (existing.exists()) {
                await updateDoc(ref, {
                  profileNumber: comm.profileNumber,
                  serviceId: comm.serviceId,
                  laneId: comm.laneId,
                  billingMode: comm.billingMode,
                  retailCents: comm.retailCents,
                  wholesaleCents: comm.wholesaleCents,
                  stripeFeeCents: comm.stripeFeeCents,
                  partnerNetCents: comm.partnerNetCents,
                  ltsNetCents: comm.ltsNetCents,
                  stripePaymentIntentId: comm.stripePaymentIntentId,
                  stripeInvoiceId: comm.stripeInvoiceId,
                  stripeTransferId: comm.stripeTransferId,
                  payoutStatus: comm.payoutStatus,
                  dryRun: comm.dryRun,
                  updatedAt: serverTimestamp(),
                });
              } else {
                await setDoc(ref, {
                  ...comm,
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                });
              }
            } catch {
              // non-blocking per-row write guard for non-admin updates
            }
          }
        }
      }

      setFeedback({
        type: 'ok',
        text: `Synced ${result.data.statements.length} statement row(s) from Azure MCP Gateway.`,
      });
      await loadBillingData();
    } finally {
      setReconcileBusy(false);
    }
  };

  const filteredStatements = useMemo(() => {
    const q = search.trim().toLowerCase();
    return statements.filter((row) => {
      if (modeFilter !== 'all' && row.billingMode !== modeFilter) return false;
      if (!q) return true;
      return (
        row.docId.toLowerCase().includes(q) ||
        row.profileNumber.toLowerCase().includes(q) ||
        row.serviceId.toLowerCase().includes(q) ||
        row.stripeInvoiceId.toLowerCase().includes(q) ||
        row.stripePaymentIntentId.toLowerCase().includes(q)
      );
    });
  }, [statements, search, modeFilter]);

  const statementTotals = useMemo(() => {
    let totalRetail = 0;
    let openNet30 = 0;
    let settledCard = 0;
    let liveCount = 0;
    for (const row of statements) {
      if (row.dryRun) continue;
      liveCount += 1;
      totalRetail += row.retailCents;
      if (row.billingMode === 'monthly_net30' && row.reconciliationStatus === 'invoiced_net30') {
        openNet30 += row.retailCents;
      }
      if (
        row.billingMode !== 'monthly_net30' &&
        (row.reconciliationStatus === 'settled_aurora' || row.reconciliationStatus === 'paid_out')
      ) {
        settledCard += row.retailCents;
      }
    }
    return { totalRetail, openNet30, settledCard, liveCount };
  }, [statements]);

  const commissionTotals = useMemo(() => {
    let grossRetail = 0;
    let wholesale = 0;
    let stripeFees = 0;
    let partnerNet = 0;
    let transferred = 0;
    for (const row of commissions) {
      if (row.dryRun) continue;
      grossRetail += row.retailCents;
      wholesale += row.wholesaleCents;
      stripeFees += row.stripeFeeCents;
      partnerNet += row.partnerNetCents;
      if (row.payoutStatus === 'transferred') {
        transferred += row.partnerNetCents;
      }
    }
    return { grossRetail, wholesale, stripeFees, partnerNet, transferred };
  }, [commissions]);

  const updateDraftRate = (
    serviceId: string,
    patch: Partial<MergedRateCardItem>
  ) => {
    setDraftRates((prev) =>
      prev.map((item) => (item.serviceId === serviceId ? { ...item, ...patch } : item))
    );
  };

  const handleSaveRates = async () => {
    setFeedback(null);
    setRateBusy(true);
    try {
      await saveRateCardItems(draftRates.map((r) => ({ ...r, isPlaceholder: false })));
      setFeedback({
        type: 'ok',
        text: 'Saved updated Rate Card to Firestore (/service_catalog + /partner_rate_cards).',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not save rate card.',
      });
    } finally {
      setRateBusy(false);
    }
  };

  const handleImportJsonRates = async () => {
    setFeedback(null);
    setRateBusy(true);
    try {
      const parsedRaw = JSON.parse(jsonInput) as unknown;
      const validated = RateCardImportArraySchema.parse(parsedRaw);
      await saveRateCardItems(validated.map((r) => ({ ...r, isPlaceholder: false })));
      setShowJsonImport(false);
      setJsonInput('');
      setFeedback({
        type: 'ok',
        text: `Imported ${validated.length} billing rate-card package(s) into Firestore.`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text:
          err instanceof Error
            ? `Import validation failed: ${err.message}`
            : 'Invalid JSON rate card.',
      });
    } finally {
      setRateBusy(false);
    }
  };

  const hasPlaceholderRates = draftRates.some((r) => r.isPlaceholder);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-border-hairline">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink-primary">
            {isPartnerAdmin ? 'Billing, Invoices & Profit Share' : 'Billing & Receipts'}
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary mt-1.5">
            <span className="font-mono tabular-nums text-ink-primary">
              {activeCustomer
                ? `${activeCustomer.name} (${activeCustomer.customerId})`
                : activeCustomerId || 'No account selected'}
            </span>
            {isPartnerAdmin ? (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  Stripe Portal:{' '}
                  <strong className="text-ink-primary font-medium">
                    {diagnostics?.stripePortalConfigured ? 'Configured' : 'Locked (403)'}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-ink-muted" />
                  Non-PII Ledger Only
                </span>
              </>
            ) : (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-ink-muted" />
                  Secure Stripe Billing &amp; Statements
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {isPartnerAdmin && (
            <button
              type="button"
              disabled={reconcileBusy}
              onClick={() => void handleSyncAzureBilling()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {reconcileBusy ? 'Syncing Azure…' : 'Sync Azure Ledger'}
            </button>
          )}
          <button
            type="button"
            disabled={portalBusy}
            onClick={() => void handleOpenStripePortal()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap shadow-xs"
          >
            <CreditCard className="w-3.5 h-3.5" />
            {portalBusy
              ? 'Opening Portal…'
              : isPartnerAdmin
                ? 'Open Stripe Customer Portal'
                : 'Manage Billing & Receipts'}
          </button>
        </div>
      </div>

      {/* Quick Customer Doors (Zero Extra Logins) */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <button
          type="button"
          onClick={() => void handleOpenStripePortal()}
          className="text-left bg-surface border border-border-hairline hover:border-accent/40 hover:shadow-xs rounded-xl p-4 transition-all"
        >
          <div className="flex items-center justify-between text-accent">
            <span className="text-[11px] font-mono font-semibold uppercase tracking-wider">
              {isPartnerAdmin ? 'Stripe Customer Portal' : 'Billing Portal'}
            </span>
            <ExternalLink className="w-3.5 h-3.5" />
          </div>
          <p className="text-sm font-semibold text-ink-primary mt-1.5">
            Receipts, Invoices &amp; Cards
          </p>
          <p className="text-xs text-ink-secondary mt-1 leading-relaxed">
            Download PDF invoices, review paid receipts, or update your payment method.
          </p>
        </button>

        <button
          type="button"
          onClick={onNavigateToOrders}
          className="text-left bg-surface border border-border-hairline hover:border-accent/40 hover:shadow-xs rounded-xl p-4 transition-all"
        >
          <div className="flex items-center justify-between text-accent">
            <span className="text-[11px] font-mono font-semibold uppercase tracking-wider">
              Direct Ordering
            </span>
            <Send className="w-3.5 h-3.5" />
          </div>
          <p className="text-sm font-semibold text-ink-primary mt-1.5">
            {isPartnerAdmin ? 'Order a New Test (7 Lanes)' : 'Order a New Screening'}
          </p>
          <p className="text-xs text-ink-secondary mt-1 leading-relaxed">
            Send an applicant invite or launch checkout for instant clinic barcode passes.
          </p>
        </button>

        <a
          href={instanceConfig.applicantPortalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-left bg-surface border border-border-hairline hover:border-accent/40 hover:shadow-xs rounded-xl p-4 transition-all block"
        >
          <div className="flex items-center justify-between text-accent">
            <span className="text-[11px] font-mono font-semibold uppercase tracking-wider">
              Applicant Results
            </span>
            <ExternalLink className="w-3.5 h-3.5" />
          </div>
          <p className="text-sm font-semibold text-ink-primary mt-1.5">
            ClearStar Applicant Portal
          </p>
          <p className="text-xs text-ink-secondary mt-1 leading-relaxed">
            Applicants view active clinic passes and confidential reports inside ClearStar.
          </p>
        </a>

        <button
          type="button"
          onClick={() =>
            triggerCsvDownload(
              `billing-statement-${activeCustomerId || 'all'}.csv`,
              buildStatementsCsv(filteredStatements)
            )
          }
          className="text-left bg-surface border border-border-hairline hover:border-accent/40 hover:shadow-xs rounded-xl p-4 transition-all"
        >
          <div className="flex items-center justify-between text-accent">
            <span className="text-[11px] font-mono font-semibold uppercase tracking-wider">
              Accounting Export
            </span>
            <Download className="w-3.5 h-3.5" />
          </div>
          <p className="text-sm font-semibold text-ink-primary mt-1.5">
            Download CSV Statement
          </p>
          <p className="text-xs text-ink-secondary mt-1 leading-relaxed">
            Export order reference line items for QuickBooks, Excel, or Google Sheets.
          </p>
        </button>
      </section>

      {actionError && (
        <LockStatePanel
          error={actionError}
          isPartnerAdmin={isPartnerAdmin}
          supportPhone={instanceConfig.supportPhone}
          onDismiss={() => setActionError(null)}
        />
      )}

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

      {/* Sub-navigation Tabs (only show tab bar when Partner/Admin has multiple tabs) */}
      {isPartnerAdmin && (
        <div className="flex items-center gap-1 p-1 bg-surface-muted rounded-lg self-start inline-flex overflow-x-auto max-w-full">
          <button
            type="button"
            onClick={() => setSubTab('statements')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              subTab === 'statements'
                ? 'bg-surface text-ink-primary shadow-xs'
                : 'text-ink-secondary hover:text-ink-primary'
            }`}
          >
            Customer Statements ({statements.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('commissions')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              subTab === 'commissions'
                ? 'bg-surface text-ink-primary shadow-xs'
                : 'text-ink-secondary hover:text-ink-primary'
            }`}
          >
            Partner Profit Share ({commissions.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('rate_card')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              subTab === 'rate_card'
                ? 'bg-surface text-ink-primary shadow-xs'
                : 'text-ink-secondary hover:text-ink-primary'
            }`}
          >
            Rate Card &amp; OneDrive Import
          </button>
        </div>
      )}

      {/* TAB 1: CUSTOMER STATEMENTS */}
      {subTab === 'statements' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Live Billed Orders</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-ink-primary mt-1">
                {statementTotals.liveCount}
              </p>
            </div>
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Total Statement Volume</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-ink-primary mt-1">
                {formatCents(statementTotals.totalRetail)}
              </p>
            </div>
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Open Monthly Net-30</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-accent mt-1">
                {formatCents(statementTotals.openNet30)}
              </p>
            </div>
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Settled Card / Pay-Per-Profile</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-status-ok mt-1">
                {formatCents(statementTotals.settledCard)}
              </p>
            </div>
          </div>

          <section className="bg-surface border border-border-hairline rounded-lg overflow-hidden">
            <div className="p-4 border-b border-border-hairline flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Filter billing mode"
                  value={modeFilter}
                  onChange={(e) => setModeFilter(e.target.value as 'all' | BillingMode)}
                  className="px-3 py-1.5 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
                >
                  <option value="all">All billing modes</option>
                  {ALLOWED_BILLING_MODES.map((m) => (
                    <option key={m} value={m}>
                      {formatBillingMode(m)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter Profile #, Service, Invoice…"
                  className="w-full pl-8 pr-3 py-1.5 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border-hairline bg-surface-muted/60 text-xs font-medium text-ink-secondary">
                    <th className="py-2.5 px-4 whitespace-nowrap">Reference / Profile #</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Lane &amp; Service</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Billing Mode</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Stripe Ref</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Status</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Amount</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-hairline text-xs">
                  {loadingLedger ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-ink-muted">
                        Loading billing statements…
                      </td>
                    </tr>
                  ) : filteredStatements.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-10 text-center text-ink-muted">
                        No billing line items recorded yet for{' '}
                        <span className="font-mono text-ink-primary">
                          {activeCustomerId || 'this account'}
                        </span>
                        .{' '}
                        {isPartnerAdmin
                          ? 'Launch a test from 7-Lane Orders or click Sync Azure Ledger once your Azure MCP Gateway is live.'
                          : 'Order a new screening test or open Manage Billing & Receipts to download past Stripe invoices.'}
                      </td>
                    </tr>
                  ) : (
                    filteredStatements.map((row) => (
                      <tr key={row.docId} className="h-11 hover:bg-surface-muted/40 transition-colors">
                        <td className="py-2 px-4 font-mono tabular-nums text-ink-primary whitespace-nowrap">
                          {row.profileNumber || row.docId}
                        </td>
                        <td className="py-2 px-4 whitespace-nowrap">
                          <span className="font-mono text-ink-primary">{row.serviceId}</span>
                          <span className="text-ink-muted ml-2">
                            {getServiceLane(row.laneId).eyebrow}
                          </span>
                        </td>
                        <td className="py-2 px-4 text-ink-secondary whitespace-nowrap">
                          {formatBillingMode(row.billingMode)}
                        </td>
                        <td className="py-2 px-4 font-mono text-ink-muted whitespace-nowrap">
                          {row.stripeInvoiceId || row.stripePaymentIntentId || '—'}
                        </td>
                        <td className="py-2 px-4 whitespace-nowrap">
                          <ReconciliationStatusLabel status={row.reconciliationStatus} />
                        </td>
                        <td className="py-2 px-4 font-mono tabular-nums font-medium text-ink-primary text-right whitespace-nowrap">
                          {formatCents(row.retailCents)}
                        </td>
                        <td className="py-2 px-4 font-mono tabular-nums text-ink-muted text-right whitespace-nowrap">
                          {formatDate(row.updatedAt)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 2: PARTNER PROFIT-SHARE & STRIPE CONNECT LEDGER */}
      {subTab === 'commissions' && isPartnerAdmin && (
        <div className="space-y-4">
          <div className="bg-accent-soft border border-border-hairline rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-accent">
                <TrendingUp className="w-4 h-4 shrink-0" />
                <p className="text-xs font-semibold text-ink-primary">
                  Single-Stripe-Key Aurora Reconciliation (Separate Charges &amp; Transfers)
                </p>
              </div>
              <p className="text-xs text-ink-secondary leading-relaxed">
                ClearStar Aurora uses one master Stripe account. Every order is attributed via{' '}
                <span className="font-mono text-ink-primary">distributorId</span> +{' '}
                <span className="font-mono text-ink-primary">customerId</span> +{' '}
                <span className="font-mono text-ink-primary">16-digit Profile #</span>, then
                reconciled on Azure to trigger Stripe Connect Transfers to each partner&apos;s
                connected payout account.
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                triggerCsvDownload(
                  `partner-profit-share-${activeDistributorId || 'all'}.csv`,
                  buildCommissionCsv(commissions)
                )
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export Commission CSV
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Gross Retail Volume</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-ink-primary mt-1">
                {formatCents(commissionTotals.grossRetail)}
              </p>
            </div>
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Wholesale + Stripe Fees</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-ink-secondary mt-1">
                {formatCents(commissionTotals.wholesale + commissionTotals.stripeFees)}
              </p>
            </div>
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Partner Net Profit Share</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-accent mt-1">
                {formatCents(commissionTotals.partnerNet)}
              </p>
            </div>
            <div className="bg-surface border border-border-hairline rounded-lg p-4">
              <p className="text-xs text-ink-muted">Transferred via Stripe Connect</p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-status-ok mt-1">
                {formatCents(commissionTotals.transferred)}
              </p>
            </div>
          </div>

          <section className="bg-surface border border-border-hairline rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border-hairline bg-surface-muted/60 text-xs font-medium text-ink-secondary">
                    <th className="py-2.5 px-4 whitespace-nowrap">Profile # / Ref</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Distributor · Customer</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Service</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Retail</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Wholesale</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Stripe Fee</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Partner Net</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Transfer ID</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Payout</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-hairline text-xs">
                  {commissions.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-4 py-10 text-center text-ink-muted">
                        No profit-share entries yet. Partner splits are strictly hidden from
                        customer accounts via Firestore rules.
                      </td>
                    </tr>
                  ) : (
                    commissions.map((row) => (
                      <tr key={row.docId} className="h-11 hover:bg-surface-muted/40 transition-colors">
                        <td className="py-2 px-4 font-mono tabular-nums text-ink-primary whitespace-nowrap">
                          {row.profileNumber || row.docId}
                        </td>
                        <td className="py-2 px-4 font-mono text-ink-secondary whitespace-nowrap">
                          {row.distributorId || 'Direct'} · {row.customerId}
                        </td>
                        <td className="py-2 px-4 font-mono text-ink-primary whitespace-nowrap">
                          {row.serviceId}
                        </td>
                        <td className="py-2 px-4 font-mono tabular-nums text-right text-ink-primary whitespace-nowrap">
                          {formatCents(row.retailCents)}
                        </td>
                        <td className="py-2 px-4 font-mono tabular-nums text-right text-ink-secondary whitespace-nowrap">
                          {formatCents(row.wholesaleCents)}
                        </td>
                        <td className="py-2 px-4 font-mono tabular-nums text-right text-ink-muted whitespace-nowrap">
                          {formatCents(row.stripeFeeCents)}
                        </td>
                        <td className="py-2 px-4 font-mono tabular-nums text-right font-semibold text-accent whitespace-nowrap">
                          {formatCents(row.partnerNetCents)}
                        </td>
                        <td className="py-2 px-4 font-mono text-ink-muted whitespace-nowrap">
                          {row.stripeTransferId || '—'}
                        </td>
                        <td className="py-2 px-4 whitespace-nowrap">
                          <PayoutStatusLabel status={row.payoutStatus} />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: CONFIGURABLE RATE CARD & ONEDRIVE JSON IMPORT */}
      {subTab === 'rate_card' && isPartnerAdmin && (
        <div className="space-y-4">
          {hasPlaceholderRates && (
            <div className="bg-surface border border-border-strong rounded-lg p-4 flex items-start gap-3">
              <FileSpreadsheet className="w-4 h-4 text-status-warn mt-0.5 shrink-0" />
              <div className="text-xs text-ink-secondary leading-relaxed">
                <p className="font-semibold text-ink-primary">
                  Template Placeholder Rate Card Active
                </p>
                <p className="mt-1">
                  Replace these sample values with your OneDrive billing schedule. Retail prices
                  save to <span className="font-mono">/service_catalog</span> (customer-readable),
                  while wholesale costs and profit-share splits save strictly to{' '}
                  <span className="font-mono">/partner_rate_cards</span> (admin &amp; partner only).
                </p>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-ink-secondary">
              Previewed Partner Net assumes standard card Stripe fee estimate for pay-per-profile
              or $0 for Monthly Net-30 ACH until settled webhook fees override.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setJsonInput(JSON.stringify(draftRates, null, 2));
                  setShowJsonImport((prev) => !prev);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5" />
                {showJsonImport ? 'Hide JSON Importer' : 'Import / Export JSON'}
              </button>
              {isAdmin && (
                <button
                  type="button"
                  disabled={rateBusy}
                  onClick={() => void handleSaveRates()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  <Save className="w-3.5 h-3.5" />
                  {rateBusy ? 'Saving…' : 'Save Rate Card to Firestore'}
                </button>
              )}
            </div>
          </div>

          {showJsonImport && (
            <div className="bg-surface border border-border-hairline rounded-lg p-5 space-y-3">
              <h3 className="text-sm font-semibold text-ink-primary">
                Bulk Rate-Card JSON Import (from OneDrive Billing Sheet)
              </h3>
              <p className="text-xs text-ink-secondary">
                Paste an array matching <span className="font-mono">docs/BILLING_IMPORT_GUIDE.md</span>{' '}
                (integer USD cents) to update all packages and profit-share formulas at once.
              </p>
              <textarea
                rows={10}
                value={jsonInput}
                onChange={(e) => setJsonInput(e.target.value)}
                className="w-full p-3 text-xs font-mono text-ink-primary bg-surface-muted border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
              />
              <div className="flex items-center gap-2">
                {isAdmin ? (
                  <button
                    type="button"
                    disabled={rateBusy}
                    onClick={() => void handleImportJsonRates()}
                    className="px-4 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
                  >
                    Validate &amp; Write to Firestore
                  </button>
                ) : (
                  <span className="text-xs text-ink-muted">
                    Only Platform Admins can write master rate-card changes.
                  </span>
                )}
              </div>
            </div>
          )}

          <section className="bg-surface border border-border-hairline rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border-hairline bg-surface-muted/60 text-xs font-medium text-ink-secondary">
                    <th className="py-2.5 px-4 whitespace-nowrap">Service ID</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Lane</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Retail (USD)</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Wholesale (USD)</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Split Model</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Share % / Flat $</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">Est. Partner Net</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-hairline text-xs">
                  {draftRates.map((item) => {
                    const preview = calculateOrderSplit({
                      retailCents: item.retailCents,
                      wholesaleCents: item.wholesaleCents,
                      commissionModel: item.commissionModel,
                      partnerSharePct: item.partnerSharePct,
                      flatCommissionCents: item.flatCommissionCents,
                      billingMode: item.defaultBillingMode,
                    });
                    return (
                      <tr key={item.serviceId} className="h-12 hover:bg-surface-muted/30">
                        <td className="py-2 px-4 whitespace-nowrap">
                          <div className="font-mono font-semibold text-ink-primary">
                            {item.serviceId}
                          </div>
                          <div className="text-[11px] text-ink-muted max-w-[200px] truncate">
                            {item.displayName}
                          </div>
                        </td>
                        <td className="py-2 px-4 font-mono text-[11px] text-ink-secondary whitespace-nowrap">
                          {getServiceLane(item.laneId).eyebrow}
                        </td>
                        <td className="py-2 px-4 whitespace-nowrap">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            disabled={!isAdmin}
                            value={(item.retailCents / 100).toFixed(2)}
                            onChange={(e) =>
                              updateDraftRate(item.serviceId, {
                                retailCents: Math.round(Number(e.target.value || 0) * 100),
                              })
                            }
                            className="w-24 px-2 py-1 text-xs font-mono tabular-nums bg-surface border border-border-strong rounded disabled:opacity-70"
                          />
                        </td>
                        <td className="py-2 px-4 whitespace-nowrap">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            disabled={!isAdmin}
                            value={(item.wholesaleCents / 100).toFixed(2)}
                            onChange={(e) =>
                              updateDraftRate(item.serviceId, {
                                wholesaleCents: Math.round(Number(e.target.value || 0) * 100),
                              })
                            }
                            className="w-24 px-2 py-1 text-xs font-mono tabular-nums bg-surface border border-border-strong rounded disabled:opacity-70"
                          />
                        </td>
                        <td className="py-2 px-4 whitespace-nowrap">
                          <select
                            disabled={!isAdmin}
                            value={item.commissionModel}
                            onChange={(e) =>
                              updateDraftRate(item.serviceId, {
                                commissionModel: e.target.value as CommissionModel,
                              })
                            }
                            className="px-2 py-1 text-xs bg-surface border border-border-strong rounded disabled:opacity-70"
                          >
                            {ALLOWED_COMMISSION_MODELS.map((m) => (
                              <option key={m} value={m}>
                                {formatCommissionModel(m)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="py-2 px-4 whitespace-nowrap">
                          {item.commissionModel === 'flat_cents' ? (
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              disabled={!isAdmin}
                              value={(item.flatCommissionCents / 100).toFixed(2)}
                              onChange={(e) =>
                                updateDraftRate(item.serviceId, {
                                  flatCommissionCents: Math.round(
                                    Number(e.target.value || 0) * 100
                                  ),
                                })
                              }
                              className="w-24 px-2 py-1 text-xs font-mono tabular-nums bg-surface border border-border-strong rounded disabled:opacity-70"
                            />
                          ) : (
                            <input
                              type="number"
                              step="1"
                              min="0"
                              max="100"
                              disabled={!isAdmin}
                              value={item.partnerSharePct}
                              onChange={(e) =>
                                updateDraftRate(item.serviceId, {
                                  partnerSharePct: Math.min(
                                    100,
                                    Math.max(0, Number(e.target.value || 0))
                                  ),
                                })
                              }
                              className="w-20 px-2 py-1 text-xs font-mono tabular-nums bg-surface border border-border-strong rounded disabled:opacity-70"
                            />
                          )}
                        </td>
                        <td className="py-2 px-4 font-mono tabular-nums font-semibold text-accent text-right whitespace-nowrap">
                          {formatCents(preview.partnerNetCents)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
