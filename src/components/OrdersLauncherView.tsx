import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Check,
  Copy,
  DownloadCloud,
  ExternalLink,
  Layers,
  ListChecks,
  Send,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { useCustomer } from '../context/CustomerContext';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  fetchAuroraServiceDetail,
  fetchAuroraServices,
  requestScreenMeNowLaunchUrl,
  submitScreenMeNowInvite,
} from '../lib/api';
import {
  SERVICE_ID_REGEX,
  formatBillingMode,
  type FailClosedPayload,
  type SanitizedAuroraServiceDetail,
  type SanitizedAuroraServicePackage,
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
  const { user, profile, isPartnerAdmin, diagnostics, instanceConfig } = useAuth();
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
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [candidateEmail, setCandidateEmail] = useState('');
  const [candidateLabel, setCandidateLabel] = useState('');

  // Live ClearStar Aurora GetServices & GetServiceDetail state
  const [auroraServices, setAuroraServices] = useState<SanitizedAuroraServicePackage[]>([]);
  const [loadingAuroraServices, setLoadingAuroraServices] = useState(false);
  const [auroraServicesError, setAuroraServicesError] = useState<FailClosedPayload | null>(null);
  const [serviceDetail, setServiceDetail] = useState<SanitizedAuroraServiceDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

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

  const selectedAuroraService = useMemo(
    () => auroraServices.find((item) => item.serviceId === serviceId.trim()) ?? null,
    [auroraServices, serviceId]
  );

  const selectedPartnerRule = useMemo(
    () => partnerRateCard.find((item) => item.serviceId === serviceId.trim()) ?? null,
    [partnerRateCard, serviceId]
  );

  const hasPlaceholderRates = useMemo(
    () => serviceCatalog.some((item) => item.isPlaceholder),
    [serviceCatalog]
  );

  useEffect(() => {
    const nextSvc = activeCustomer?.defaultServiceId || profile?.defaultServiceId || 'PANEL5';
    setServiceId(nextSvc);
    const match = serviceCatalog.find((item) => item.serviceId === nextSvc);
    if (match) setSelectedLane(match.laneId);
    setAuroraServices([]);
    setAuroraServicesError(null);
    setServiceDetail(null);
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
    setServiceDetail(null);
    setLaunchUrl('');
    setLaunchError(null);
  };

  const handleLoadAuroraServices = async () => {
    if (!activeCustomerId) return;
    setAuroraServicesError(null);
    setServiceDetail(null);
    setLoadingAuroraServices(true);
    try {
      const resp = await fetchAuroraServices({ customerId: activeCustomerId });
      if (!resp.ok) {
        setAuroraServicesError(resp.error);
        return;
      }
      setAuroraServices(resp.data.services);
      if (resp.data.services.length > 0 && !resp.data.services.some((s) => s.serviceId === serviceId)) {
        setServiceId(resp.data.services[0].serviceId);
      }
    } finally {
      setLoadingAuroraServices(false);
    }
  };

  const handleInspectServiceFields = async (targetServiceId: string) => {
    if (!activeCustomerId || !targetServiceId) return;
    setAuroraServicesError(null);
    setLoadingDetail(true);
    try {
      const resp = await fetchAuroraServiceDetail({
        customerId: activeCustomerId,
        serviceId: targetServiceId,
      });
      if (!resp.ok) {
        setAuroraServicesError(resp.error);
        return;
      }
      setServiceDetail(resp.data);
    } finally {
      setLoadingDetail(false);
    }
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
        error: 'Enter a valid Service Package ID before sending an invite.',
      });
      return;
    }

    if (!firstName.trim() || !lastName.trim()) {
      setInviteError({
        status: 400,
        code: 'VALIDATION_FAILED',
        system: 'screenmenow',
        error: 'Enter the applicant first and last name required by ClearStar ScreenMeNow.',
      });
      return;
    }

    if (!candidateEmail.trim() || !candidateEmail.includes('@')) {
      setInviteError({
        status: 400,
        code: 'VALIDATION_FAILED',
        system: 'screenmenow',
        error: 'Enter a valid applicant email address.',
      });
      return;
    }

    setInviteBusy(true);
    try {
      const result = await submitScreenMeNowInvite({
        customerId: activeCustomerId,
        serviceId: serviceId.trim(),
        laneId: selectedLane,
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        candidateEmail: candidateEmail.trim(),
        candidateLabel: candidateLabel.trim() || undefined,
      });

      if (!result.ok) {
        setInviteError(result.error);
        return;
      }

      setInviteResult(result.data);
      // Immediately clear applicant PII from client memory after forwarding to ClearStar
      setFirstName('');
      setLastName('');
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
            isPartnerAdmin
              ? 'Recorded non-PII order pointer & billing row (applicant name and email were NOT saved to Firestore).'
              : 'Order logged to your statement history. Personal applicant details were sent directly to ClearStar and not stored here.'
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
            {isPartnerAdmin
              ? '7-Lane Screening Orders & ScreenMeNow Launcher'
              : 'Order a Drug Test or Background Check'}
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary mt-1.5">
            <span className="font-mono tabular-nums text-ink-primary">
              {activeCustomer
                ? `${activeCustomer.name} (${activeCustomer.customerId})`
                : activeCustomerId || 'No account selected'}
            </span>
            {isPartnerAdmin && (activeCustomer?.distributorId || activeDistributorId) && (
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
            <SystemModeLabel status={smnStatus} plainLanguage={!isPartnerAdmin} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {activeCustomerId && (
            <button
              type="button"
              disabled={loadingAuroraServices}
              onClick={() => void handleLoadAuroraServices()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-accent bg-accent-soft border border-accent/20 hover:bg-accent/10 rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <DownloadCloud className="w-3.5 h-3.5" />
              {loadingAuroraServices
                ? 'Loading Packages…'
                : isPartnerAdmin
                  ? 'Load Live Aurora Services'
                  : 'Refresh Account Packages'}
            </button>
          )}
          <button
            type="button"
            onClick={onNavigateToBilling}
            className="px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
          >
            {isPartnerAdmin ? 'Billing & Invoices' : 'Billing & Receipts'}
          </button>
          <button
            type="button"
            onClick={onNavigateToStatus}
            className="px-3.5 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
          >
            {isPartnerAdmin ? 'Profiles & Barcodes' : 'Results & Barcodes'}
          </button>
        </div>
      </div>

      {!hasPermission && (
        <div className="bg-status-warn-soft/70 border border-status-warn/25 rounded-lg p-4 flex items-start gap-3">
          <ShieldAlert className="w-4 h-4 text-status-warn mt-0.5 shrink-0" />
          <div className="text-sm text-ink-secondary leading-relaxed">
            <p className="font-semibold text-ink-primary">
              {!activeCustomerId ? 'Account assignment pending' : 'Ordering not enabled yet'}
            </p>
            <p className="mt-1">
              {!activeCustomerId
                ? `Your account is being linked to your screening profile. Contact ${instanceConfig.supportPhone} for assistance.`
                : `Online test ordering is not enabled on your user account yet. Contact your coordinator at ${instanceConfig.supportPhone}.`}
            </p>
          </div>
        </div>
      )}

      {smnStatus?.configured && smnStatus.dryRun && (
        <div className="bg-status-warn-soft border border-status-warn/25 rounded-lg px-4 py-3 text-xs text-ink-primary leading-relaxed">
          <span className="font-semibold">
            {isPartnerAdmin ? 'Dry Run Mode Active (SMN_DRY_RUN=true):' : 'Preview Mode Active:'}
          </span>{' '}
          Invites generate a safe preview reference without sending a live applicant email or
          creating a billable order.
        </div>
      )}

      {auroraServicesError && (
        <LockStatePanel
          error={auroraServicesError}
          isPartnerAdmin={isPartnerAdmin}
          supportPhone={instanceConfig.supportPhone}
          onDismiss={() => setAuroraServicesError(null)}
        />
      )}

      {/* Live ClearStar Aurora GetServices Picker */}
      {auroraServices.length > 0 && (
        <section className="bg-surface border border-border-hairline rounded-xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-ink-primary">
                {isPartnerAdmin
                  ? `Live ClearStar Packages from GetServices (${auroraServices.length})`
                  : `Your Account Packages (${auroraServices.length})`}
              </h2>
              <p className="text-xs text-ink-secondary mt-0.5">
                Click any active package to auto-fill checkout and invitation forms below.
              </p>
            </div>
            {isPartnerAdmin &&
              selectedAuroraService &&
              !selectedAuroraService.isPackage &&
              selectedAuroraService.serviceType &&
              selectedAuroraService.serviceType !== 'S' && (
              <button
                type="button"
                disabled={loadingDetail}
                onClick={() => void handleInspectServiceFields(selectedAuroraService.serviceId)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors disabled:opacity-50"
              >
                <ListChecks className="w-3.5 h-3.5 text-accent" />
                {loadingDetail
                  ? 'Loading GetServiceDetail…'
                  : `Inspect ${selectedAuroraService.serviceType} Fields (${selectedAuroraService.serviceId})`}
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {auroraServices.map((svc) => {
              const isSelected = svc.serviceId === serviceId.trim();
              return (
                <button
                  key={svc.serviceId}
                  type="button"
                  onClick={() => {
                    setServiceId(svc.serviceId);
                    setServiceDetail(null);
                  }}
                  className={`px-3 py-2 rounded-lg border text-left transition-colors text-xs ${
                    isSelected
                      ? 'bg-accent-soft border-accent text-ink-primary'
                      : 'bg-surface border-border-hairline hover:border-border-strong text-ink-secondary'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-semibold text-ink-primary">
                      {svc.serviceId}
                    </span>
                    {isPartnerAdmin && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-surface-muted text-ink-secondary">
                        {svc.isPackage ? 'Package' : 'Service'}
                        {svc.serviceType ? ` · ${svc.serviceType}` : ''}
                      </span>
                    )}
                  </div>
                  {svc.displayName !== svc.serviceId && (
                    <p className="text-[11px] text-ink-secondary mt-0.5 max-w-[220px] truncate">
                      {svc.displayName}
                    </p>
                  )}
                </button>
              );
            })}
          </div>

          {isPartnerAdmin && serviceDetail && (
            <div className="pt-3 border-t border-border-hairline space-y-2">
              <p className="text-xs font-semibold text-ink-primary">
                ClearStar GetServiceDetail Schema for{' '}
                <span className="font-mono">{serviceDetail.serviceId}</span> (
                {serviceDetail.fields.length} field{serviceDetail.fields.length === 1 ? '' : 's'} ·
                recommended <span className="font-mono">sOrderFieldsXML</span>)
              </p>
              {serviceDetail.fields.length === 0 ? (
                <p className="text-xs text-ink-muted">
                  No additional order fields required for this service.
                </p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {serviceDetail.fields.map((f) => (
                    <div
                      key={`${f.fieldId}-${f.columnName}`}
                      className="px-3 py-2 rounded-md border border-border-hairline bg-surface-muted/50 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-ink-primary truncate">{f.label}</span>
                        {f.required && (
                          <span className="text-[10px] font-semibold text-status-danger">
                            Required
                          </span>
                        )}
                      </div>
                      <p className="font-mono text-[11px] text-ink-muted mt-0.5">
                        iFieldID={f.fieldId || '—'} · sColumnName={f.columnName || '(XML-only)'}
                      </p>
                      {f.dropdownOptions.length > 0 && (
                        <p className="text-[11px] text-accent mt-1 truncate">
                          Dropdown: {f.dropdownOptions.join(' | ')}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* 7 Screening Lanes Catalog */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-accent" />
            <h2 className="text-sm font-semibold text-ink-primary">
              {isPartnerAdmin ? '7 Isolated Screening Lanes' : 'Choose a Screening Category'}
            </h2>
          </div>
          {isPartnerAdmin && hasPlaceholderRates && (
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
                className={`text-left p-4 rounded-xl border transition-all flex flex-col justify-between gap-3 ${
                  active
                    ? 'bg-accent-soft border-accent ring-1 ring-accent/20 shadow-xs'
                    : 'bg-surface border-border-hairline hover:border-border-strong hover:shadow-xs'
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

      {/* Launch Checkout & Send Applicant Invite */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <section className="bg-surface border border-border-hairline rounded-xl p-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-ink-primary">
              {isPartnerAdmin ? '01. Launch ScreenMeNow Checkout' : 'Option 1 · Direct Order Link'}
            </h2>
            <span className="text-[11px] font-mono text-accent bg-accent-soft px-2 py-0.5 rounded">
              {activeLaneDef.eyebrow}
            </span>
          </div>
          <p className="text-sm text-ink-secondary mt-1.5 leading-relaxed">
            Generate a direct ClearStar checkout link for{' '}
            <span className="font-mono text-xs text-ink-primary">
              {activeCustomerId || 'your account'}
            </span>
            . Completing checkout issues a 16-digit order number and instant clinic barcode pass.
          </p>

          <form onSubmit={handleGenerateLaunchUrl} className="mt-5 space-y-4">
            {lanePackages.length > 1 && (
              <div>
                <label
                  htmlFor="lane-package-picker"
                  className="block text-xs font-medium text-ink-secondary mb-1.5"
                >
                  Available packages in {activeLaneDef.title}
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
                {isPartnerAdmin ? 'ClearStar Service ID (sServiceNo)' : 'Screening Package Code'}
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
                  {selectedCatalogItem.displayName} ·{' '}
                  <span className="font-mono text-ink-primary">
                    {formatCents(selectedCatalogItem.retailCents)}
                  </span>
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={launchBusy}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <ExternalLink className="w-4 h-4 shrink-0" />
              {launchBusy ? 'Preparing link…' : 'Generate Order Link'}
            </button>
          </form>

          {launchError && (
            <div className="mt-5">
              <LockStatePanel
                error={launchError}
                isPartnerAdmin={isPartnerAdmin}
                supportPhone={instanceConfig.supportPhone}
                onDismiss={() => setLaunchError(null)}
              />
            </div>
          )}

          {launchUrl && (
            <div className="mt-5 pt-4 border-t border-border-hairline space-y-3">
              <div className="text-xs text-ink-secondary">
                <span>Ready to launch</span>
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
                <span>{launchDryRun ? 'Preview environment' : 'Live checkout'}</span>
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
                  Open Order Portal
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

        <section className="bg-surface border border-border-hairline rounded-xl p-6">
          <h2 className="text-base font-semibold text-ink-primary">
            {isPartnerAdmin
              ? '02. Send ScreenMeNow Invite (SendRequestEmailWithNotification2)'
              : 'Option 2 · Email Applicant Invitation'}
          </h2>
          <p className="text-sm text-ink-secondary mt-1.5 leading-relaxed">
            Sends an invitation directly through ClearStar for package{' '}
            <span className="font-mono text-xs text-ink-primary">{serviceId || 'PANEL5'}</span> and
            returns the 16-digit tracking number.
          </p>

          <form onSubmit={handleSendInvite} className="mt-5 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label
                  htmlFor="invite-first-name"
                  className="block text-xs font-medium text-ink-secondary mb-1.5"
                >
                  Applicant first name
                </label>
                <input
                  id="invite-first-name"
                  type="text"
                  required
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  placeholder="Jordan"
                  maxLength={60}
                  className="w-full px-3 py-2 text-sm text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
                />
              </div>
              <div>
                <label
                  htmlFor="invite-last-name"
                  className="block text-xs font-medium text-ink-secondary mb-1.5"
                >
                  Applicant last name
                </label>
                <input
                  id="invite-last-name"
                  type="text"
                  required
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  placeholder="Taylor"
                  maxLength={60}
                  className="w-full px-3 py-2 text-sm text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="invite-email"
                className="block text-xs font-medium text-ink-secondary mb-1.5"
              >
                Applicant / donor email
              </label>
              <input
                id="invite-email"
                type="email"
                required
                value={candidateEmail}
                onChange={(e) => setCandidateEmail(e.target.value)}
                placeholder="applicant@example.com"
                maxLength={254}
                className="w-full px-3 py-2 text-sm text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
              />
            </div>

            <div>
              <label
                htmlFor="invite-label"
                className="block text-xs font-medium text-ink-secondary mb-1.5"
              >
                Department or requisition code (optional, no personal info)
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

            <div className="flex items-start gap-2 text-[11px] text-ink-muted leading-relaxed">
              <ShieldCheck className="w-3.5 h-3.5 text-accent mt-0.5 shrink-0" />
              <span>
                Name and email are forwarded straight to ClearStar for this invitation only and are
                never saved in your portal database.
              </span>
            </div>

            <button
              type="submit"
              disabled={inviteBusy}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Send className="w-4 h-4 shrink-0" />
              {inviteBusy
                ? 'Sending invitation…'
                : smnStatus?.dryRun === false
                  ? 'Send ClearStar Invitation'
                  : 'Validate & Preview Invite'}
            </button>
          </form>

          {inviteError && (
            <div className="mt-5">
              <LockStatePanel
                error={inviteError}
                isPartnerAdmin={isPartnerAdmin}
                supportPhone={instanceConfig.supportPhone}
                onDismiss={() => setInviteError(null)}
              />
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
                    <span className="text-ink-primary font-semibold">
                      Profile #{inviteResult.profileNumber}
                    </span>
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
