# White-Label Screening Partner & Customer Billing Portal Template

A **Google AI Studio–ready** master template for launching dedicated **per-customer billing & ordering apps** and **white-label screening partner / distributor portals** connected directly to **ClearStar Aurora**, **ScreenMeNow**, and **WebCCF / Medical Review Office** (with optional **Azure MCP Gateway** hub-and-spoke scaling) and **Stripe**.

---

## Three Isolated MCPs + Progressive Drill-Down Chain

Each ClearStar integration has its own TypeScript module, standalone `@modelcontextprotocol/sdk` server, and JSON manifest (`mcp/registry.mcp.json`):

| System | Manifest & Server | Official Protocol & Endpoints | Role in Progressive Chain |
|---|---|---|---|
| **1. Aurora (Read-Only)** | [`mcp/aurora.mcp.json`](./mcp/aurora.mcp.json) · `src/mcp/auroraServer.ts` | ClearStar SOAP `.asmx` (`CSGWService/service.asmx` `GetServices` & `GetServiceDetail`; `csgwprofile/profile.asmx` `GetProfileDetail` + `PassFailStatus` 0–3) + OAuth 2.0 Service Account | Loads live `sServiceNo` packages (`bIsPackage`, `sType`), field schemas (`iFieldID`, `sColumnName`, `DD:` options), and non-PII profile status/eligibility score |
| **2. ScreenMeNow** | [`mcp/screenmenow.mcp.json`](./mcp/screenmenow.mcp.json) · `src/mcp/screenmenowServer.ts` | ClearStar SOAP `.asmx` (`sendrequest.asmx` `SendRequestEmailWithNotification2`) + webhook `/api/webhooks/clearstar/notify` | Consumes `customerId` + `sServiceNo`, forwards applicant `firstname`/`lastname`/`email` + `notificationUrl` (never stored in Firestore), emits 16-digit `ProfileNumber` |
| **3. WebCCF / MRO** | [`mcp/webccf.mcp.json`](./mcp/webccf.mcp.json) · `src/mcp/webccfServer.ts` | OAuth 2.0 `ClientID` + `ClientSecret` on `https://www.medicalreviewoffice.com` (+ optional SOAP fallback) | Consumes `customerId` + 16-digit `ProfileNumber`, emits non-PII `RegistrationID` clinic barcode pass and expiry date |

---

## Customer View vs. Admin / Partner View

- **Dedicated Customer App (`TENANT_MODE=customer`, `LOCKED_CUSTOMER_ID=SLLT_xxxxx`):** Clean, plain-English HR and billing portal with zero developer jargon. One-click **Stripe Customer Portal** receipts/invoices, Monthly Net-30 & Pay-Per-Profile statements, 7-lane test ordering, eligibility status badges (`Eligible` / `Decisional` / `Not Eligible`), and a slide-over **Clinic Barcode Pass Drawer**.
- **White-Label Partner / Admin App (`TENANT_MODE=partner`, `DISTRIBUTOR_ID=DIST_xxxxx`):** Full progressive master-detail drill-down across sub-customers, live **Test Aurora / Test ScreenMeNow / Test WebCCF** connection diagnostics, ClearStar webhook setup card, **Rate Card & OneDrive JSON Import**, and **Partner Profit Share** reconciled from Aurora's single master Stripe account via **Stripe Connect Separate Charges & Transfers**.

---

## Security & Compliance Invariants

- **Strict Non-PII One-Way Check Valve (`src/server/checkValve.ts`):** Strips applicant names, emails, SSN, DOB, addresses, and raw lab/MRO medical results before data reaches the browser or Firestore.
- **Mandatory ClearStar `<ErrorStatus>` Verification (`src/server/clearstarSoap.ts`):** Every ClearStar SOAP response is validated for `<Code>0</Code>` before extracting payload data.
- **Fail-Closed `403` Everywhere:** Aurora, ScreenMeNow, WebCCF, ClearStar notifications, Stripe Customer Portal, and External MCP Service Accounts stay locked (`403`) until secrets are entered in **Google AI Studio → Settings → Secrets**.
- **Wholesale & Margin Isolation (`firestore.rules`):** Customers read only `/service_catalog` and `/billing_statements`. Wholesale costs (`/partner_rate_cards`) and profit-share payouts (`/commission_ledger`) are strictly locked to `admin` and `partner_admin`.

---

## Documentation

- **[SETUP.md](./SETUP.md)** — Step-by-step Google AI Studio import, exact `Settings → Secrets` checklist for Aurora, ScreenMeNow, and WebCCF, and Firebase admin bootstrap.
- **[mcp/registry.mcp.json](./mcp/registry.mcp.json)** — Machine-readable 7-step chain connecting Aurora, ScreenMeNow, ClearStar Webhooks, and WebCCF.
- **[docs/AZURE_MCP_GATEWAY_CONTRACT.md](./docs/AZURE_MCP_GATEWAY_CONTRACT.md)** — `v2026-01` HTTP/JSON API contract when upgrading to a centralized Azure MCP Hub.
- **[docs/BILLING_IMPORT_GUIDE.md](./docs/BILLING_IMPORT_GUIDE.md)** — How to import your real billing schedule & profit-share splits.
