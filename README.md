# White-Label Screening Partner & Customer Billing Portal Template

A **Google AI Studio–ready** master template for launching dedicated **per-customer billing & ordering apps** and **white-label screening partner / distributor portals** connected to **ClearStar** (**ScreenMeNow**, **Aurora**, **WebCCF**) via a **Hub-and-Spoke Azure MCP Gateway** and **Stripe**.

---

## Why One App Per Customer / Partner / Distributor?

ClearStar Aurora supports **one master Stripe API key** per BOID. Rather than sharing credentials across tenants or forcing every operator into one complex multi-tenant monolith, this template gives you **one master GitHub repository** that spins up isolated AI Studio instances in two modes:

| Mode | `TENANT_MODE` | Who Uses It | Isolation & Billing Flow |
|---|---|---|---|
| **Dedicated Customer Billing App** | `customer` (`LOCKED_CUSTOMER_ID=SLLT_xxxxx`) | Existing paying employer / program customers (hosted for ease) | Hard-pinned on the server to one `SLLT_xxxxx`. One-click **Stripe Customer Portal** receipts/invoices, Monthly Net-30 & Pay-Per-Profile statements, 7-lane ScreenMeNow ordering, Aurora status, and WebCCF barcodes. |
| **White-Label Screening Partner / Distributor App** | `partner` (`DISTRIBUTOR_ID=DIST_xxxxx`) | White-label partners, distributors, and independent screening operators | Manages sub-customers under one `distributorId`. Tracks **Partner Profit Share & Commissions** reconciled from Aurora's single Stripe account via **Stripe Connect Separate Charges & Transfers**. |

---

## Architecture: Hub-and-Spoke Azure MCP Gateway + Single-Stripe-Key Attribution

```text
[ Per-Customer or Per-Partner AI Studio App ]
  ├── Firebase Auth + Least-Privilege Firestore Rules (strictly non-PII)
  ├── 7-Lane ScreenMeNow Launcher + Billing / Profit-Share UI
  └── Scoped AZURE_MCP_API_KEY (zero ClearStar or Stripe secrets in app)
            │
            ▼  HTTPS (Contract v2026-01)
[ Your Hub-and-Spoke Azure MCP Gateway + Azure Key Vault ]
  ├── Master ClearStar BOID + ScreenMeNow / Aurora / WebCCF Credentials
  ├── Master Stripe Secret Key (same single Stripe account used in Aurora)
  └── Reconciles (distributorId, customerId, 16-digit profileNumber)
        ├── Mints scoped Stripe Customer Portal sessions
        └── Triggers Stripe Connect Transfers (Separate Charges & Transfers)
```

### Security & Compliance Invariants
- **Strict Non-PII One-Way Check Valve (`src/server/checkValve.ts`):** Strips SSN, DOB, donor contact details, and raw lab/MRO medical results before data reaches the browser or Firestore.
- **Fail-Closed `403` Everywhere:** ScreenMeNow, Aurora, WebCCF, Stripe Customer Portal, and Azure Billing Reconciliation return HTTP `403` until Server Secrets are configured.
- **Wholesale & Margin Isolation (`firestore.rules`):** Customers only read `/service_catalog` and `/billing_statements`. Wholesale costs (`/partner_rate_cards`) and profit-share payouts (`/commission_ledger`) are strictly restricted to `admin` and `partner_admin` roles.
- **No Secrets in Public Repo:** `firebase-applet-config.json` ships as an empty placeholder so Google AI Studio provisions a fresh Firebase project cleanly on import.

---

## 7 Isolated Screening Lanes Included

Pre-wired in `src/config/serviceLanes.ts` and mapped to the configurable rate card in `src/config/billingRateCard.ts`:

1. **WORKPLACE** — Employer & HR Drug Testing (`PANEL5`, `PANEL10`)
2. **49 CFR PART 40** — DOT & FMCSA Testing (`DOT_5PANEL`)
3. **CHAIN OF CUSTODY** — Court & Probation (`COURT_10PANEL`)
4. **AGENCY READY** — Foster & Adoption (`FOSTER_PANEL`)
5. **100% PRIVATE** — Personal & Private Testing (`PRIVATE_PANEL`)
6. **FCRA ALIGNED** — Background Checks (`BG_STANDARD`)
7. **EVIDENTIAL BAT** — Breath Alcohol Testing (`BAT_EVIDENTIAL`)

---

## Documentation

- **[SETUP.md](./SETUP.md)** — Step-by-step Google AI Studio import, Firebase admin bootstrap, Server Secrets checklist, and copy-paste AI Studio first-run prompt.
- **[docs/AZURE_MCP_GATEWAY_CONTRACT.md](./docs/AZURE_MCP_GATEWAY_CONTRACT.md)** — Complete `v2026-01` HTTP/JSON API contract for building your Azure ClearStar MCP & Stripe Reconciliation Gateway.
- **[docs/BILLING_IMPORT_GUIDE.md](./docs/BILLING_IMPORT_GUIDE.md)** — How to replace the placeholder rate card with your OneDrive LTS billing schedule & commission rules.

---

## Local Development

```bash
npm install
cp .env.example .env
npm run dev
```

Verify types, production bundle, and Firestore security rules:

```bash
npm run lint
npm run build
npm run lint:rules
```
