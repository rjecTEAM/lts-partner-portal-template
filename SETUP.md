# Google AI Studio 2-Secret Self-Onboarding Guide

Each LTS Innovator, Distributor, or Customer gets their own portal from **`rjecTEAM/lts-partner-portal-template`** in under 2 minutes—**no manual Firebase Console admin editing required**.

---

## Step 1: Human Setup in ClearStar Aurora (Done Once by LTS)

1. Create the human user, Distributor, and Customer (`CustID`, e.g., `SLLT_10001`) inside ClearStar Aurora.
2. Create an Aurora Service Account (`[✓] This is a service account`) and share its **`ClientID`** and **`ClientSecret`** with the user.

---

## Step 2: Import in Google AI Studio & Enter 2 Secrets

1. Import `https://github.com/rjecTEAM/lts-partner-portal-template` into Google AI Studio (or click **Remix**).
2. Enable **Firebase** (auto-generates `firebase-applet-config.json` and deploys `firestore.rules`) and turn on **Google Sign-In**.
3. Open **Settings → Secrets** and add **only these 2 required secrets**:

| Secret | Value |
|---|---|
| `CS_AURORA_CLIENT_ID` | Your ClearStar Aurora Service Account `ClientID` |
| `CS_AURORA_CLIENT_SECRET` | Your ClearStar Aurora Service Account `Secret` |

*(Optional: set `CS_GATEWAY_BASE_URL=https://gateway.clearstar.net` for production—defaults to `https://testgateway.clearstar.net`; add `CS_BOID` and `CS_AURORA_USER`/`CS_AURORA_PASS` if also calling SOAP `.asmx` endpoints directly; add `STRIPE_CUSTOMER_PORTAL_URL` for one-click Stripe receipts.)*

---

## Step 3: Self-Onboard Inside the App (Done!)

1. Sign in with your verified Google account.
2. Complete the **1-screen First-Time Aurora Self-Onboarding Card**:
   - Choose **Distributor / Partner** or **Single Customer**.
   - Enter your Organization Name, Aurora Customer ID (`SLLT_xxxxx`), and optional Distributor tag.
   - Click **Complete Onboarding & Load Options**.
3. The app automatically claims first-owner workspace admin rights (`/workspace/owner` + `/admins/{uid}`), unlocks **Aurora** and **ScreenMeNow** options together, and loads your portal.

---

## WebCCF / Medical Review Office (On the Side)

WebCCF uses a separate username and does **not** block onboarding:
- Use the **WebCCF / MRO Portal ↗** shortcut in the left sidebar (opens `https://www.medicalreviewoffice.com` in a new tab).
- If you ever want inline barcode lookups later, optionally add `WEBCCF_CLIENT_ID` and `WEBCCF_CLIENT_SECRET` in **Settings → Secrets**.

---

## Optional Advanced Upgrades (Only When Needed)

- **Direct ScreenMeNow SOAP Email Invites (`SendRequestEmailWithNotification2`):** Add `CS_BOID`, `SMN_USER`, `SMN_PASS`, `SMN_SERVICE_URL`, `SMN_DRY_RUN=false`, and `CLEARSTAR_NOTIFY_TOKEN`.
- **Hub-and-Spoke Azure MCP Gateway:** Add `AZURE_MCP_GATEWAY_URL` + `AZURE_MCP_API_KEY` (+ `STRIPE_CONNECT_ACCOUNT_ID` for partner payouts) to centralize all ClearStar/Stripe secrets in Azure Key Vault.
