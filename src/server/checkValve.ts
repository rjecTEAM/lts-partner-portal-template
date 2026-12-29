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
  type PassFailScore,
  type PayoutStatus,
  type ReconciliationStatus,
  type SanitizedAuroraCustomer,
  type SanitizedAuroraMilestone,
  type SanitizedAuroraProfileSummary,
  type SanitizedAuroraServicePackage,
  type SanitizedBarcodeResult,
  type SanitizedCollectionSite,
  type SanitizedInviteResult,
  type SanitizedOrderStatus,
  type SanitizedServiceFieldDefinition,
  type ServiceLaneId,
} from '../shared/types.ts';
import { parseClearStarDropdownOptions } from './clearstarSoap.ts';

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
  if (val.includes('cancel') || val.includes('void') || val.includes('expir')) return 'cancelled';
  if (val.includes('dry')) return 'dry_run_queued';
  if (val.includes('invite') || val.includes('sent')) return 'invite_sent';
  if (val.includes('collect') || val.includes('register') || val.includes('barcode') || val.includes('unused')) {
    return 'pending_collection';
  }
  if (val.includes('progress') || val.includes('active') || val.includes('open') || val.includes('pending')) {
    return 'in_progress';
  }
  return 'in_progress';
}

/**
 * Official ClearStar GetProfileDetail PassFailStatus mapping:
 * 0 = No Score, 1 = Eligible, 2 = Decisional, 3 = Not Eligible.
 */
export function normalizePassFailScore(raw: unknown): PassFailScore {
  const val = cleanString(raw, 32).toLowerCase();
  if (val === '1' || val === 'eligible' || val === 'pass') return 'eligible';
  if (val === '2' || val === 'decisional' || val === 'review') return 'decisional';
  if (val === '3' || val === 'not eligible' || val === 'not_eligible' || val === 'fail') {
    return 'not_eligible';
  }
  return 'no_score';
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
 * Drops applicant firstname, lastname, email, SSN, DOB, addresses, phones, and raw medical/lab results.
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

function parseBoolFlag(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes';
  }
  return false;
}

/**
 * One-Way Check Valve (Aurora Level 1 — ClearStar CSGWCustomer GetCustomers / GetCustomerDetail):
 * Projects only non-PII organization identifiers for customer account lists & portal headers.
 */
export function sanitizeAuroraCustomer(raw: Record<string, unknown>): SanitizedAuroraCustomer {
  const cid = cleanString(
    raw.sCustID ?? raw.CustID ?? raw.customerId ?? raw.custId,
    FIELD_LIMITS.customerId
  );
  const suspended = parseBoolFlag(raw.bIsSuspended ?? raw.bSuspended);
  const explicitlyInactive =
    raw.active === false || (raw.bActive !== undefined && !parseBoolFlag(raw.bActive));
  return {
    customerId: cid,
    distributorId: cleanString(
      raw.distributorId ?? raw.distributor ?? raw.sParentID ?? raw.sParentCustomer ?? raw.sParentCustID,
      FIELD_LIMITS.distributorId
    ),
    name:
      cleanString(
        raw.sName ??
          raw.sShortName ??
          raw.sCustName ??
          raw.sCompanyName ??
          raw.CustName ??
          raw.name ??
          raw.companyName ??
          raw.customerName,
        FIELD_LIMITS.customerName
      ) || cid,
    billingMode: normalizeBillingMode(raw.billingMode),
    defaultServiceId: cleanString(
      raw.defaultServiceId ?? raw.serviceId ?? raw.sServiceNo,
      FIELD_LIMITS.serviceId
    ),
    active: !suspended && !explicitlyInactive,
  };
}

/**
 * One-Way Check Valve (ClearMD Collection Sites):
 * Projects strictly clinic siteId, name, address, distance, inNetwork, and fee.
 */
export function sanitizeCollectionSite(raw: Record<string, unknown>): SanitizedCollectionSite | null {
  const siteId = cleanString(raw.siteId ?? raw.SiteId ?? raw.id, 64);
  const address = cleanString(raw.address ?? raw.Address ?? raw.fullAddress, 200);
  if (!siteId && !address) return null;
  const distNum = Number(raw.distance ?? raw.Distance ?? 0);
  const rawInNetwork = raw.inNetwork ?? raw.InNetwork ?? raw.isInNetwork;
  const inNetwork =
    typeof rawInNetwork === 'string'
      ? rawInNetwork.trim().toLowerCase() !== 'false' && rawInNetwork.trim() !== '0'
      : rawInNetwork !== false;
  return {
    siteId: siteId || 'SITE',
    name: cleanString(raw.name ?? raw.siteName ?? raw.SiteName, 120) || address || siteId,
    address,
    distance: Number.isFinite(distNum) ? Math.max(0, Math.round(distNum * 10) / 10) : 0,
    inNetwork,
    fee: cleanString(raw.fee ?? raw.Fee ?? '', 32),
  };
}

function extractIncludedServices(raw: Record<string, unknown>): string[] {
  const pkgSrc = raw.PkgSvc ?? raw.pkgSvc ?? raw.includedServices;
  if (!pkgSrc) return [];
  const arr = Array.isArray(pkgSrc) ? pkgSrc : [pkgSrc];
  const ids: string[] = [];
  for (const entry of arr) {
    if (typeof entry === 'string' || typeof entry === 'number') {
      const clean = cleanString(entry, FIELD_LIMITS.serviceId);
      if (clean) ids.push(clean);
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const clean = cleanString(
        rec.sPkgSvcNo ?? rec.sServiceNo ?? rec.serviceId ?? rec.ServiceNo ?? rec.code,
        FIELD_LIMITS.serviceId
      );
      if (clean) ids.push(clean);
    }
  }
  return ids.slice(0, 30);
}

/**
 * One-Way Check Valve (Aurora Level 2a — ClearStar GetServices):
 * Projects official `sServiceNo`, `sCustomServiceName`/`sServiceName`, `bIsPackage`, `sType`, and `PkgSvc` child codes.
 */
export function sanitizeAuroraServicePackage(
  customerId: string,
  raw: Record<string, unknown>
): SanitizedAuroraServicePackage {
  const sid = cleanString(
    raw.sServiceNo ?? raw.ServiceNo ?? raw.serviceId ?? raw.packageId ?? raw.code,
    FIELD_LIMITS.serviceId
  );
  const rawType = cleanString(raw.sType ?? raw.serviceType ?? raw.Type, 10).toUpperCase();
  const serviceType: 'N/L' | 'L' | 'N' | 'S' | '' =
    rawType === 'N/L' || rawType === 'NL'
      ? 'N/L'
      : rawType === 'L'
        ? 'L'
        : rawType === 'N'
          ? 'N'
          : rawType === 'S'
            ? 'S'
            : '';
  const isPackage = parseBoolFlag(raw.bIsPackage ?? raw.isPackage ?? raw.IsPackage);
  const suspended = parseBoolFlag(raw.bIsSuspended ?? raw.bSuspended);
  const hidden =
    (raw.bVisible !== undefined && !parseBoolFlag(raw.bVisible)) ||
    (raw.bIsVisible !== undefined && !parseBoolFlag(raw.bIsVisible));

  return {
    customerId: cleanString(customerId, FIELD_LIMITS.customerId),
    serviceId: sid,
    displayName:
      cleanString(
        raw.sCustomServiceName ??
          raw.sServiceName ??
          raw.sDisplayName ??
          raw.displayName ??
          raw.sDesc ??
          raw.name ??
          raw.title,
        120
      ) || sid,
    laneId: normalizeLane(raw.laneId),
    isPackage,
    serviceType,
    includedServices: extractIncludedServices(raw),
    active:
      raw.active !== false &&
      !suspended &&
      !hidden &&
      (raw.bActive === undefined || parseBoolFlag(raw.bActive)),
  };
}

/**
 * One-Way Check Valve (Aurora Level 2a Detail — ClearStar GetServiceDetail):
 * Projects official `iFieldID`, `sColumnName`, `bRequired`, and `DD:` dropdown options from `sDefaultValue`.
 */
export function sanitizeAuroraServiceFieldDefinition(
  raw: Record<string, unknown>
): SanitizedServiceFieldDefinition | null {
  const fieldId = cleanString(raw.iFieldID ?? raw.FieldID ?? raw.fieldId, 32);
  const columnName = cleanString(raw.sColumnName ?? raw.ColumnName ?? raw.columnName, 40);
  const label =
    cleanString(
      raw.sFieldName ?? raw.sLabel ?? raw.sDisplayName ?? raw.label ?? raw.name,
      100
    ) ||
    columnName ||
    (fieldId ? `Field #${fieldId}` : '');

  if (!fieldId && !columnName) return null;

  const required = parseBoolFlag(raw.bRequired ?? raw.required ?? raw.Required);
  const rawDefault = raw.sDefaultValue ?? raw.DefaultValue ?? raw.defaultValue;
  const dropdownOptions = Array.isArray(raw.dropdownOptions)
    ? raw.dropdownOptions
        .map((opt) => cleanString(opt, 80))
        .filter(Boolean)
        .slice(0, 50)
    : parseClearStarDropdownOptions(rawDefault);

  return {
    fieldId,
    columnName,
    label,
    required,
    dropdownOptions,
    mappingMode: columnName ? 'location_or_xml' : 'order_fields_xml_only',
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
  const rawPassFail = raw.PassFailStatus ?? raw.passFailStatus ?? raw.passFailScore;
  const passFailScore =
    rawPassFail !== undefined && rawPassFail !== ''
      ? normalizePassFailScore(rawPassFail)
      : undefined;

  return {
    profileNumber: cleanProfileNumber(
      raw.sProfNo ?? raw.ProfileNumber ?? raw.profileNumber ?? raw.profileNo ?? raw.id
    ),
    customerId: cleanString(raw.customerId || raw.sCustID || customerId, FIELD_LIMITS.customerId),
    distributorId: cleanString(raw.distributorId || distributorId, FIELD_LIMITS.distributorId),
    serviceId:
      cleanString(raw.sServiceNo ?? raw.serviceId ?? raw.packageId, FIELD_LIMITS.serviceId) ||
      'standard',
    status: normalizeStatus(raw.status ?? raw.sStatus ?? raw.orderStatus ?? raw.state),
    ...(passFailScore ? { passFailScore } : {}),
    stage:
      cleanString(raw.stage ?? raw.milestone ?? raw.step, FIELD_LIMITS.stage) ||
      'Profile synced from ClearStar',
    dryRun: Boolean(raw.dryRun ?? dryRun),
    updatedAt: cleanString(raw.updatedAt ?? raw.modifiedAt ?? raw.orderDate, 40) || new Date().toISOString(),
  };
}

function sanitizeMilestones(rawList: unknown): SanitizedAuroraMilestone[] {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 12).map((item) => {
    const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      label:
        cleanString(
          rec.label ?? rec.sServiceName ?? rec.stage ?? rec.step ?? rec.name,
          80
        ) || 'Checkpoint',
      status: normalizeStatus(rec.status ?? rec.sStatus ?? rec.state),
      updatedAt: cleanString(rec.updatedAt ?? rec.timestamp ?? rec.dtCompleted, 40),
    };
  });
}

/**
 * One-Way Check Valve (Aurora Level 3 — ClearStar GetProfileDetail):
 * Strict allowlist projection for Aurora read-only profile detail lookups.
 * Maps official `PassFailStatus` (0/1/2/3) while stripping SSN, DOB, names, emails, addresses, and raw lab/MRO results.
 */
export function sanitizeOrderStatus(input: {
  profileNumber: unknown;
  customerId: unknown;
  distributorId?: unknown;
  serviceId?: unknown;
  status: unknown;
  passFailStatus?: unknown;
  stage?: unknown;
  milestones?: unknown;
  dryRun?: boolean;
}): SanitizedOrderStatus {
  const status = normalizeStatus(input.status);
  const passFailScore = normalizePassFailScore(input.passFailStatus);
  const milestones = sanitizeMilestones(input.milestones);
  return {
    profileNumber: cleanProfileNumber(input.profileNumber),
    customerId: cleanString(input.customerId, FIELD_LIMITS.customerId),
    distributorId: cleanString(input.distributorId, FIELD_LIMITS.distributorId),
    serviceId: cleanString(input.serviceId, FIELD_LIMITS.serviceId) || 'standard',
    provider: 'aurora',
    status,
    passFailScore,
    stage: cleanString(input.stage, FIELD_LIMITS.stage) || 'Status verified via ClearStar',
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
