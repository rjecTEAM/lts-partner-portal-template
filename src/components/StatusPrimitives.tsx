import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  Lock,
  Minus,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  formatOrderStatus,
  formatPassFailScore,
  formatPayoutStatus,
  formatReconciliationStatus,
  type FailClosedPayload,
  type OrderStatus,
  type PassFailScore,
  type PayoutStatus,
  type ReconciliationStatus,
  type SystemLockStatus,
} from '../shared/types';

export function LockStatePanel({
  error,
  onDismiss,
  isPartnerAdmin = true,
  supportPhone,
}: {
  error: FailClosedPayload;
  onDismiss?: () => void;
  isPartnerAdmin?: boolean;
  supportPhone?: string;
}) {
  const isConfigLock = error.code === 'SYSTEM_UNCONFIGURED';
  const isPermission =
    error.code === 'MCP_PERMISSION_DENIED' ||
    error.code === 'TENANT_UNASSIGNED' ||
    error.code === 'TENANT_MISMATCH';

  const heading = !isPartnerAdmin
    ? isPermission
      ? 'Account setup in progress'
      : 'Service temporarily unavailable'
    : isConfigLock
      ? 'Connection Locked — Add Secret in AI Studio (403)'
      : isPermission
        ? 'Access Blocked — Permission Required (403)'
        : `Request Could Not Complete (${error.status})`;

  const message = !isPartnerAdmin
    ? isPermission
      ? 'Your account is not yet linked to this service. Please contact your screening coordinator' +
        (supportPhone ? ` at ${supportPhone}.` : '.')
      : 'This screening connection is currently being configured by your provider. Please try again shortly' +
        (supportPhone ? ` or call ${supportPhone}.` : '.')
    : error.error;

  return (
    <div
      role="alert"
      className="bg-status-danger-soft/60 border border-status-danger/25 rounded-lg p-4 flex items-start justify-between gap-4"
    >
      <div className="flex items-start gap-3 min-w-0">
        {isConfigLock ? (
          <Lock className="w-4 h-4 text-status-danger mt-0.5 shrink-0" />
        ) : (
          <ShieldAlert className="w-4 h-4 text-status-danger mt-0.5 shrink-0" />
        )}
        <div className="min-w-0">
          <p className="text-sm font-semibold text-ink-primary">{heading}</p>
          <p className="text-sm text-ink-secondary mt-1 leading-relaxed">{message}</p>
          {isPartnerAdmin && error.missingEnvVars && error.missingEnvVars.length > 0 && (
            <p className="text-xs font-mono text-ink-muted mt-2 break-all bg-surface/80 px-2.5 py-1.5 rounded border border-border-hairline">
              Settings &rarr; Secrets: {error.missingEnvVars.join(' · ')}
            </p>
          )}
        </div>
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="text-xs font-medium text-ink-secondary hover:text-ink-primary whitespace-nowrap shrink-0 px-2 py-1"
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

export function SystemModeLabel({
  status,
  plainLanguage = false,
}: {
  status?: SystemLockStatus;
  plainLanguage?: boolean;
}) {
  if (!status) {
    return <span className="text-xs text-ink-muted">Checking status…</span>;
  }
  if (status.mode === 'locked') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-danger whitespace-nowrap">
        <Lock className="w-3.5 h-3.5 shrink-0" />
        {plainLanguage ? 'Setup pending' : 'Locked (403)'}
      </span>
    );
  }
  if (status.mode === 'dry_run') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-warn whitespace-nowrap">
        <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
        {plainLanguage ? 'Preview mode' : 'Dry Run Active'}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-ok whitespace-nowrap">
      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      {plainLanguage
        ? 'Connected'
        : status.transport === 'azure_gateway'
          ? 'Azure Live'
          : 'Direct Live'}
    </span>
  );
}

export function PassFailScoreBadge({ score }: { score?: PassFailScore }) {
  if (!score || score === 'no_score') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-ink-muted whitespace-nowrap">
        <Minus className="w-3 h-3 shrink-0" />
        Pending
      </span>
    );
  }
  if (score === 'eligible') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium text-status-ok bg-status-ok-soft border border-status-ok/20 rounded-md whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        {formatPassFailScore(score)}
      </span>
    );
  }
  if (score === 'decisional') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium text-status-warn bg-status-warn-soft border border-status-warn/25 rounded-md whitespace-nowrap">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        {formatPassFailScore(score)}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium text-status-danger bg-status-danger-soft border border-status-danger/25 rounded-md whitespace-nowrap">
      <XCircle className="w-3.5 h-3.5 shrink-0" />
      {formatPassFailScore(score)}
    </span>
  );
}

export function OrderStatusLabel({ status }: { status: OrderStatus }) {
  const label = formatOrderStatus(status);
  if (status === 'completed') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-ok whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (status === 'archived') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary whitespace-nowrap">
        <Archive className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (status === 'cancelled' || status === 'locked') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-danger whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (status === 'dry_run_queued') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-warn whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-accent whitespace-nowrap">
      <Clock className="w-3.5 h-3.5 shrink-0" />
      {label}
    </span>
  );
}

export function ReconciliationStatusLabel({ status }: { status: ReconciliationStatus }) {
  const label = formatReconciliationStatus(status);
  if (status === 'settled_aurora' || status === 'paid_out') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-ok whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (status === 'disputed') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-danger whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (status === 'dry_run' || status === 'pending_charge') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-warn whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-accent whitespace-nowrap">
      <Clock className="w-3.5 h-3.5 shrink-0" />
      {label}
    </span>
  );
}

export function PayoutStatusLabel({ status }: { status: PayoutStatus }) {
  const label = formatPayoutStatus(status);
  if (status === 'transferred') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-ok whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (status === 'held') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-danger whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  if (status === 'dry_run' || status === 'pending_settlement') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-warn whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" />
        {label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-accent whitespace-nowrap">
      <Clock className="w-3.5 h-3.5 shrink-0" />
      {label}
    </span>
  );
}
