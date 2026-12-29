import { useEffect, useState } from 'react';
import {
  Barcode,
  Check,
  Copy,
  ExternalLink,
  Printer,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  FailClosedPayload,
  SanitizedBarcodeResult,
  SanitizedOrderStatus,
} from '../shared/types';
import {
  LockStatePanel,
  OrderStatusLabel,
  PassFailScoreBadge,
} from './StatusPrimitives';

function formatShortDate(val: unknown): string {
  if (!val || typeof val !== 'string') return '—';
  const d = new Date(val);
  return Number.isNaN(d.getTime())
    ? val
    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * Slide-over Order Detail & Clinic Barcode Pass Drawer.
 * Unifies ClearStar Aurora GetProfileDetail (status + PassFailStatus + milestones)
 * with WebCCF / Medical Review Office clinic barcode (or side portal link when separate login is used).
 */
export function ProfileDetailDrawer({
  open,
  profileNumber,
  customerId,
  auroraDetail,
  barcodeDetail,
  busyAction,
  error,
  isPartnerAdmin,
  supportPhone,
  webccfConfigured = false,
  webccfPortalUrl = 'https://www.medicalreviewoffice.com/',
  onClose,
  onRefreshAurora,
  onFetchBarcode,
  onDismissError,
}: {
  open: boolean;
  profileNumber: string;
  customerId: string;
  auroraDetail: SanitizedOrderStatus | null;
  barcodeDetail: SanitizedBarcodeResult | null;
  busyAction: 'aurora' | 'webccf' | 'hydrate_list' | null;
  error: FailClosedPayload | null;
  isPartnerAdmin: boolean;
  supportPhone?: string;
  webccfConfigured?: boolean;
  webccfPortalUrl?: string;
  onClose: () => void;
  onRefreshAurora: (profileNo: string) => void;
  onFetchBarcode: (profileNo: string) => void;
  onDismissError: () => void;
}) {
  const [copiedBarcode, setCopiedBarcode] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || !profileNumber) return null;

  const activeRegistrationId = barcodeDetail?.registrationId || '';

  const handleCopyBarcode = async () => {
    if (!activeRegistrationId) return;
    try {
      await navigator.clipboard.writeText(activeRegistrationId);
      setCopiedBarcode(true);
      setTimeout(() => setCopiedBarcode(false), 2000);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={`Order details for Profile ${profileNumber}`}
    >
      <div
        className="fixed inset-0 bg-ink-primary/30 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />

      <div className="drawer-enter relative z-10 w-full max-w-lg bg-surface border-l border-border-hairline shadow-xl flex flex-col h-full overflow-hidden">
        {/* Drawer Header */}
        <div className="px-6 py-4 border-b border-border-hairline flex items-start justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <p className="text-[11px] font-mono uppercase tracking-wider text-ink-muted">
              {isPartnerAdmin ? 'ClearStar Profile Drill-Down' : 'Screening Order Summary'}
            </p>
            <h2 className="text-base font-semibold font-mono tabular-nums text-ink-primary mt-0.5 truncate">
              #{profileNumber}
            </h2>
            <p className="text-xs text-ink-secondary mt-0.5">
              Account <span className="font-mono text-ink-primary">{customerId}</span>
              {auroraDetail?.serviceId ? (
                <>
                  {' '}
                  · Service <span className="font-mono text-ink-primary">{auroraDetail.serviceId}</span>
                </>
              ) : null}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close order details"
            className="p-1.5 text-ink-secondary hover:text-ink-primary hover:bg-surface-muted rounded-md transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {error && (
            <LockStatePanel
              error={error}
              isPartnerAdmin={isPartnerAdmin}
              supportPhone={supportPhone}
              onDismiss={onDismissError}
            />
          )}

          {/* Status & Official Eligibility Score */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                Order Progress &amp; Eligibility
              </h3>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => onRefreshAurora(profileNumber)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:text-accent-hover disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${busyAction === 'aurora' ? 'animate-spin' : ''}`}
                />
                {busyAction === 'aurora' ? 'Updating…' : 'Refresh status'}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 bg-surface-muted/60 border border-border-hairline rounded-lg p-4">
              <div>
                <p className="text-[11px] text-ink-muted">Current Status</p>
                <div className="mt-1">
                  {auroraDetail ? (
                    <OrderStatusLabel status={auroraDetail.status} />
                  ) : (
                    <span className="text-xs text-ink-muted">
                      {busyAction === 'aurora' ? 'Checking ClearStar…' : 'Click Refresh status'}
                    </span>
                  )}
                </div>
              </div>
              <div>
                <p className="text-[11px] text-ink-muted">Eligibility Score</p>
                <div className="mt-1">
                  <PassFailScoreBadge score={auroraDetail?.passFailScore} />
                </div>
              </div>
              <div className="col-span-2 pt-2.5 border-t border-border-hairline">
                <p className="text-[11px] text-ink-muted">Latest Update</p>
                <p className="text-xs text-ink-primary mt-0.5 leading-relaxed">
                  {auroraDetail?.stage || 'Waiting for ClearStar status update.'}
                </p>
              </div>
            </div>

            {auroraDetail?.milestones && auroraDetail.milestones.length > 0 && (
              <div className="space-y-2 pt-1">
                <p className="text-xs font-medium text-ink-secondary">Milestones</p>
                <ol className="space-y-2">
                  {auroraDetail.milestones.map((m, idx) => (
                    <li
                      key={`${m.label}-${idx}`}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-md border border-border-hairline bg-surface text-xs"
                    >
                      <span className="font-medium text-ink-primary truncate">{m.label}</span>
                      <div className="flex items-center gap-3 shrink-0">
                        <OrderStatusLabel status={m.status} />
                        {m.updatedAt && (
                          <span className="font-mono text-[11px] text-ink-muted">
                            {formatShortDate(m.updatedAt)}
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </section>

          {/* WebCCF / Medical Review Office Clinic Barcode Pass (Optional API or Separate Portal Link) */}
          <section className="space-y-3 pt-2 border-t border-border-hairline">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                WebCCF / Clinic Barcode Pass
              </h3>
              {webccfConfigured ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => onFetchBarcode(profileNumber)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:text-accent-hover disabled:opacity-50"
                >
                  <Barcode className="w-3.5 h-3.5" />
                  {busyAction === 'webccf'
                    ? 'Fetching pass…'
                    : activeRegistrationId
                      ? 'Refresh barcode'
                      : 'Get clinic barcode'}
                </button>
              ) : (
                <a
                  href={webccfPortalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:text-accent-hover"
                >
                  Open MRO Portal
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>

            {activeRegistrationId ? (
              <div className="rounded-lg border border-border-strong bg-surface p-5 space-y-4">
                <div className="flex items-center justify-between gap-2 text-xs text-ink-secondary">
                  <span>eCCF / WebCCF Registration Pass</span>
                  <OrderStatusLabel status={barcodeDetail!.status} />
                </div>

                <div className="bg-surface-muted/70 border border-dashed border-border-strong rounded-md py-4 px-4 text-center">
                  <p className="text-[11px] uppercase tracking-wider text-ink-muted">
                    Registration Barcode ID
                  </p>
                  <p className="text-xl font-semibold font-mono tracking-widest tabular-nums text-ink-primary mt-1 select-all">
                    {activeRegistrationId}
                  </p>
                  {barcodeDetail?.expiresAt && (
                    <p className="text-xs text-ink-secondary mt-2">
                      Valid through{' '}
                      <span className="font-mono text-ink-primary">
                        {formatShortDate(barcodeDetail.expiresAt)}
                      </span>
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => void handleCopyBarcode()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors"
                  >
                    {copiedBarcode ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedBarcode ? 'Barcode copied' : 'Copy barcode ID'}
                  </button>
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    Print pass
                  </button>
                </div>
              </div>
            ) : webccfConfigured ? (
              <div className="rounded-lg border border-border-hairline bg-surface-muted/40 p-5 text-center space-y-3">
                <p className="text-xs text-ink-secondary leading-relaxed">
                  Retrieve the clinic registration barcode directly from Medical Review Office /
                  WebCCF for this 16-digit order number.
                </p>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => onFetchBarcode(profileNumber)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
                >
                  <Barcode className="w-3.5 h-3.5" />
                  {busyAction === 'webccf' ? 'Loading barcode…' : 'Retrieve Clinic Barcode'}
                </button>
              </div>
            ) : (
              <div className="rounded-lg border border-border-hairline bg-surface-muted/40 p-5 text-center space-y-3">
                <p className="text-xs text-ink-secondary leading-relaxed">
                  WebCCF uses a separate username. Open the Medical Review Office portal directly
                  to manage clinic passes or MRO actions for Profile{' '}
                  <span className="font-mono text-ink-primary">#{profileNumber}</span>.
                </p>
                <a
                  href={webccfPortalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-ink-primary bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open WebCCF / MRO Portal
                </a>
              </div>
            )}
          </section>

          {/* Privacy Assurance */}
          <div className="rounded-lg bg-accent-soft/70 border border-border-hairline p-3.5 flex items-start gap-2.5 text-xs text-ink-secondary leading-relaxed">
            <ShieldCheck className="w-4 h-4 text-accent mt-0.5 shrink-0" />
            <p>
              {isPartnerAdmin
                ? 'One-Way Check Valve active: SSN, DOB, applicant contact details, and raw medical/MRO reports stay strictly inside ClearStar and are never cached in Firestore.'
                : 'Privacy protected: personal applicant details and confidential lab reports stay securely inside ClearStar and are not stored in this portal.'}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
