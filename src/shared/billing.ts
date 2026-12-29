import type {
  BillingMode,
  BillingStatementEntry,
  CommissionLedgerEntry,
  CommissionModel,
} from './types';

export interface SplitCalculationInput {
  retailCents: number;
  wholesaleCents: number;
  commissionModel: CommissionModel;
  partnerSharePct: number;
  flatCommissionCents: number;
  billingMode: BillingMode;
  overrideStripeFeeCents?: number;
}

export interface SplitCalculationResult {
  retailCents: number;
  wholesaleCents: number;
  stripeFeeCents: number;
  grossMarginCents: number;
  partnerNetCents: number;
  ltsNetCents: number;
}

/**
 * Estimates standard US Stripe card processing fee (2.9% + $0.30) in integer cents.
 * Monthly Net-30 invoices settled via ACH/check default to 0 until overridden by
 * actual settled Stripe webhook fees from the Azure reconciliation service.
 */
export function estimateStripeFeeCents(retailCents: number, billingMode: BillingMode): number {
  if (retailCents <= 0) return 0;
  if (billingMode === 'monthly_net30') return 0;
  return Math.round(retailCents * 0.029) + 30;
}

/**
 * Pure integer-cents split calculator for Single-Stripe-Key Aurora reconciliation
 * ("Separate Charges & Transfers" via Stripe Connect).
 */
export function calculateOrderSplit(input: SplitCalculationInput): SplitCalculationResult {
  const retailCents = Math.max(0, Math.round(input.retailCents));
  const wholesaleCents = Math.max(0, Math.round(input.wholesaleCents));
  const stripeFeeCents =
    typeof input.overrideStripeFeeCents === 'number'
      ? Math.max(0, Math.round(input.overrideStripeFeeCents))
      : estimateStripeFeeCents(retailCents, input.billingMode);

  const grossMarginCents = Math.max(0, retailCents - wholesaleCents - stripeFeeCents);

  let partnerNetCents = 0;
  if (input.commissionModel === 'margin_split_pct') {
    const clampedPct = Math.min(100, Math.max(0, input.partnerSharePct));
    partnerNetCents = Math.round((grossMarginCents * clampedPct) / 100);
  } else if (input.commissionModel === 'retail_pct') {
    const clampedPct = Math.min(100, Math.max(0, input.partnerSharePct));
    partnerNetCents = Math.min(grossMarginCents, Math.round((retailCents * clampedPct) / 100));
  } else {
    partnerNetCents = Math.min(grossMarginCents, Math.max(0, Math.round(input.flatCommissionCents)));
  }

  const ltsNetCents = Math.max(0, retailCents - stripeFeeCents - partnerNetCents);

  return {
    retailCents,
    wholesaleCents,
    stripeFeeCents,
    grossMarginCents,
    partnerNetCents,
    ltsNetCents,
  };
}

export function formatCents(cents: number): string {
  const value = (Number.isFinite(cents) ? cents : 0) / 100;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function csvCell(value: unknown): string {
  const raw = String(value ?? '');
  // Guard against spreadsheet formula injection on CSV export
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function formatDateIso(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (
    typeof val === 'object' &&
    val !== null &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  return '';
}

export function buildStatementsCsv(rows: readonly BillingStatementEntry[]): string {
  const header = [
    'Entry ID',
    'Customer ID',
    'Distributor ID',
    'Profile Number',
    'Lane',
    'Service ID',
    'Billing Mode',
    'Retail USD',
    'Stripe Invoice ID',
    'Stripe PaymentIntent ID',
    'Reconciliation Status',
    'Dry Run',
    'Updated At',
  ];
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.docId,
        r.customerId,
        r.distributorId,
        r.profileNumber,
        r.laneId,
        r.serviceId,
        r.billingMode,
        (r.retailCents / 100).toFixed(2),
        r.stripeInvoiceId,
        r.stripePaymentIntentId,
        r.reconciliationStatus,
        r.dryRun ? 'true' : 'false',
        formatDateIso(r.updatedAt),
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return lines.join('\n');
}

export function buildCommissionCsv(rows: readonly CommissionLedgerEntry[]): string {
  const header = [
    'Entry ID',
    'Distributor ID',
    'Customer ID',
    'Profile Number',
    'Lane',
    'Service ID',
    'Billing Mode',
    'Retail USD',
    'Wholesale USD',
    'Stripe Fee USD',
    'Partner Net USD',
    'Platform Net USD',
    'Stripe PaymentIntent ID',
    'Stripe Invoice ID',
    'Stripe Transfer ID',
    'Payout Status',
    'Dry Run',
    'Updated At',
  ];
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.docId,
        r.distributorId,
        r.customerId,
        r.profileNumber,
        r.laneId,
        r.serviceId,
        r.billingMode,
        (r.retailCents / 100).toFixed(2),
        (r.wholesaleCents / 100).toFixed(2),
        (r.stripeFeeCents / 100).toFixed(2),
        (r.partnerNetCents / 100).toFixed(2),
        (r.ltsNetCents / 100).toFixed(2),
        r.stripePaymentIntentId,
        r.stripeInvoiceId,
        r.stripeTransferId,
        r.payoutStatus,
        r.dryRun ? 'true' : 'false',
        formatDateIso(r.updatedAt),
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return lines.join('\n');
}
