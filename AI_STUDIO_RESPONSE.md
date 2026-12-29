# AI Studio Response — Simplifying Setup, Secrets & Azure MCP

You do **not** need all ~66 environment variables. `.env.example` previously dumped every advanced variable in one flat alphabetical list, which made setup look far harder than it actually is.

Below is the short version of what we actually need, how to make onboarding ask only for the bare minimum, and how we can package an **Azure MCP Gateway** right from this repo.

---

## 1. The Short Answer: You Only Need 2–3 Values to Start

Choose **one** of these two paths (you do **not** need both):

### Option A — Simplest Direct Access (No Azure Needed Yet)
Since your human users already have ClearStar Aurora credentials, the app already recognizes:

| Variable | What it is | Needed for |
|---|---|---|
| `CS_AURORA_USER` | Aurora username | Login to Aurora (and unlocks ScreenMeNow view) |
| `CS_AURORA_PASS` | Aurora password | Login to Aurora |
| `CS_BOID` | ClearStar Business Office ID (BOID) | Required by ClearStar SOAP `.asmx` calls |

> **Security note on raw human passwords:** Prefer an **Aurora Service Account** (`CS_AURORA_CLIENT_ID` + `CS_AURORA_CLIENT_SECRET`) when ready. Do **not** commit real usernames/passwords into GitHub, browser `localStorage`, or Firestore. Any prompt that collects credentials during onboarding should send them **server-side only** to Azure Key Vault (or runtime environment secrets), never store them in plaintext in the database.

---

### Option B — Azure MCP Gateway (Recommended Once Azure Is Ready)
Since everything already lives on Azure, **this is the cleanest long-term setup**. Every AI Studio portal instance only needs **2 values**:

| Variable | What it is |
|---|---|
| `AZURE_MCP_GATEWAY_URL` | Your HTTPS Azure endpoint (e.g. `https://lts-mcp-gateway.azurecontainerapps.io`) |
| `AZURE_MCP_API_KEY` | One scoped Bearer key for this portal instance |

Once those 2 values are set, **all** ClearStar, WebCCF, webhook, and Stripe secrets stay strictly inside **Azure Key Vault** — nobody ever has to paste ClearStar tokens, `CLEARSTAR_NOTIFY_TOKEN`, or Stripe keys into AI Studio or GitHub again.

---

## 2. What You Do NOT Need Right Now

You can leave all of these **blank** during initial setup:

- `CLEARSTAR_NOTIFY_TOKEN` / `CLEARSTAR_NOTIFICATION_URL` — only needed later for real-time webhook push notifications.
- `BOOTSTRAP_ADMIN_EMAIL` — optional; the first verified Google user can self-onboard directly inside the app via `SelfOnboardingCard`.
- `MCP_AUTH_TOKEN` / `MCP_SERVICE_ACCOUNTS_JSON` — only needed for external machine-to-machine callers hitting `/api/external-mcp/invoke`.
- `WEBCCF_*` — optional; WebCCF uses a separate login and already has a sidebar shortcut link to `https://www.medicalreviewoffice.com/`.
- `STRIPE_*` — optional; only needed when enabling Stripe Customer Portal links and Connect partner profit-share payouts.
- All `CS_SOAP_*_NS`, `CS_SOAP_*_PATH`, `*_TOKEN_PATH`, `*_TOKEN_AUTH_METHOD`, `SMN_SOAP_NS`, `WEBCCF_SOAP_NS` — built-in defaults already handle these.

---

## 3. Can We Build the Azure MCP File / Harness Right Here?

**Yes.** The repo already contains the MCP manifests, tool servers, and full HTTP contract:

- **MCP manifests:** `mcp/registry.mcp.json`, `mcp/aurora.mcp.json`, `mcp/screenmenow.mcp.json`, `mcp/webccf.mcp.json`
- **MCP server modules (`@modelcontextprotocol/sdk`):** `src/mcp/auroraServer.ts`, `src/mcp/screenmenowServer.ts`, `src/mcp/webccfServer.ts`
- **Gateway contract:** `docs/AZURE_MCP_GATEWAY_CONTRACT.md`
- **Client adapter (already wired in the app):** `src/server/gatewayClient.ts`

Whenever you want, we can generate a ready-to-deploy **`azure-mcp-gateway/`** folder right inside this repository containing:
1. A standalone Node/Express + `@modelcontextprotocol/sdk` server implementing the `/v1/aurora/*`, `/v1/screenmenow/*`, `/v1/webccf/*`, and `/v1/billing/*` contract (plus an MCP endpoint).
2. Azure Key Vault secret loading (`DefaultAzureCredential` / Managed Identity) so secrets never leave Azure.
3. A `Dockerfile` + GitHub Actions workflow (`deploy-azure-mcp.yml`) so pushing to GitHub deploys it straight to Azure Container Apps or Azure App Service.
4. Optional support for validating/forwarding a human user's Aurora login without hardcoding credentials in each portal instance.

---

## 4. What We Need From You Next (Fill This In or Reply)

Please share/confirm the items below (no real secret values inside GitHub or chat—just the **non-secret names/choices** unless entering them into AI Studio Secrets / Azure Key Vault):

### A. To get Admin Access working immediately
- [ ] **Connect Firebase in AI Studio** (populates `firebase-applet-config.json` automatically; turn on **Google Sign-In** in Firebase Auth).
- [ ] **Which ClearStar login method are you starting with?**
  - [ ] Aurora username + password (`CS_AURORA_USER`, `CS_AURORA_PASS`, `CS_BOID`)
  - [ ] Aurora Service Account OAuth (`CS_AURORA_CLIENT_ID`, `CS_AURORA_CLIENT_SECRET`)
- [ ] **ClearStar Environment:** Test (`https://testgateway.clearstar.net`) or Production (`https://gateway.clearstar.net`)?
- [ ] **Your Aurora `Customer ID` prefix & initial admin test `CustID`:** (e.g. `SLLT_10001`)
- [ ] **Your Distributor ID (optional):** (e.g. `DIST_...`)
- [ ] **Should we enforce a single admin email?** (Optional — only if you want `BOOTSTRAP_ADMIN_EMAIL` pinned instead of first-user self-onboarding.)

### B. To build the Azure MCP Gateway harness
- [ ] **Azure hosting choice:** Azure Container Apps / App Service / Azure Functions?
- [ ] **Azure Key Vault name (non-secret):** e.g. `kv-lts-prod` (we will map secret names inside code without embedding values).
- [ ] **Expected gateway hostname:** e.g. `https://<app>.azurecontainerapps.io` (must match `AZURE_MCP_ALLOWED_HOSTS`).
- [ ] **Which modules should the Azure MCP expose in v1?**
  - [ ] Aurora (customers, services, profiles, status)
  - [ ] ScreenMeNow (launch URL & email invites)
  - [ ] WebCCF / ClearMD (barcode & collection sites)
  - [ ] Stripe Billing Portal & profit-share reconciliation

### C. To make Onboarding & GitHub super simple for humans
- [ ] Do you want the **first-run onboarding screen** to stay focused on **just** Organization Name + Aurora Customer ID + the 2–3 connection fields (Aurora credentials **or** Azure MCP URL + API key), hiding every advanced/optional field?
- [ ] Where should we store real secrets so humans never touch `.env` files?
  - **Recommended:** **Azure Key Vault** (single source of truth) + **GitHub Actions Environments** only for deploy-time Azure auth (`AZURE_CREDENTIALS` via OIDC).
  - **Never commit** `.env` or real ClearStar/Stripe keys to GitHub.

---

## 5. How `.env.example` Was Updated

`/.env.example` has been reorganized into two clear parts so human users know immediately what matters:

1. **START HERE (Only 2–3 values needed)** — Option A (Direct Aurora) or Option B (Azure MCP Gateway).
2. **EVERYTHING ELSE (Optional — leave blank unless needed)** — grouped by Firebase, Branding, ScreenMeNow direct SOAP, WebCCF, Stripe, Webhooks, and advanced overrides.

---

*Note: No live secrets or API keys are stored in this file or in GitHub.*
