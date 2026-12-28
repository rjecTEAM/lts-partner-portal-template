import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Check, Copy, ExternalLink, Layers, Send, ShieldAlert } from 'lucide-react';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { useCustomer } from '../context/CustomerContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { requestScreenMeNowLaunchUrl, submitScreenMeNowInvite } from '../lib/api';
import {
  SERVICE_ID_REGEX,
  formatBillingMode,
  type FailClosedPayload,
  type SanitizedInviteResult,
  type ServiceLaneId,
} from '../shared/types';
import { SERVICE_LANES, getServiceLane } from '../config/serviceLanes';
import { calculateOrderSplit, formatCents } from '../shared/billing';
import { LockStatePanel, OrderStatusLabel, SystemModeLabel } from './StatusPrimitives';

export function OrdersLauncherView({
  onNavigateToStatus,
  onNavigateToBilling,
}: {
  onNavigateToStatus: () => void;
  onNavigateToBilling: () => void;
}) {
  const { user, profile, isPartnerAdmin, diagnostics } = useAuth();
  const {
    activeCustomerId,
    activeCustomer,
    activeDistributorId,
    serviceCatalog,
    partnerRateCard,
  } = useCustomer();
  const smnStatus = diagnostics?.systems.find((s) => s.id === 'screenmenow');

  const [selectedLane, setSelectedLane] = useState<ServiceLaneId>('workplace');
  const [serviceId, setServiceId] = useState(
    activeCustomer?.defaultServiceId || profile?.defaultServiceId || 'PANEL5'
  );
  const [candidateEmail, setCandidateEmail] = useState('');
  const [candidateLabel, setCandidateLabel] = useState('');

  const [launchBusy, setLaunchBusy] = useState(false);
  const [launchUrl, setLaunchUrl] = useState('');
  const [launchDryRun, setLaunchDryRun] = useState(true);
  const [launchError, setLaunchError] = useState<FailClosedPayload | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteResult, setInviteResult] = useState<SanitizedInviteResult | null>(null);
  const [inviteError, setInviteError] = useState<FailClosedPayload | null>(null);
  const [saveNotice, setSaveNotice] = useState('');

  const activeLaneDef = useMemo(() => getServiceLane(selectedLane), [selectedLane]);

  const lanePackages = useMemo(
    () => serviceCatalog.filter((item) => item.laneId === selectedLane && item.active),
    [serviceCatalog, selectedLane]
  );

  const selectedCatalogItem = useMemo(
    () => serviceCatalog.find((item) => item.serviceId === serviceId.trim()) ?? null,
    [serviceCatalog, serviceId]
  );

  const selectedPartnerRule = useMemo(
    () => partnerRateCard.find((item) => item.serviceId === serviceId.trim()) ?? null,
    [partnerRateCard, serviceId]
  );

  const hasPlaceholderRates = useMemo(
    () => serviceCatalog.some((item) => item.isPlaceholder),
    [serviceCatalog]
  );

  // Re-hydrate container cleanly whenever the selected customer changes
  useEffect(() => {
    const nextSvc = activeCustomer?.defaultServiceId || profile?.defaultServiceId || 'PANEL5';
    setServiceId(nextSvc);
    const match = serviceCatalog.find((item) => item.serviceId === nextSvc);
    if (match) setSelectedLane(match.laneId);
    setLaunchUrl('');
    setLaunchError(null);
    setInviteResult(null);
    setInviteError(null);
    setSaveNotice('');
    setCopiedUrl(false);
  }, [activeCustomerId, activeCustomer?.defaultServiceId, profile?.defaultServiceId, serviceCatalog]);

  const handleSelectLane = (laneId: ServiceLaneId) => {
    setSelectedLane(laneId);
    const laneDef = getServiceLane(laneId);
    const firstPkg = serviceCatalog.find((item) => item.laneId === laneId && item.active);
    setServiceId(firstPkg?.serviceId ?? laneDef.defaultServiceId);
    setLaunchUrl('');
    setLaunchError(null);
  };

  const effectiveBilling =
    activeCustomer?.billingMode ??
    selectedCatalogItem?.defaultBillingMode ??
    profile?.billingMode ??
    'pay_per_profile';

  const hasPermission =
    isPartnerAdmin || Boolean(profile?.allowedMcps.includes('screenmenow'));

  const handleGenerateLaunchUrl = async (e: FormEvent) => {
    e.preventDefault();
    setLaunchError(null);
    setLaunchUrl('');
    setCopiedUrl(false);

    if (!activeCustomerId) {
      setLaunchError({
        status: 403,
        code: 'TENANT_UNASSIGNED',
        system: 'screenmenow',
        error: isPartnerAdmin
          ? 'Select or create a customer in the top bar first.'
          : 'Your account is not yet assigned to a customer.',
      });
      return;
    }

    if (!SERVICE_ID_REGEX.test(serviceId.trim())) {
      setLaunchError({
        status: 400,
        code: 'VALIDATION_FAILED',
        system: 'screenmenow',
        error: 'Enter a valid Service ID (letters, numbers, hyphen, or underscore).',
      });
      return;
    }

    setLaunchBusy(true);
    try {
      const result = await requestScreenMeNowLaunchUrl({
        customerId: activeCustomerId,
        serviceId: serviceId.trim(),
        laneId: selectedLane,
      });
      if (!result.ok) {
        setLaunchError(result.error);
        return;
      }
      setLaunchUrl(result.data.launchUrl);
      setLaunchDryRun(result.data.dryRun);
    } finally {
      setLaunchBusy(false);
    }
  };

  const handleCopyLaunchUrl = async () => {
    if (!launchUrl) return;
    try {
      await navigator.clipboard.writeText(launchUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      // clipboard unavailable
    }
  };

  const handleSendInvite = async (e: FormEvent) => {
    e.preventDefault();
    setInviteError(null);
    setInviteResult(null);
    setSaveNotice('');

    if (!activeCustomerId) {
      setInviteError({
        status: 403,
        code: 'TENANT_UNASSIGNED',
        system: 'screenmenow',
        error: isPartnerAdmin
          ? 'Select or create a customer in the top bar first.'
          : 'Your account is not yet assigned to a customer.',
      });
      return;
    }

    if (!SERVICE_ID_REGEX.test(serviceId.trim())) {
      setInviteError({
        status: 400,
        code: 'VALIDATION_FAILED',
        system: 'screenmenow',
        error: 'Enter a valid Service ID before sending an invite.',
      });
      return;
    }

    if (!candidateEmail.trim() || !candidateEmail.includes('@')) {
      setInviteError({
        status: 400,
        code: 'VALIDATION_FAILED',
        system: 'screenmenow',
        error: 'Enter a valid candidate email address.',
      });
      return;
    }

    setInviteBusy(true);
    try {
      const result = await submitScreenMeNowInvite({
        customerId: activeCustomerId,
        serviceId: serviceId.trim(),
        laneId: selectedLane,
        candidateEmail: candidateEmail.trim(),
        candidateLabel: candidateLabel.trim() || undefined,
      });

      if (!result.ok) {
        setInviteError(result.error);
        return;
      }

      setInviteResult(result.data);
      setCandidateEmail('');
      setCandidateLabel('');

      if (user?.emailVerified && result.data.requestId) {
        const docId = result.data.requestId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
        const distId = result.data.distributorId || activeCustomer?.distributorId || activeDistributorId;
        const retailCents = selectedCatalogItem?.retailCents ?? 0;

        try {
          await setDoc(doc(db, 'order_pointers', docId), {
            docId,
            customerId: result.data.customerId,
            distributorId: distId,
            profileNumber: result.data.profileNumber || '',
            serviceId: result.data.serviceId,
            laneId: result.data.laneId,
            provider: 'screenmenow',
            status: result.data.status,
            stage: result.data.stage.slice(0, 80),
            registrationId: '',
            dryRun: result.data.dryRun,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          await setDoc(doc(db, 'billing_statements', docId), {
            docId,
            customerId: result.data.customerId,
            distributorId: distId,
            profileNumber: result.data.profileNumber || '',
            serviceId: result.data.serviceId,
            laneId: result.data.laneId,
            billingMode: effectiveBilling,
            retailCents,
            stripeInvoiceId: '',
            stripePaymentIntentId: '',
            reconciliationStatus: result.data.dryRun
              ? 'dry_run'
              : effectiveBilling === 'monthly_net30'
                ? 'invoiced_net30'
                : 'pending_charge',
            dryRun: result.data.dryRun,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          if (isPartnerAdmin && selectedPartnerRule) {
            const split = calculateOrderSplit({
              retailCents: selectedPartnerRule.retailCents,
              wholesaleCents: selectedPartnerRule.wholesaleCents,
              commissionModel: selectedPartnerRule.commissionModel,
              partnerSharePct: selectedPartnerRule.partnerSharePct,
              flatCommissionCents: selectedPartnerRule.flatCommissionCents,
              billingMode: effectiveBilling,
            });

            await setDoc(doc(db, 'commission_ledger', docId), {
              docId,
              distributorId: distId,
              customerId: result.data.customerId,
              profileNumber: result.data.profileNumber || '',
              serviceId: result.data.serviceId,
              laneId: result.data.laneId,
              billingMode: effectiveBilling,
              retailCents: split.retailCents,
              wholesaleCents: split.wholesaleCents,
              stripeFeeCents: split.stripeFeeCents,
              partnerNetCents: split.partnerNetCents,
              ltsNetCents: split.ltsNetCents,
              stripePaymentIntentId: '',
              stripeInvoiceId: '',
              stripeTransferId: '',
              payoutStatus: result.data.dryRun ? 'dry_run' : 'pending_settlement',
              dryRun: result.data.dryRun,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          setSaveNotice(
            'Saved non-PII order pointer and billing ledger record tagged with Customer ID and Distributor ID.'
          );
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `order_pointers/${docId}`);
        }
      }
    } finally {
      setInviteBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-border-hairline">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink-primary">
            7-Lane Screening Orders &amp; ScreenMeNow Launcher
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary mt-1.5">
            <span className="font-mono tabular-nums text-ink-primary">
              {activeCustomer
                ? `${activeCustomer.name} (${activeCustomer.customerId})`
                : activeCustomerId || 'No customer selected'}
            </span>
            {(activeCustomer?.distributorId || activeDistributorId) && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono">
                  Partner: {activeCustomer?.distributorId || activeDistributorId}
                </span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>{formatBillingMode(effectiveBilling)}</span>
            <span aria-hidden="true">·</span>
            <SystemModeLabel status={smnStatus} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onNavigateToBilling}
            className="px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
          >
            Billing &amp; Invoices
          </button>
          <button
            type="button"
            onClick={onNavigateToStatus}
            className="px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
          >
            Status &amp; Barcodes
          </button>
        </div>
      </div>

      {!hasPermission && (
        <div className="bg-surface border border-border-strong rounded-md p-4 flex items-start gap-3">
          <ShieldAlert className="w-4 h-4 text-status-warn mt-0.5 shrink-0" />
          <div className="text-sm text-ink-secondary leading-relaxed">
            <p className="font-semibold text-ink-primary">
              {!activeCustomerId
                ? 'Customer assignment pending'
                : 'ScreenMeNow permission not enabled'}
            </p>
            <p className="mt-1">
              {!activeCustomerId
                ? 'An administrator must assign your ClearStar Customer ID before orders can be launched.'
                : 'Your account does not currently have the screenmenow permission enabled.'}
            </p>
          </div>
        </div>
      )}

      {smnStatus?.configured && smnStatus.dryRun && (
        <div className="bg-accent-soft border border-border-hairline rounded-md px-4 py-3 text-xs text-ink-primary leading-relaxed">
          <span className="font-semibold">Dry Run Mode Active:</span> Invite submissions
          generate a non-PII <span className="font-mono">DRYRUN-</span> reference without
          placing live ClearStar orders or Stripe charges.
        </div>
      )}

      {/* 7 Isolated Screening Lanes Catalog */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-accent" />
            <h2 className="text-sm font-semibold text-ink-primary">
              7 Isolated Screening Lanes
            </h2>
          </div>
          {hasPlaceholderRates && (
            <span className="text-xs text-status-warn">
              Template placeholder rates shown — update in Billing &rarr; Rate Card
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {SERVICE_LANES.map((lane) => {
            const active = selectedLane === lane.id;
            const defaultPkg = serviceCatalog.find(
              (item) => item.laneId === lane.id && item.active
            );
            return (
              <button
                key={lane.id}
                type="button"
                onClick={() => handleSelectLane(lane.id)}
                className={`text-left p-4 rounded-lg border transition-colors flex flex-col justify-between gap-3 ${
                  active
                    ? 'bg-accent-soft border-accent ring-1 ring-accent/20'
                    : 'bg-surface border-border-hairline hover:border-border-strong hover:bg-surface-muted/40'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-mono font-semibold tracking-wider text-accent">
                      {lane.eyebrow}
                    </span>
                    {defaultPkg && (
                      <span className="text-xs font-mono tabular-nums font-semibold text-ink-primary">
                        {formatCents(defaultPkg.retailCents)}
                      </span>
                    )}
                  </div>
                  <p className="text-sm font-semibold text-ink-primary mt-1">{lane.title}</p>
                  <p className="text-xs text-ink-secondary mt-1.5 leading-relaxed line-clamp-2">
                    {lane.description}
                  </p>
                </div>
                <div className="pt-2.5 border-t border-border-hairline/80 flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                  <span className="font-mono text-ink-secondary">
                    {defaultPkg?.serviceId ?? lane.defaultServiceId}
                  </span>
                  <span className="truncate">{formatBillingMode(lane.recommendedBillingMode)}</span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Active Lane Package Selection & ScreenMeNow Launch / Invite Forms */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <section className="bg-surface border border-border-hairline rounded-lg p-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-ink-primary">
              01. Launch ScreenMeNow Checkout
            </h2>
            <span className="text-[11px] font-mono text-accent bg-accent-soft px-2 py-0.5 rounded">
              {activeLaneDef.eyebrow}
            </span>
          </div>
          <p className="text-sm text-ink-secondary mt-1.5 leading-relaxed">
            Opens ScreenMeNow scoped to{' '}
            <span className="font-mono text-xs text-ink-primary">
              {activeCustomerId || 'selected customer'}
            </span>
            . Card orders settle through the master Aurora Stripe key and issue a 16-digit
            Profile # + instant WebCCF clinic barcode.
          </p>

          <form onSubmit={handleGenerateLaunchUrl} className="mt-5 space-y-4">
            {lanePackages.length > 1 && (
              <div>
                <label
                  htmlFor="lane-package-picker"
                  className="block text-xs font-medium text-ink-secondary mb-1.5"
                >
                  Configured packages in {activeLaneDef.title}
                </label>
                <select
                  id="lane-package-picker"
                  value={serviceId}
                  onChange={(e) => setServiceId(e.target.value)}
                  className="w-full px-3 py-2 text-xs text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
                >
                  {lanePackages.map((pkg) => (
                    <option key={pkg.serviceId} value={pkg.serviceId}>
                      {pkg.serviceId} — {pkg.displayName} ({formatCents(pkg.retailCents)})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label
                htmlFor="smn-service-id"
                className="block text-xs font-medium text-ink-secondary mb-1.5"
              >
                ClearStar Service Package ID
              </label>
              <input
                id="smn-service-id"
                type="text"
                required
                value={serviceId}
                onChange={(e) => setServiceId(e.target.value)}
                placeholder={activeLaneDef.defaultServiceId}
                maxLength={40}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
              />
              {selectedCatalogItem && (
                <p className="text-xs text-ink-muted mt-1.5">
                  {selectedCatalogItem.displayName} · Retail{' '}
                  <span className="font-mono text-ink-primary">
                    {formatCents(selectedCatalogItem.retailCents)}
                  </span>{' '}
                  {selectedCatalogItem.isPlaceholder ? '(placeholder rate)' : ''}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={launchBusy}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <ExternalLink className="w-4 h-4 shrink-0" />
              {launchBusy ? 'Verifying lock state…' : 'Generate ScreenMeNow Link'}
            </button>
          </form>

          {launchError && (
            <div className="mt-5">
              <LockStatePanel error={launchError} onDismiss={() => setLaunchError(null)} />
            </div>
          )}

          {launchUrl && (
            <div className="mt-5 pt-4 border-t border-border-hairline space-y-3">
              <div className="text-xs text-ink-secondary">
                <span>Validated ScreenMeNow URL</span>
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
                <span>{launchDryRun ? 'Dry run environment' : 'Live checkout'}</span>
              </div>
              <p className="text-xs font-mono text-ink-primary bg-surface-muted px-3 py-2.5 rounded-md break-all select-all">
                {launchUrl}
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <a
                  href={launchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors whitespace-nowrap"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open ScreenMeNow
                </a>
                <button
                  type="button"
                  onClick={handleCopyLaunchUrl}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
                >
                  {copiedUrl ? (
                    <Check className="w-3.5 h-3.5 text-status-ok" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  {copiedUrl ? 'Copied' : 'Copy link'}
                </button>
              </div>
            </div>
          )}
        </section>

        <section className="bg-surface border border-border-hairline rounded-lg p-6">
          <h2 className="text-base font-semibold text-ink-primary">
            02. Send Candidate / Donor Invite
          </h2>
          <p className="text-sm text-ink-secondary mt-1.5 leading-relaxed">
            Submits an invite for{' '}
            <span className="font-mono text-xs text-ink-primary">
              {activeCustomerId || 'selected customer'}
            </span>{' '}
            under lane <span className="font-medium text-ink-primary">{activeLaneDef.title}</span>.
            Candidate email is forwarded only at submission and is never stored in Firestore.
          </p>

          <form onSubmit={handleSendInvite} className="mt-5 space-y-4">
            <div>
              <label
                htmlFor="invite-email"
                className="block text-xs font-medium text-ink-secondary mb-1.5"
              >
                Candidate / donor email
              </label>
              <input
                id="invite-email"
                type="email"
                required
                value={candidateEmail}
                onChange={(e) => setCandidateEmail(e.target.value)}
                placeholder="candidate@example.com"
                maxLength={254}
                className="w-full px-3 py-2 text-sm text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
              />
            </div>

            <div>
              <label
                htmlFor="invite-label"
                className="block text-xs font-medium text-ink-secondary mb-1.5"
              >
                Internal non-PII note (optional)
              </label>
              <input
                id="invite-label"
                type="text"
                value={candidateLabel}
                onChange={(e) => setCandidateLabel(e.target.value)}
                placeholder="Region 4 pre-employment"
                maxLength={80}
                className="w-full px-3 py-2 text-sm text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
              />
            </div>

            <button
              type="submit"
              disabled={inviteBusy}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Send className="w-4 h-4 shrink-0" />
              {inviteBusy
                ? 'Submitting invite…'
                : smnStatus?.dryRun === false
                  ? 'Send Live Invite'
                  : 'Validate & Send Invite'}
            </button>
          </form>

          {inviteError && (
            <div className="mt-5">
              <LockStatePanel error={inviteError} onDismiss={() => setInviteError(null)} />
            </div>
          )}

          {inviteResult && (
            <div className="mt-5 pt-4 border-t border-border-hairline space-y-2.5 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="font-mono text-xs font-semibold text-ink-primary tabular-nums">
                  {inviteResult.requestId}
                </span>
                <OrderStatusLabel status={inviteResult.status} />
              </div>
              <p className="text-xs text-ink-secondary leading-relaxed">{inviteResult.stage}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-ink-muted font-mono tabular-nums">
                <span>{inviteResult.customerId}</span>
                <span aria-hidden="true">·</span>
                <span>{inviteResult.serviceId}</span>
                {inviteResult.profileNumber && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>Profile #{inviteResult.profileNumber}</span>
                  </>
                )}
              </div>
              {saveNotice && <p className="text-xs text-status-ok">{saveNotice}</p>}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
