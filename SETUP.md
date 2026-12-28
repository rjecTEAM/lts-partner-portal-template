# Google AI Studio Import & Instance Setup Guide

Use this checklist every time you import or remix **`rjecTEAM/lts-partner-portal-template`** in Google AI Studio for a new **Customer Billing App** or **White-Label Screening Partner**.

---

## Step 1: Import from GitHub into Google AI Studio

1. Open Google AI Studio and import `https://github.com/rjecTEAM/lts-partner-portal-template` (or click **Remix** on your master copy inside AI Studio).
2. Enable **Firebase** in AI Studio so it auto-generates `firebase-applet-config.json` and deploys `firestore.rules`.
3. Enable **Google Sign-In** under Firebase Authentication.

---

## Step 2: Configure Server Secrets (Settings → Secrets)

### Required for Every Instance

| Secret / Env Var | Customer Billing App Example | White-Label Partner App Example |
|---|---|---|
| `TENANT_MODE` | `customer` | `partner` |
| `LOCKED_CUSTOMER_ID` | `SLLT_10001` *(hard-pins instance)* | *(leave blank)* |
| `DISTRIBUTOR_ID` | `DIST_DIRECT` *(or partner tag)* | `DIST_ACME01` |
| `BRAND_NAME` | `Acme Corp Billing & Screening` | `Apex Screening Partners` |
| `SUPPORT_PHONE` | `(866) 777-8667` | Partner support phone |
| `BOOTSTRAP_ADMIN_EMAIL` | `your-admin@domain.com` | `your-admin@domain.com` |

### Option A (Recommended): Hub-and-Spoke Azure MCP Gateway

Set **only** these two secrets so master ClearStar and Stripe secrets remain strictly inside Azure Key Vault:

| Secret | Value |
|---|---|
| `AZURE_MCP_GATEWAY_URL` | `https://your-gateway.azure-api.net` |
| `AZURE_MCP_API_KEY` | Scoped per-instance API key issued by your Azure gateway |
| `STRIPE_CONNECT_ACCOUNT_ID` | *(Partner mode only)* `acct_xxxxxxxx` for Stripe Connect Transfers |

### Option B (Fastest Direct Testing in AI Studio): ClearStar Service Account OAuth + Static Stripe Portal Link

If your Azure MCP Gateway is not deployed yet, leave `AZURE_MCP_GATEWAY_URL` blank and add these directly in **Google AI Studio → Settings → Secrets**:

- **Aurora OAuth Service Account** *(check "This is a service account" in ClearStar Aurora)*:
  - `CS_BOID` — Your ClearStar BOID
  - `CS_GATEWAY_BASE_URL` — `https://testgateway.clearstar.net` (sandbox) or `https://gateway.clearstar.net` (production)
  - `CS_AURORA_CLIENT_ID` — Service Account `ClientID`
  - `CS_AURORA_CLIENT_SECRET` — Service Account `Secret`
  - *(Optional)* `CS_AURORA_TOKEN_PATH` (default `/oauth/token`) or `CS_AURORA_TOKEN_AUTH_METHOD=basic` if ClearStar expects Basic-header token exchange.
  - Once set, click **Admin & Partners → Test Aurora OAuth** to confirm the Bearer token handshake immediately with zero PII exposed.
- **Stripe Customer Portal:** `STRIPE_CUSTOMER_PORTAL_URL` (`https://billing.stripe.com/p/login/...`)
- **ScreenMeNow:** `SMN_USER`, `SMN_PASS`, `SMN_DRY_RUN=true`
- **WebCCF:** `WEBCCF_CLIENT_ID`, `WEBCCF_CLIENT_SECRET`, `WEBCCF_SOAP_USER`, `WEBCCF_SOAP_PASS`

Any unconfigured system stays safely **Locked (`403`)**.

---

## Step 3: Bootstrap Your First Platform Admin in Firestore

Because this public repository never hardcodes a personal email in `firestore.rules`:

1. Sign in once through the portal using your verified Google account.
2. Open the Firebase Console → Firestore → `/users/{your-uid}` to copy your UID.
3. Create the presence document `/admins/{your-uid}` with fields:
   - `uid`: `"{your-uid}"` (string)
   - `grantedAt`: current Firestore Timestamp
4. Update `/users/{your-uid}` → set `role` to `"admin"` and `allowedMcps` to `["screenmenow", "aurora", "webccf"]`.
5. Reload the app — **Admin & Partners**, **Partner Profit Share**, and **Rate Card & OneDrive Import** are now unlocked.

---

## Step 4: Load Your Real Billing Rate Card

1. Open **Billing & Invoices → Rate Card & OneDrive Import**.
2. Replace the placeholder retail/wholesale/split rows inline, or paste a JSON array using **Import / Export JSON** (see [`docs/BILLING_IMPORT_GUIDE.md`](./docs/BILLING_IMPORT_GUIDE.md)).

---

## Copy-Paste Google AI Studio First-Run Prompt

When cloning this template for a specific customer or white-label partner inside Google AI Studio, paste and customize:

```text
Configure this portal instance for [CUSTOMER OR PARTNER NAME]:
1. Keep all non-PII check-valve guards (src/server/checkValve.ts), fail-closed 403 locks, and Firestore wholesale/commission isolation intact.
2. Do not hardcode any ClearStar, Azure, or Stripe secrets in source files — keep them strictly in Settings -> Secrets.
3. Verify the 7 screening lanes in src/config/serviceLanes.ts match our active ClearStar Service IDs and update brand copy/support hours in Settings -> Secrets (BRAND_NAME, BRAND_TAGLINE, SUPPORT_PHONE, TENANT_MODE, LOCKED_CUSTOMER_ID, DISTRIBUTOR_ID).
4. Keep SMN_DRY_RUN=true until we confirm our Azure MCP Gateway or ClearStar live credentials are verified.
```
