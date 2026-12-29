# Hub-and-Spoke Azure MCP Gateway Contract (`v2026-01`)

This document specifies the HTTP/JSON contract consumed by [`src/server/gatewayClient.ts`](../src/server/gatewayClient.ts).
Hosting this gateway on **Azure** (Azure API Management + Azure Functions or Azure Container Apps + Azure Key Vault) allows every customer and white-label partner AI Studio instance to operate **without ever holding master ClearStar or Stripe secrets**.

---

## 1. Security & Attribution Headers

Every request sent from an AI Studio portal instance includes:

| Header | Required | Description |
|---|---|---|
| `Authorization` | Yes | `Bearer <AZURE_MCP_API_KEY>` — scoped per customer or partner instance |
| `Content-Type` | Yes | `application/json` |
| `X-LTS-Contract-Version` | Yes | `2026-01` |
| `X-LTS-Tenant-Mode` | Yes | `customer` or `partner` |
| `X-LTS-Customer-Id` | Yes | ClearStar Customer ID (e.g., `SLLT_10001`) |
| `X-LTS-Distributor-Id` | Optional | Partner / Distributor attribution tag (e.g., `DIST_ACME01`) |
| `X-LTS-Idempotency-Key` | Yes | UUID v4 per request |

### Server-Side Enforcement Rules on Azure
1. **Validate Key Scope:** Map `AZURE_MCP_API_KEY` to an allowed `distributorId` and/or pinned `customerId` allowlist in Azure Key Vault / Cosmos / SQL. Reject mismatches with HTTP `403`.
2. **Never Leak PII:** Strip donor SSN, DOB, phone, address, email, and lab/MRO medical results before returning responses. (The AI Studio server also enforces its own defense-in-depth Check Valve.)
3. **Single Stripe Key in Aurora:** Store LTS's master ClearStar credentials (`CS_BOID`, `SMN_*`, `CS_AURORA_*`, `WEBCCF_*`) and LTS's single master `STRIPE_SECRET_KEY` strictly in Azure Key Vault.

---

## 2. Required Endpoints

### `POST /v1/screenmenow/launch-url`
Builds a validated ScreenMeNow checkout URL scoped to `(customerId, distributorId, serviceId)`.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01",
  "serviceId": "PANEL5",
  "laneId": "workplace"
}
```

**Response (`200 OK`):**
```json
{
  "launchUrl": "https://www.screenmenow.com/login.aspx?c=SLLT_10001&s=PANEL5&ref=DIST_ACME01",
  "dryRun": false
}
```

---

### `POST /v1/screenmenow/invite`
Submits ClearStar's official ScreenMeNow `SendRequestEmailWithNotification2` SOAP call using master credentials from Azure Key Vault and returns a strictly non-PII response.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01",
  "serviceId": "PANEL5",
  "laneId": "workplace",
  "firstName": "Jordan",
  "lastName": "Taylor",
  "candidateEmail": "applicant@example.com",
  "candidateLabel": "Region 4 onboarding"
}
```

**Response (`200 OK`):**
```json
{
  "requestId": "SMN-8F3A19C2",
  "profileNumber": "1234567890123456",
  "serviceId": "PANEL5",
  "laneId": "workplace",
  "launchUrl": "https://www.screenmenow.com/login.aspx?c=SLLT_10001&s=PANEL5",
  "status": "invite_sent",
  "stage": "Live invite sent — 16-digit Profile # issued",
  "dryRun": false
}
```

---

### `POST /v1/aurora/customers` *(Level 1 — Account / BOID / Distributor → Customers)*
Lists non-PII ClearStar customer accounts scoped to the caller's BOID and `distributorId`.

**Request:**
```json
{
  "distributorId": "DIST_ACME01",
  "search": "",
  "limit": 50
}
```

**Response (`200 OK`):**
```json
{
  "customers": [
    {
      "customerId": "SLLT_10001",
      "distributorId": "DIST_ACME01",
      "name": "Acme Logistics LLC",
      "billingMode": "monthly_net30",
      "defaultServiceId": "PANEL5",
      "active": true
    }
  ]
}
```

---

### `POST /v1/aurora/services` *(Level 2a — ClearStar `GetServices`)*
Calls `CSGWService/service.asmx` → `GetServices` and returns configured ClearStar `sServiceNo` packages/services (`bIsPackage`, `sType`, `PkgSvc`) to auto-fill ScreenMeNow.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01"
}
```

**Response (`200 OK`):**
```json
{
  "services": [
    {
      "customerId": "SLLT_10001",
      "serviceId": "PANEL5",
      "displayName": "5-Panel Workplace Urine Screen",
      "laneId": "workplace",
      "isPackage": true,
      "serviceType": "S",
      "includedServices": [],
      "active": true
    }
  ]
}
```

---

### `POST /v1/aurora/service-detail` *(Level 2a Schema — ClearStar `GetServiceDetail`)*
Calls `CSGWService/service.asmx` → `GetServiceDetail` for `sType = N/L` services to return `iFieldID`, `sColumnName`, `bRequired`, and parsed `DD:` dropdown choices.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "serviceId": "EMP_VERIFY",
  "distributorId": "DIST_ACME01"
}
```

**Response (`200 OK`):**
```json
{
  "customerId": "SLLT_10001",
  "serviceId": "EMP_VERIFY",
  "recommendedMapping": "sOrderFieldsXML",
  "fields": [
    {
      "fieldId": "235884",
      "columnName": "",
      "label": "Employment Type",
      "required": true,
      "dropdownOptions": ["Current Employer", "Former Employer", "Unemployed", "Student", "Other"],
      "mappingMode": "order_fields_xml_only"
    }
  ]
}
```

---

### `POST /v1/aurora/profiles` *(Level 2b — Customer → 16-Digit Profile # List)*
Lists non-PII 16-digit Profile # summary rows so users click to drill down without manually typing 16 digits.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01",
  "scope": "active",
  "limit": 50
}
```

**Response (`200 OK`):**
```json
{
  "profiles": [
    {
      "profileNumber": "1234567890123456",
      "customerId": "SLLT_10001",
      "distributorId": "DIST_ACME01",
      "serviceId": "PANEL5",
      "status": "in_progress",
      "passFailScore": "no_score",
      "stage": "Specimen received at lab",
      "dryRun": false,
      "updatedAt": "2026-12-28T19:40:00Z"
    }
  ]
}
```

---

### `POST /v1/aurora/status` *(Level 3 — ClearStar `GetProfileDetail` + `PassFailStatus`)*
Calls `csgwprofile/profile.asmx` → `GetProfileDetail` (read-only). Maps official `PassFailStatus` (`0=no_score`, `1=eligible`, `2=decisional`, `3=not_eligible`) and strips all donor PII and raw medical/lab results.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01",
  "profileNumber": "1234567890123456",
  "scope": "active"
}
```

**Response (`200 OK`):**
```json
{
  "profileNumber": "1234567890123456",
  "serviceId": "PANEL5",
  "status": "completed",
  "passFailScore": "eligible",
  "stage": "Verified via ClearStar GetProfileDetail",
  "milestones": [
    { "label": "Order Created", "status": "completed", "updatedAt": "2026-12-28T18:00:00Z" },
    { "label": "Clinic Collection", "status": "completed", "updatedAt": "2026-12-28T19:40:00Z" }
  ],
  "dryRun": false
}
```

---

### `POST /v1/webccf/barcode`
Fetches the WebCCF / Medical Review Office (`https://www.medicalreviewoffice.com`) `RegistrationID` clinic barcode only.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01",
  "profileNumber": "1234567890123456"
}
```

**Response (`200 OK`):**
```json
{
  "profileNumber": "1234567890123456",
  "registrationId": "WCCF-99812044",
  "status": "pending_collection",
  "stage": "Registration barcode active",
  "expiresAt": "2027-01-15T23:59:59Z",
  "dryRun": false
}
```

---

### `POST /v1/billing/portal-session`
Mints a short-lived **Stripe Billing Portal** session URL for the customer using LTS's single master Stripe key stored in Azure Key Vault.

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01",
  "returnUrl": "https://portal.example.run.app/"
}
```

**Response (`200 OK`):**
```json
{
  "portalUrl": "https://billing.stripe.com/p/session/live_xxxxxxxx",
  "expiresAt": "2026-12-28T20:15:00Z"
}
```

---

### `POST /v1/billing/reconcile`
Reconciles settled Aurora charges and Monthly Net-30 Stripe Invoices against `(distributorId, customerId, 16-digit profileNumber)`.

When `includeCommissions: true` (sent only for verified `admin` / `partner_admin` callers), Azure also returns Stripe Connect Transfer payout records (**Separate Charges & Transfers**).

**Request:**
```json
{
  "customerId": "SLLT_10001",
  "distributorId": "DIST_ACME01",
  "includeCommissions": true
}
```

**Response (`200 OK`):**
```json
{
  "syncedAt": "2026-12-28T19:45:00Z",
  "statements": [
    {
      "docId": "PROF_1234567890123456",
      "customerId": "SLLT_10001",
      "distributorId": "DIST_ACME01",
      "profileNumber": "1234567890123456",
      "serviceId": "PANEL5",
      "laneId": "workplace",
      "billingMode": "pay_per_profile",
      "retailCents": 6500,
      "stripeInvoiceId": "",
      "stripePaymentIntentId": "pi_3QxExample123",
      "reconciliationStatus": "settled_aurora",
      "dryRun": false,
      "updatedAt": "2026-12-28T19:40:00Z"
    }
  ],
  "commissions": [
    {
      "docId": "PROF_1234567890123456",
      "distributorId": "DIST_ACME01",
      "customerId": "SLLT_10001",
      "profileNumber": "1234567890123456",
      "serviceId": "PANEL5",
      "laneId": "workplace",
      "billingMode": "pay_per_profile",
      "retailCents": 6500,
      "wholesaleCents": 3800,
      "stripeFeeCents": 219,
      "partnerNetCents": 1241,
      "ltsNetCents": 5040,
      "stripePaymentIntentId": "pi_3QxExample123",
      "stripeInvoiceId": "",
      "stripeTransferId": "tr_1QxPartnerSplit99",
      "payoutStatus": "transferred",
      "dryRun": false,
      "updatedAt": "2026-12-28T19:44:00Z"
    }
  ]
}
```

---

## 3. Single-Stripe-Key Profit-Share Workflow on Azure

1. Customer or applicant completes checkout in ScreenMeNow (charged on LTS's single Aurora Stripe account) OR pays a Monthly Net-30 Stripe Invoice.
2. Azure webhook (`payment_intent.succeeded` / `invoice.paid`) matches the order's `customerId` + `16-digit profileNumber` + `distributorId` against your LTS rate card.
3. Azure calculates the net split in integer cents (`retailCents - wholesaleCents - actualStripeFeeCents`) and calls Stripe Connect `POST /v1/transfers` with `destination = partner.stripeConnectAccountId` and `transfer_group = profileNumber`.
4. The AI Studio portal displays the reconciled `stripeTransferId` and `payoutStatus` inside **Billing & Invoices → Partner Profit Share** (strictly hidden from end customers).
