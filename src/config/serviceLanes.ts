import type { BillingMode, ServiceLaneId } from '../shared/types';

export interface ServiceLaneDefinition {
  id: ServiceLaneId;
  eyebrow: string;
  title: string;
  description: string;
  defaultServiceId: string;
  recommendedBillingMode: BillingMode;
  networkNote: string;
}

/**
 * 7 Isolated Screening Lanes modeled after Lab Testing Solutions' customer ordering doors.
 * Each lane maps to one or more configurable Service IDs in src/config/billingRateCard.ts
 * (and Firestore /service_catalog/{serviceId}) so operators can update codes & prices
 * from their OneDrive billing schedule without touching lane routing logic.
 */
export const SERVICE_LANES: readonly ServiceLaneDefinition[] = [
  {
    id: 'workplace',
    eyebrow: 'WORKPLACE',
    title: 'Employer & HR Drug Testing',
    description:
      'Pre-employment, random, and post-accident 5-panel & 10-panel screens across 12,000+ Quest & LabCorp sites.',
    defaultServiceId: 'PANEL5',
    recommendedBillingMode: 'monthly_net30',
    networkNote: 'Quest & LabCorp eCCF · Instant WebCCF barcode',
  },
  {
    id: 'dot_fmcsa',
    eyebrow: '49 CFR PART 40',
    title: 'DOT & FMCSA Testing',
    description:
      'Compliant DOT urine drug testing & evidential breath alcohol for fleets, CDLs, and owner-operators.',
    defaultServiceId: 'DOT_5PANEL',
    recommendedBillingMode: 'monthly_net30',
    networkNote: '49 CFR Part 40 · Certified MRO verification',
  },
  {
    id: 'court_probation',
    eyebrow: 'CHAIN OF CUSTODY',
    title: 'Court & Probation',
    description:
      'Pay-per-profile Stripe checkout with instant WebCCF clinic barcode and court-ready MRO reporting.',
    defaultServiceId: 'COURT_10PANEL',
    recommendedBillingMode: 'pay_per_profile',
    networkNote: 'Upfront Stripe card checkout · Custody verified',
  },
  {
    id: 'foster_adoption',
    eyebrow: 'AGENCY READY',
    title: 'Foster & Adoption',
    description:
      'Fast, compliant drug and background screening packages for foster parent licensing and adoption home studies.',
    defaultServiceId: 'FOSTER_PANEL',
    recommendedBillingMode: 'pay_per_profile',
    networkNote: 'Agency-formatted MRO reporting via ClearStar',
  },
  {
    id: 'personal_private',
    eyebrow: '100% PRIVATE',
    title: 'Personal & Private Testing',
    description:
      'Self-ordered lab panels with upfront Stripe payment — no doctor visit required.',
    defaultServiceId: 'PRIVATE_PANEL',
    recommendedBillingMode: 'contractor_pays',
    networkNote: 'Applicant pays directly via ScreenMeNow Stripe flow',
  },
  {
    id: 'background_checks',
    eyebrow: 'FCRA ALIGNED',
    title: 'Background Checks',
    description:
      'Criminal, MVR, and identity checks ordered through ScreenMeNow and tracked cleanly in Aurora.',
    defaultServiceId: 'BG_STANDARD',
    recommendedBillingMode: 'monthly_net30',
    networkNote: 'FCRA disclosures & consent handled inside ClearStar',
  },
  {
    id: 'breath_alcohol',
    eyebrow: 'EVIDENTIAL BAT',
    title: 'Breath Alcohol (BAT)',
    description:
      'Calibrated evidential breath alcohol testing nationwide for post-accident, reasonable suspicion, and DOT.',
    defaultServiceId: 'BAT_EVIDENTIAL',
    recommendedBillingMode: 'monthly_net30',
    networkNote: 'Nationwide collection clinic dispatch',
  },
] as const;

export function getServiceLane(laneId: ServiceLaneId): ServiceLaneDefinition {
  return SERVICE_LANES.find((l) => l.id === laneId) ?? SERVICE_LANES[0];
}
