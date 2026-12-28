import { z } from 'zod';
import {
  ALLOWED_BILLING_MODES,
  ALLOWED_COMMISSION_MODELS,
  ALLOWED_SERVICE_LANES,
  SERVICE_ID_REGEX,
  type MergedRateCardItem,
  type PartnerRateRule,
  type ServiceCatalogItem,
} from '../shared/types';

/**
 * =========================================================================
 * TEMPLATE PLACEHOLDER RATE CARD (REPLACE WITH YOUR ONEDRIVE BILLING SHEET)
 * =========================================================================
 * All values below are clearly marked `isPlaceholder: true` and expressed in
 * integer USD cents to prevent floating-point rounding errors.
 *
 * To load your real LTS pricing & partner profit-share splits:
 * 1. Edit this file before importing into AI Studio, OR
 * 2. Use the Admin / Partner Rate Card JSON Importer inside Billing & Ledger
 *    to write directly into Firestore (/service_catalog + /partner_rate_cards).
 *
 * See docs/BILLING_IMPORT_GUIDE.md for the exact JSON & CSV import format.
 */
export const DEFAULT_PLACEHOLDER_RATE_CARD: readonly MergedRateCardItem[] = [
  {
    serviceId: 'PANEL5',
    laneId: 'workplace',
    displayName: '5-Panel Workplace Urine Screen',
    description: 'Standard non-DOT 5-panel workplace drug screen across Quest & LabCorp sites.',
    retailCents: 6500,
    wholesaleCents: 3800,
    defaultBillingMode: 'monthly_net30',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
  {
    serviceId: 'PANEL10',
    laneId: 'workplace',
    displayName: '10-Panel Workplace Urine Screen',
    description: 'Expanded non-DOT 10-panel HR & workplace drug screen with MRO review.',
    retailCents: 7900,
    wholesaleCents: 4600,
    defaultBillingMode: 'monthly_net30',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
  {
    serviceId: 'DOT_5PANEL',
    laneId: 'dot_fmcsa',
    displayName: 'DOT / FMCSA 49 CFR Part 40 Urine Screen',
    description: 'Federal DOT 5-panel urine collection with certified MRO reporting.',
    retailCents: 8500,
    wholesaleCents: 5200,
    defaultBillingMode: 'monthly_net30',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
  {
    serviceId: 'COURT_10PANEL',
    laneId: 'court_probation',
    displayName: 'Court & Probation Chain-of-Custody 10-Panel',
    description: 'Pay-per-profile chain-of-custody lab screen with instant WebCCF clinic pass.',
    retailCents: 9500,
    wholesaleCents: 5400,
    defaultBillingMode: 'pay_per_profile',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
  {
    serviceId: 'FOSTER_PANEL',
    laneId: 'foster_adoption',
    displayName: 'Foster & Adoption Licensing Screen',
    description: 'Agency-ready drug screen for foster parent licensing and adoption home studies.',
    retailCents: 8900,
    wholesaleCents: 5000,
    defaultBillingMode: 'pay_per_profile',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
  {
    serviceId: 'PRIVATE_PANEL',
    laneId: 'personal_private',
    displayName: 'Personal & Private Self-Pay Lab Panel',
    description: 'Self-ordered private lab panel with upfront Stripe checkout and no doctor visit.',
    retailCents: 7500,
    wholesaleCents: 4200,
    defaultBillingMode: 'contractor_pays',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
  {
    serviceId: 'BG_STANDARD',
    laneId: 'background_checks',
    displayName: 'Standard FCRA Background Check',
    description: 'SSN trace, national criminal, sex offender registry, and county court search in Aurora.',
    retailCents: 6900,
    wholesaleCents: 3900,
    defaultBillingMode: 'monthly_net30',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
  {
    serviceId: 'BAT_EVIDENTIAL',
    laneId: 'breath_alcohol',
    displayName: 'Evidential Breath Alcohol Test (BAT)',
    description: 'Calibrated evidential breath alcohol test with confirmation at nationwide clinics.',
    retailCents: 5900,
    wholesaleCents: 3400,
    defaultBillingMode: 'monthly_net30',
    commissionModel: 'margin_split_pct',
    partnerSharePct: 50,
    flatCommissionCents: 0,
    active: true,
    isPlaceholder: true,
  },
] as const;

export const DEFAULT_PUBLIC_CATALOG: readonly ServiceCatalogItem[] =
  DEFAULT_PLACEHOLDER_RATE_CARD.map(
    ({
      serviceId,
      laneId,
      displayName,
      description,
      retailCents,
      defaultBillingMode,
      active,
      isPlaceholder,
    }) => ({
      serviceId,
      laneId,
      displayName,
      description,
      retailCents,
      defaultBillingMode,
      active,
      isPlaceholder,
    })
  );

export const DEFAULT_PARTNER_RULES: readonly PartnerRateRule[] =
  DEFAULT_PLACEHOLDER_RATE_CARD.map(
    ({
      serviceId,
      wholesaleCents,
      commissionModel,
      partnerSharePct,
      flatCommissionCents,
      isPlaceholder,
    }) => ({
      serviceId,
      wholesaleCents,
      commissionModel,
      partnerSharePct,
      flatCommissionCents,
      isPlaceholder,
    })
  );

export const RateCardImportItemSchema = z.object({
  serviceId: z.string().regex(SERVICE_ID_REGEX, 'Invalid Service ID format.'),
  laneId: z.enum(ALLOWED_SERVICE_LANES),
  displayName: z.string().trim().min(1).max(120),
  description: z.string().trim().max(240).default(''),
  retailCents: z.number().int().min(0).max(1_000_000),
  wholesaleCents: z.number().int().min(0).max(1_000_000),
  defaultBillingMode: z.enum(ALLOWED_BILLING_MODES).default('monthly_net30'),
  commissionModel: z.enum(ALLOWED_COMMISSION_MODELS).default('margin_split_pct'),
  partnerSharePct: z.number().min(0).max(100).default(50),
  flatCommissionCents: z.number().int().min(0).max(1_000_000).default(0),
  active: z.boolean().default(true),
  isPlaceholder: z.boolean().default(false),
});

export const RateCardImportArraySchema = z.array(RateCardImportItemSchema).min(1).max(100);

export function mergeCatalogAndPartnerRules(
  catalog: readonly ServiceCatalogItem[],
  rules: readonly PartnerRateRule[]
): MergedRateCardItem[] {
  const ruleMap = new Map<string, PartnerRateRule>();
  for (const r of rules) {
    ruleMap.set(r.serviceId, r);
  }
  return catalog.map((item) => {
    const r = ruleMap.get(item.serviceId);
    return {
      ...item,
      wholesaleCents: r?.wholesaleCents ?? 0,
      commissionModel: r?.commissionModel ?? 'margin_split_pct',
      partnerSharePct: r?.partnerSharePct ?? 0,
      flatCommissionCents: r?.flatCommissionCents ?? 0,
    };
  });
}
