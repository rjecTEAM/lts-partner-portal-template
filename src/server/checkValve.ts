import {
  ALLOWED_BILLING_MODES,
  ALLOWED_PAYOUT_STATUSES,
  ALLOWED_RECONCILIATION_STATUSES,
  ALLOWED_SERVICE_LANES,
  FIELD_LIMITS,
  type BillingMode,
  type BillingStatementEntry,
  type CommissionLedgerEntry,
  type OrderStatus,
  type PayoutStatus,
  type ReconciliationStatus,
  type SanitizedAuroraCustomer,
  type SanitizedAuroraMilestone,
  type SanitizedAuroraProfileSummary,
  type SanitizedAuroraServicePackage,
  type SanitizedBarcodeResult,
  type SanitizedInviteResult,
  type SanitizedOrderStatus,
  type ServiceLaneId,
} from '../shared/types.ts';

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function cleanProfileNumber(value: unknown): string {
  return cleanString(value, 32).replace(/\D/g, '').slice(0, FIELD_LIMITS.profileNumber);
}

function cleanCents(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100_000_000, Math.round(n)));
}

function normalizeStatus(raw: unknown): OrderStatus {
  const val = cleanString(raw, 40).toLowerCase();
  if (val.includes('archive')) return 'archived';
  if (val.includes('complete') || val === 'closed' || val === 'done') return 'completed';
  if (val.includes('cancel') || val.includes('void')) return 'cancelled';
  if (val.includes('dry')) return 'dry_run_queued';
  if (val.includes('invite') || val.includes('sent')) return 'invite_sent';
  if (val.includes('collect') || val.includes('register') || val.includes('barcode')) {
    return 'pending_collection';
  }
  if (val.includes('progress') || val.includes('active') || val.includes('open') || val.includes('pending')) {
    return 'in_progress';
  }
  return 'in_progress';
}

function normalizeLane(raw: unknown): ServiceLaneId {
  const candidate = cleanString(raw, 40);
  return (ALLOWED_SERVICE_LANES as readonly string[]).includes(candidate)
    ? (candidate as ServiceLaneId)
    : 'workplace';
}

function normalizeBillingMode(raw: unknown): BillingMode {
  const candidate = cleanString(raw, 40);
  return (ALLOWED_BILLING_MODES as readonly string[]).includes(candidate)
    ? (candidate as BillingMode)
    : 'pay_per_profile';
}

function normalizeReconciliationStatus(raw: unknown): ReconciliationStatus {
  const candidate = cleanString(raw, 40);
  return (ALLOWED_RECONCILIATION_STATUSES as readonly string[]).includes(candidate)
    ? (candidate as ReconciliationStatus)
    : 'pending_charge';
}

function normalizePayoutStatus(raw: unknown): PayoutStatus {
  const candidate = cleanString(raw, 40);
  return (ALLOWED_PAYOUT_STATUSES as readonly string[]).includes(candidate)
    ? (candidate as PayoutStatus)
    : 'pending_settlement';
}

/**
 * One-Way Check Valve:
 * Strict allowlist projection for ScreenMeNow invite responses.
 * Drops SSN, DOB, full addresses, emails, phone numbers, and raw medical/lab results.
 */
export function sanitizeInviteResponse(input: {
  requestId: unknown;
  profileNumber?: unknown;
  customerId: unknown;
  distributorId?: unknown;
  serviceId: unknown;
  laneId?: unknown;
  launchUrl: unknown;
  status: unknown;
  stage: unknown;
  dryRun: boolean;
}): SanitizedInviteResult {
  return {
    requestId: cleanString(input.requestId, FIELD_LIMITS.requestId),
    profileNumber: cleanProfileNumber(input.profileNumber),
    customerId: cleanString(input.customerId, FIELD_LIMITS.customerId),
    distributorId: cleanString(input.distributorId, FIELD_LIMITS.distributorId),
    serviceId: cleanString(input.serviceId, FIELD_LIMITS.serviceId),
    laneId: normalizeLane(input.laneId),
    launchUrl: cleanString(input.launchUrl, 512),
    status: input.dryRun ? 'dry_run_queued' : normalizeStatus(input.status),
    stage: cleanString(input.stage, FIELD_LIMITS.stage),
    dryRun: Boolean(input.dryRun),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * One-Way Check Valve (Aurora Level 1):
 * Projects only non-PII organization identifiers for customer account lists.
 */
export function sanitizeAuroraCustomer(raw: Record<string, unknown>): SanitizedAuroraCustomer {
  return {
    customerId: cleanString(raw.customerId ?? raw.custId ?? raw.sCustID, FIELD_LIMITS.customerId),
    distributorId: cleanString(raw.distributorId ?? raw.distributor, FIELD_LIMITS.distributorId),
    name:
      cleanString(raw.name ?? raw.companyName ?? raw.customerName, FIELD_LIMITS.customerName) ||
      cleanString(raw.customerId ?? raw.custId, FIELD_LIMITS.customerId),
    billingMode: normalizeBillingMode(raw.billingMode),
    defaultServiceId: cleanString(raw.defaultServiceId ?? raw.serviceId, FIELD_LIMITS.serviceId),
    active: raw.active !== false,
  };
}

/**
 * One-Way Check Valve (Aurora Level 2a):
 * Projects only non-PII service package codes configured for a customer.
 */
export function sanitizeAuroraServicePackage(
  customerId: string,
  raw: Record<string, unknown>
): SanitizedAuroraServicePackage {
  const sid = cleanString(raw.serviceId ?? raw.packageId ?? raw.code, FIELD_LIMITS.serviceId);
  return {
    customerId: cleanString(customerId, FIELD_LIMITS.customerId),
    serviceId: sid,
    displayName: cleanString(raw.displayName ?? raw.name ?? raw.title, 120) || sid,
    laneId: normalizeLane(raw.laneId),
    active: raw.active !== false,
  };
}

/**
 * One-Way Check Valve (Aurora Level 2b):
 * Projects non-PII 16-digit Profile # summary rows for progressive drill-down.
 */
export function sanitizeAuroraProfileSummary(
  customerId: string,
  distributorId: string,
  raw: Record<string, unknown>,
  dryRun = false
): SanitizedAuroraProfileSummary {
  return {
    profileNumber: cleanProfileNumber(raw.profileNumber ?? raw.profileNo ?? raw.id),
    customerId: cleanString(raw.customerId || customerId, FIELD_LIMITS.customerId),
    distributorId: cleanString(raw.distributorId || distributorId, FIELD_LIMITS.distributorId),
    serviceId: cleanString(raw.serviceId ?? raw.packageId, FIELD_LIMITS.serviceId) || 'standard',
    status: normalizeStatus(raw.status ?? raw.orderStatus ?? raw.state),
    stage:
      cleanString(raw.stage ?? raw.milestone ?? raw.step, FIELD_LIMITS.stage) ||
      'Aurora profile summary (PII stripped)',
    dryRun: Boolean(raw.dryRun ?? dryRun),
    updatedAt: cleanString(raw.updatedAt ?? raw.modifiedAt ?? raw.orderDate, 40) || new Date().toISOString(),
  };
}

function sanitizeMilestones(rawList: unknown): SanitizedAuroraMilestone[] {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 12).map((item) => {
    const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      label: cleanString(rec.label ?? rec.stage ?? rec.step ?? rec.name, 80) || 'Checkpoint',
      status: normalizeStatus(rec.status ?? rec.state),
      updatedAt: cleanString(rec.updatedAt ?? rec.timestamp, 40),
    };
  });
}

/**
 * One-Way Check Valve (Aurora Level 3):
 * Strict allowlist projection for Aurora read-only profile detail lookups.
 * Drops SSN, DOB, full addresses, emails, phone numbers, and raw medical/lab results.
 */
export function sanitizeOrderStatus(input: {
  profileNumber: unknown;
  customerId: unknown;
  distributorId?: unknown;
  serviceId?: unknown;
  status: unknown;
  stage?: unknown;
  milestones?: unknown;
  dryRun?: boolean;
}): SanitizedOrderStatus {
  const status = normalizeStatus(input.status);
  const milestones = sanitizeMilestones(input.milestones);
  return {
    profileNumber: cleanProfileNumber(input.profileNumber),
    customerId: cleanString(input.customerId, FIELD_LIMITS.customerId),
    distributorId: cleanString(input.distributorId, FIELD_LIMITS.distributorId),
    serviceId: cleanString(input.serviceId, FIELD_LIMITS.serviceId) || 'standard',
    provider: 'aurora',
    status,
    stage: cleanString(input.stage, FIELD_LIMITS.stage) || 'Status retrieved (PII stripped)',
    ...(milestones.length > 0 ? { milestones } : {}),
    dryRun: Boolean(input.dryRun),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * One-Way Check Valve:
 * Strict allowlist projection for WebCCF / ClearMD barcode lookups.
 * Exposes ONLY IDs, RegistrationID barcode, status, stage, and expiration date.
 */
export function sanitizeBarcodeResponse(input: {
  profileNumber: unknown;
  customerId: unknown;
  distributorId?: unknown;
  registrationId: unknown;
  status: unknown;
  stage?: unknown;
  expiresAt?: unknown;
  dryRun?: boolean;
}): SanitizedBarcodeResult {
  return {
    profileNumber: cleanProfileNumber(input.profileNumber),
    customerId: cleanString(input.customerId, FIELD_LIMITS.customerId),
    distributorId: cleanString(input.distributorId, FIELD_LIMITS.distributorId),
    registrationId: cleanString(input.registrationId, FIELD_LIMITS.registrationId),
    provider: 'webccf',
    status: normalizeStatus(input.status),
    stage: cleanString(input.stage, FIELD_LIMITS.stage) || 'Registration barcode active',
    expiresAt: cleanString(input.expiresAt, 40),
    dryRun: Boolean(input.dryRun),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * One-Way Check Valve for Customer-Safe Billing Statement Rows.
 * Strips all donor PII and strips all wholesale/partner commission fields.
 */
export function sanitizeBillingStatementRow(
  raw: Record<string, unknown>
): BillingStatementEntry {
  return {
    docId: cleanString(raw.docId || raw.entryId, FIELD_LIMITS.uid),
    customerId: cleanString(raw.customerId, FIELD_LIMITS.customerId),
    distributorId: cleanString(raw.distributorId, FIELD_LIMITS.distributorId),
    profileNumber: cleanProfileNumber(raw.profileNumber),
    serviceId: cleanString(raw.serviceId, FIELD_LIMITS.serviceId),
    laneId: normalizeLane(raw.laneId),
    billingMode: normalizeBillingMode(raw.billingMode),
    retailCents: cleanCents(raw.retailCents),
    stripeInvoiceId: cleanString(raw.stripeInvoiceId, FIELD_LIMITS.stripeRef),
    stripePaymentIntentId: cleanString(raw.stripePaymentIntentId, FIELD_LIMITS.stripeRef),
    reconciliationStatus: normalizeReconciliationStatus(raw.reconciliationStatus),
    dryRun: Boolean(raw.dryRun),
    updatedAt: cleanString(raw.updatedAt, 40) || new Date().toISOString(),
  };
}

/**
 * One-Way Check Valve for Partner & Admin Profit-Share Commission Rows.
 * Strictly non-PII: only tenant IDs, 16-digit profile #, Stripe refs, and integer-cents splits.
 */
export function sanitizeCommissionLedgerRow(
  raw: Record<string, unknown>
): CommissionLedgerEntry {
  return {
    docId: cleanString(raw.docId || raw.entryId, FIELD_LIMITS.uid),
    distributorId: cleanString(raw.distributorId, FIELD_LIMITS.distributorId),
    customerId: cleanString(raw.customerId, FIELD_LIMITS.customerId),
    profileNumber: cleanProfileNumber(raw.profileNumber),
    serviceId: cleanString(raw.serviceId, FIELD_LIMITS.serviceId),
    laneId: normalizeLane(raw.laneId),
    billingMode: normalizeBillingMode(raw.billingMode),
    retailCents: cleanCents(raw.retailCents),
    wholesaleCents: cleanCents(raw.wholesaleCents),
    stripeFeeCents: cleanCents(raw.stripeFeeCents),
    partnerNetCents: cleanCents(raw.partnerNetCents),
    ltsNetCents: cleanCents(raw.ltsNetCents),
    stripePaymentIntentId: cleanString(raw.stripePaymentIntentId, FIELD_LIMITS.stripeRef),
    stripeInvoiceId: cleanString(raw.stripeInvoiceId, FIELD_LIMITS.stripeRef),
    stripeTransferId: cleanString(raw.stripeTransferId, FIELD_LIMITS.stripeRef),
    payoutStatus: normalizePayoutStatus(raw.payoutStatus),
    dryRun: Boolean(raw.dryRun),
    updatedAt: cleanString(raw.updatedAt, 40) || new Date().toISOString(),
  };
}
