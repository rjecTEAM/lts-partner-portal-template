# Importing Your OneDrive Billing & Profit-Share Schedule

This template ships with clearly labeled placeholder prices in [`src/config/billingRateCard.ts`](../src/config/billingRateCard.ts). Follow this guide to replace them with your real LTS pricing, wholesale lab costs, and partner commission splits.

---

## Supported Commission Models

| `commissionModel` | Formula (Integer USD Cents) |
|---|---|
| `margin_split_pct` | `round((retailCents - wholesaleCents - stripeFeeCents) * (partnerSharePct / 100))` |
| `retail_pct` | `min(grossMarginCents, round(retailCents * (partnerSharePct / 100)))` |
| `flat_cents` | `min(grossMarginCents, flatCommissionCents)` |

> **Why integer cents?** Storing `$65.00` as `6500` eliminates JavaScript floating-point rounding drift and matches Stripe's native API format.

---

## JSON Import Schema

In the portal, open **Billing & Invoices → Rate Card & OneDrive Import → Import / Export JSON** and paste an array of package objects:

```json
[
  {
    "serviceId": "PANEL5",
    "laneId": "workplace",
    "displayName": "5-Panel Workplace Urine Screen",
    "description": "Non-DOT 5-panel Quest/LabCorp eCCF screen",
    "retailCents": 6500,
    "wholesaleCents": 3800,
    "defaultBillingMode": "monthly_net30",
    "commissionModel": "margin_split_pct",
    "partnerSharePct": 50,
    "flatCommissionCents": 0,
    "active": true,
    "isPlaceholder": false
  }
]
```

### Allowed `laneId` Values
- `workplace` — Employer & HR Drug Testing
- `dot_fmcsa` — DOT & FMCSA Testing (49 CFR Part 40)
- `court_probation` — Court & Probation
- `foster_adoption` — Foster & Adoption
- `personal_private` — Personal & Private Testing
- `background_checks` — Background Checks (FCRA)
- `breath_alcohol` — Breath Alcohol (BAT)

### Allowed `defaultBillingMode` Values
- `monthly_net30`
- `pay_per_profile`
- `contractor_pays`

---

## Where Data Is Stored (Privacy Split)

When you click **Validate & Write to Firestore**:
- Customer-visible fields (`serviceId`, `laneId`, `displayName`, `description`, `retailCents`, `defaultBillingMode`, `active`) are written to `/service_catalog/{serviceId}`.
- Sensitive pricing & split fields (`wholesaleCents`, `commissionModel`, `partnerSharePct`, `flatCommissionCents`) are written strictly to `/partner_rate_cards/{serviceId}`, which `firestore.rules` blocks from `customer` and `contractor` accounts.
