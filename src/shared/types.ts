export type McpId = 'screenmenow' | 'aurora' | 'webccf';

export type UserRole =
  | 'admin'
  | 'partner_admin'
  | 'customer'
  | 'contractor'
  | 'readonly_auditor';

export type BillingMode = 'monthly_net30' | 'pay_per_profile' | 'contractor_pays';

export type TenantMode = 'customer' | 'partner';

export type UpstreamTransport = 'azure_gateway' | 'direct_clearstar' | 'unconfigured';

export type OrderProvider = McpId;

export type ServiceLaneId =
  | 'workplace'
  | 'dot_fmcsa'
  | 'court_probation'
  | 'foster_adoption'
  | 'personal_private'
  | 'background_checks'
  | 'breath_alcohol';

export type CommissionModel = 'margin_split_pct' | 'retail_pct' | 'flat_cents';

export type OrderStatus =
  | 'invite_sent'
  | 'dry_run_queued'
  | 'pending_collection'
  | 'in_progress'
  | 'completed'
  | 'archived'
  | 'cancelled'
  | 'locked';

export type ReconciliationStatus =
  | 'dry_run'
  | 'pending_charge'
  | 'invoiced_net30'
  | 'settled_aurora'
  | 'payout_queued'
  | 'paid_out'
  | 'disputed';

export type PayoutStatus =
  | 'dry_run'
  | 'pending_settlement'
  | 'queued'
  | 'transferred'
  | 'held';

/**
 * Official ClearStar GetProfileDetail PassFailStatus mapping:
 * 0 = No Score, 1 = Eligible, 2 = Decisional, 3 = Not Eligible.
 */
export type PassFailScore = 'no_score' | 'eligible' | 'decisional' | 'not_eligible';

export const ALLOWED_PASS_FAIL_SCORES = [
  'no_score',
  'eligible',
  'decisional',
  'not_eligible',
] as const;

export const ALLOWED_MCPS = ['screenmenow', 'aurora', 'webccf'] as const;

export const ALLOWED_ROLES = [
  'admin',
  'partner_admin',
  'customer',
  'contractor',
  'readonly_auditor',
] as const;

export const ALLOWED_BILLING_MODES = [
  'monthly_net30',
  'pay_per_profile',
  'contractor_pays',
] as const;

export const ALLOWED_SERVICE_LANES = [
  'workplace',
  'dot_fmcsa',
  'court_probation',
  'foster_adoption',
  'personal_private',
  'background_checks',
  'breath_alcohol',
] as const;

export const ALLOWED_COMMISSION_MODELS = [
  'margin_split_pct',
  'retail_pct',
  'flat_cents',
] as const;

export const ALLOWED_RECONCILIATION_STATUSES = [
  'dry_run',
  'pending_charge',
  'invoiced_net30',
  'settled_aurora',
  'payout_queued',
  'paid_out',
  'disputed',
] as const;

export const ALLOWED_PAYOUT_STATUSES = [
  'dry_run',
  'pending_settlement',
  'queued',
  'transferred',
  'held',
] as const;

/**
 * Matches ClearStar customer IDs such as SLLT_10001 or custom partner prefixes (e.g. PARTNER_10001).
 */
export const CUSTOMER_ID_REGEX = /^[A-Z0-9]{2,10}_[A-Za-z0-9_-]{1,28}$/;
export const DISTRIBUTOR_ID_REGEX = /^[A-Za-z0-9_-]{2,40}$/;
export const PROFILE_NUMBER_REGEX = /^[0-9]{16}$/;
export const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
export const SERVICE_ID_REGEX = /^[a-zA-Z0-9_-]{1,40}$/;

export const AZURE_GATEWAY_CONTRACT_VERSION = '2026-01';

export const FIELD_LIMITS = {
  uid: 128,
  email: 254,
  displayName: 120,
  customerId: 40,
  distributorId: 40,
  customerName: 120,
  profileNumber: 16,
  serviceId: 40,
  registrationId: 64,
  status: 40,
  stage: 80,
  requestId: 64,
  stripeRef: 64,
  maxAllowedMcps: 3,
} as const;

export interface InstanceConfigSnapshot {
  brandName: string;
  brandTagline: string;
  supportPhone: string;
  supportEmail: string;
  supportHours: string;
  tenantMode: TenantMode;
  lockedCustomerId: string;
  distributorId: string;
  customerIdPrefix: string;
  applicantPortalUrl: string;
  auroraB2bPortalUrl: string;
  webccfPortalUrl: string;
  stripeCustomerPortalConfigured: boolean;
  stripeConnectConfigured: boolean;
  upstreamTransport: UpstreamTransport;
  allowSandboxSampleData: boolean;
  contractVersion: string;
}

export interface CustomerRecord {
  customerId: string;
  distributorId: string;
  name: string;
  billingMode: BillingMode;
  defaultServiceId: string;
  stripeCustomerId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TenantProfile {
  uid: string;
  email: string;
  displayName: string;
  customerId: string;
  distributorId: string;
  role: UserRole;
  billingMode: BillingMode;
  allowedMcps: McpId[];
  defaultServiceId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface OrderPointer {
  docId: string;
  customerId: string;
  distributorId: string;
  profileNumber: string;
  serviceId: string;
  laneId: ServiceLaneId;
  provider: OrderProvider;
  status: OrderStatus;
  passFailScore?: PassFailScore;
  stage: string;
  registrationId: string;
  dryRun: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/**
 * Customer-safe retail catalog row (stored in /service_catalog/{serviceId}).
 * Contains ZERO wholesale cost or partner commission data.
 */
export interface ServiceCatalogItem {
  serviceId: string;
  laneId: ServiceLaneId;
  displayName: string;
  description: string;
  retailCents: number;
  defaultBillingMode: BillingMode;
  active: boolean;
  isPlaceholder: boolean;
  updatedAt?: unknown;
}

/**
 * Partner & Admin-only wholesale and profit-share rule (stored in /partner_rate_cards/{serviceId}).
 * Strictly restricted by Firestore rules to admin and partner_admin roles.
 */
export interface PartnerRateRule {
  serviceId: string;
  wholesaleCents: number;
  commissionModel: CommissionModel;
  partnerSharePct: number;
  flatCommissionCents: number;
  isPlaceholder: boolean;
  updatedAt?: unknown;
}

export interface MergedRateCardItem extends ServiceCatalogItem {
  wholesaleCents: number;
  commissionModel: CommissionModel;
  partnerSharePct: number;
  flatCommissionCents: number;
}

/**
 * Customer-safe non-PII billing statement row (/billing_statements/{docId}).
 * Never includes donor PII, medical results, wholesale cost, or partner profit share.
 */
export interface BillingStatementEntry {
  docId: string;
  customerId: string;
  distributorId: string;
  profileNumber: string;
  serviceId: string;
  laneId: ServiceLaneId;
  billingMode: BillingMode;
  retailCents: number;
  stripeInvoiceId: string;
  stripePaymentIntentId: string;
  reconciliationStatus: ReconciliationStatus;
  dryRun: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/**
 * Partner & Admin-only profit-share row (/commission_ledger/{docId}).
 * Reconciles Aurora single-Stripe-key charges to Stripe Connect Transfers by
 * distributorId + customerId + 16-digit profileNumber.
 */
export interface CommissionLedgerEntry {
  docId: string;
  distributorId: string;
  customerId: string;
  profileNumber: string;
  serviceId: string;
  laneId: ServiceLaneId;
  billingMode: BillingMode;
  retailCents: number;
  wholesaleCents: number;
  stripeFeeCents: number;
  partnerNetCents: number;
  ltsNetCents: number;
  stripePaymentIntentId: string;
  stripeInvoiceId: string;
  stripeTransferId: string;
  payoutStatus: PayoutStatus;
  dryRun: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface SystemLockStatus {
  id: McpId;
  label: string;
  configured: boolean;
  dryRun: boolean;
  mode: 'locked' | 'dry_run' | 'live';
  missingEnvVars: string[];
  baseUrlHost: string;
  readOnly: boolean;
  transport: UpstreamTransport;
}

export interface DiagnosticsSnapshot {
  systems: SystemLockStatus[];
  upstreamTransport: UpstreamTransport;
  azureGatewayConfigured: boolean;
  azureGatewayHost: string;
  stripePortalConfigured: boolean;
  stripeConnectConfigured: boolean;
  sharedBoidConfigured: boolean;
  externalMcpTokenConfigured: boolean;
  serviceAccountsConfiguredCount: number;
  clearStarNotifyTokenConfigured: boolean;
  notificationWebhookPath: string;
  tenantMode: TenantMode;
  lockedCustomerId: string;
  distributorId: string;
  contractVersion: string;
  serverTimestamp: string;
}

export interface FailClosedPayload {
  error: string;
  code:
    | 'SYSTEM_UNCONFIGURED'
    | 'MCP_PERMISSION_DENIED'
    | 'TENANT_UNASSIGNED'
    | 'TENANT_MISMATCH'
    | 'UNAUTHENTICATED'
    | 'VALIDATION_FAILED'
    | 'UPSTREAM_ERROR';
  system?: McpId | 'billing' | 'azure_gateway';
  missingEnvVars?: string[];
  status: 400 | 401 | 403 | 502;
}

export interface SanitizedInviteResult {
  requestId: string;
  profileNumber: string;
  customerId: string;
  distributorId: string;
  serviceId: string;
  laneId: ServiceLaneId;
  launchUrl: string;
  status: OrderStatus;
  stage: string;
  dryRun: boolean;
  updatedAt: string;
}

export interface SanitizedAuroraCustomer {
  customerId: string;
  distributorId: string;
  name: string;
  billingMode: BillingMode;
  defaultServiceId: string;
  active: boolean;
}

export interface SanitizedAuroraServicePackage {
  customerId: string;
  serviceId: string;
  displayName: string;
  laneId: ServiceLaneId;
  /** Official ClearStar GetServices bIsPackage flag (true = Package, false = Individual Service) */
  isPackage: boolean;
  /** Official ClearStar GetServices sType flag ('N/L' | 'L' | 'N' = requires AddOrderToProfile, 'S' = auto-ordered) */
  serviceType: 'N/L' | 'L' | 'N' | 'S' | '';
  /** Included child service IDs (PkgSvc nodes) when isPackage=true */
  includedServices: string[];
  active: boolean;
}

/**
 * Official ClearStar GetServiceDetail field metadata (non-PII configuration schema).
 */
export interface SanitizedServiceFieldDefinition {
  fieldId: string;
  columnName: string;
  label: string;
  required: boolean;
  dropdownOptions: string[];
  mappingMode: 'location_or_xml' | 'order_fields_xml_only';
}

export interface SanitizedAuroraServiceDetail {
  customerId: string;
  serviceId: string;
  fields: SanitizedServiceFieldDefinition[];
  recommendedMapping: 'sOrderFieldsXML';
  updatedAt: string;
}

export interface SanitizedAuroraProfileSummary {
  profileNumber: string;
  customerId: string;
  distributorId: string;
  serviceId: string;
  status: OrderStatus;
  passFailScore?: PassFailScore;
  stage: string;
  dryRun: boolean;
  updatedAt: string;
}

export interface SanitizedAuroraMilestone {
  label: string;
  status: OrderStatus;
  updatedAt: string;
}

export interface SanitizedOrderStatus {
  profileNumber: string;
  customerId: string;
  distributorId: string;
  serviceId: string;
  provider: OrderProvider;
  status: OrderStatus;
  /** Official ClearStar PassFailStatus (0=no_score, 1=eligible, 2=decisional, 3=not_eligible) */
  passFailScore: PassFailScore;
  stage: string;
  milestones?: SanitizedAuroraMilestone[];
  dryRun: boolean;
  updatedAt: string;
}

export interface SanitizedBarcodeResult {
  profileNumber: string;
  customerId: string;
  distributorId: string;
  registrationId: string;
  provider: 'webccf';
  status: OrderStatus;
  stage: string;
  expiresAt: string;
  dryRun: boolean;
  updatedAt: string;
}

/** Valid ClearStar ClearMD Collection Sites distances (miles). */
export const ALLOWED_COLLECTION_SITE_DISTANCES = [10, 20, 35, 50, 99] as const;
export type CollectionSiteDistance = (typeof ALLOWED_COLLECTION_SITE_DISTANCES)[number];

/** Sanitized non-PII ClearMD collection site row (requires an existing RegistrationId). */
export interface SanitizedCollectionSite {
  siteId: string;
  name: string;
  address: string;
  distance: number;
  inNetwork: boolean;
  fee: string;
}

export interface BillingPortalSessionResponse {
  customerId: string;
  portalUrl: string;
  source: 'azure_gateway' | 'static_portal_link';
  expiresAt?: string;
}

export function formatPassFailScore(score?: PassFailScore): string {
  switch (score) {
    case 'eligible':
      return 'Eligible';
    case 'decisional':
      return 'Decisional';
    case 'not_eligible':
      return 'Not Eligible';
    case 'no_score':
    default:
      return 'No Score';
  }
}

export function formatBillingMode(mode: BillingMode): string {
  switch (mode) {
    case 'monthly_net30':
      return 'Monthly Net 30';
    case 'pay_per_profile':
      return 'Pay-Per-Profile';
    case 'contractor_pays':
      return 'Contractor Pays';
  }
}

export function formatRole(role: UserRole): string {
  switch (role) {
    case 'admin':
      return 'Platform Admin';
    case 'partner_admin':
      return 'Partner / Distributor';
    case 'customer':
      return 'Customer';
    case 'contractor':
      return 'Contractor';
    case 'readonly_auditor':
      return 'Read-Only Auditor';
  }
}

export function formatOrderStatus(status: OrderStatus): string {
  switch (status) {
    case 'invite_sent':
      return 'Invite Sent';
    case 'dry_run_queued':
      return 'Test Preview';
    case 'pending_collection':
      return 'Pending Collection';
    case 'in_progress':
      return 'In Progress';
    case 'completed':
      return 'Completed';
    case 'archived':
      return 'Archived';
    case 'cancelled':
      return 'Cancelled';
    case 'locked':
      return 'Locked';
  }
}

export function formatReconciliationStatus(status: ReconciliationStatus): string {
  switch (status) {
    case 'dry_run':
      return 'Test Preview';
    case 'pending_charge':
      return 'Pending Charge';
    case 'invoiced_net30':
      return 'Invoiced (Net 30)';
    case 'settled_aurora':
      return 'Paid';
    case 'payout_queued':
      return 'Payout Queued';
    case 'paid_out':
      return 'Paid Out';
    case 'disputed':
      return 'Disputed';
  }
}

export function formatPayoutStatus(status: PayoutStatus): string {
  switch (status) {
    case 'dry_run':
      return 'Test Preview';
    case 'pending_settlement':
      return 'Awaiting Stripe Settlement';
    case 'queued':
      return 'Transfer Queued';
    case 'transferred':
      return 'Transferred (Stripe Connect)';
    case 'held':
      return 'Held for Review';
  }
}

export function formatCommissionModel(model: CommissionModel): string {
  switch (model) {
    case 'margin_split_pct':
      return '% of Net Margin';
    case 'retail_pct':
      return '% of Retail';
    case 'flat_cents':
      return 'Flat Fee per Order';
  }
}
