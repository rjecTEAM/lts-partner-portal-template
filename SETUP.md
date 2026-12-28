# Google AI Studio Import & Direct ClearStar Setup Guide

Use this checklist every time you import or remix **`rjecTEAM/lts-partner-portal-template`** in Google AI Studio for a new **Customer Billing App** or **White-Label Screening Partner**.

---

## Step 1: Import from GitHub into Google AI Studio

1. Open Google AI Studio and import `https://github.com/rjecTEAM/lts-partner-portal-template` (or click **Remix** on your master copy inside AI Studio).
2. Enable **Firebase** in AI Studio so it auto-generates `firebase-applet-config.json` and deploys `firestore.rules`.
3. Enable **Google Sign-In** under Firebase Authentication.

---

## Step 2: Enter Secrets in Google AI Studio (`Settings → Secrets`)

### A. Instance Mode & White-Label Branding

| Secret / Env Var | Customer App Example | White-Label Partner Example |
|---|---|---|
| `TENANT_MODE` | `customer` | `partner` |
| `LOCKED_CUSTOMER_ID` | `SLLT_10001` *(hard-pins instance)* | *(leave blank)* |
| `DISTRIBUTOR_ID` | `DIST_DIRECT` | `DIST_ACME01` |
| `BRAND_NAME` | `Acme Corp Screening & Billing` | `Apex Screening Partners` |
| `SUPPORT_PHONE` | `(866) 777-8667` | Partner support phone |
| `BOOTSTRAP_ADMIN_EMAIL` | `your-admin@domain.com` | `your-admin@domain.com` |

### B. Direct ClearStar Connections (Aurora + ScreenMeNow + WebCCF)

Leave `AZURE_MCP_GATEWAY_URL` blank to connect Google AI Studio **directly** to all three ClearStar services:

1. **Shared ClearStar Business Owner ID**
   - `CS_BOID` — Your ClearStar Business Owner ID *(never commit to GitHub)*

2. **System 1 — ClearStar Aurora MCP** (`CSGWService/service.asmx` + `csgwprofile/profile.asmx`)
   - `CS_GATEWAY_BASE_URL` — `https://testgateway.clearstar.net` *(sandbox)* or `https://gateway.clearstar.net` *(production)*
   - **SOAP Gateway Credentials** *(for `GetServices`, `GetServiceDetail`, and `GetProfileDetail` + `PassFailStatus`)*:
     - `CS_AURORA_USER` — ClearStar Gateway Login
     - `CS_AURORA_PASS` — ClearStar Gateway Password
   - **OAuth 2.0 Service Account** *(when "This is a service account" is enabled in ClearStar Aurora)*:
     - `CS_AURORA_CLIENT_ID` — Aurora Service Account ClientID
     - `CS_AURORA_CLIENT_SECRET` — Aurora Service Account Secret
   - Verify immediately inside **Admin & Partners → Test Aurora**.

3. **System 2 — ClearStar ScreenMeNow MCP** (`SendRequestEmailWithNotification2`)
   - `SMN_SERVICE_URL` — `https://testbgc.screenmenow.com/services/sendrequest.asmx` *(test)* or `https://www.screenmenow.com/services/sendrequest.asmx` *(production)*
   - `SMN_USER` — ScreenMeNow Integration Login
   - `SMN_PASS` — ScreenMeNow Integration Password
   - `SMN_DRY_RUN` — Keep `true` for safe preview testing; set `false` when ready for live orders
   - `CLEARSTAR_NOTIFY_TOKEN` — Any random 24+ character secret token protecting `/api/webhooks/clearstar/notify`
   - Verify immediately inside **Admin & Partners → Test ScreenMeNow**.

4. **System 3 — WebCCF / Medical Review Office MCP** (`https://www.medicalreviewoffice.com`)
   - `WEBCCF_BASE_URL` — `https://www.medicalreviewoffice.com`
   - `WEBCCF_CLIENT_ID` — Medical Review Office OAuth ClientID
   - `WEBCCF_CLIENT_SECRET` — Medical Review Office OAuth ClientSecret
   - *(Optional)* `WEBCCF_SOAP_USER` + `WEBCCF_SOAP_PASS` only if your tenant also uses legacy SOAP `GetRegistrationBarcode`
   - Verify immediately inside **Admin & Partners → Test WebCCF**.

5. **Stripe Customer Portal**
   - `STRIPE_CUSTOMER_PORTAL_URL` — Your Stripe Customer Portal magic-link URL (`https://billing.stripe.com/p/login/...`)

### C. Optional Later Upgrade: Hub-and-Spoke Azure MCP Gateway

When you are ready to centralize all ClearStar & Stripe master keys in Azure Key Vault, simply set:
- `AZURE_MCP_GATEWAY_URL` (`https://your-gateway.azure-api.net`)
- `AZURE_MCP_API_KEY` *(per-instance scoped key)*
- `STRIPE_CONNECT_ACCOUNT_ID` *(partner payout account, e.g. `acct_xxxx`)*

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
