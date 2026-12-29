# Google AI Studio Setup (2 Secrets Only)

Every AI Studio portal connects to your **Azure MCP Hub** using just **2 secrets** — zero ClearStar or Stripe credentials live inside GitHub or individual AI Studio copies.

## 1. Deploy Your Azure MCP Hub Once
See **[`azure/README.md`](./azure/README.md)** to deploy [`azure/hubServer.ts`](./azure/hubServer.ts) to **Azure Container Apps** (or App Service) with your ClearStar & ClearMD secrets stored once in **Azure Key Vault / Container App Secrets**.

## 2. Import Into Google AI Studio & Enter 2 Secrets
1. Import `https://github.com/rjecTEAM/lts-partner-portal-template` into Google AI Studio (or click **Remix**).
2. Enable **Firebase** and **Google Sign-In**.
3. Open **Settings → Secrets** and add **only**:

| Secret | Value |
|---|---|
| `AZURE_MCP_GATEWAY_URL` | Your Azure MCP Hub HTTPS URL (e.g., `https://lts-mcp-hub.<region>.azurecontainerapps.io`) |
| `AZURE_MCP_API_KEY` | Scoped partner or customer Bearer key issued by your Azure Hub |

## 3. Claim Workspace Inside the App
Sign in with Google and complete the 1-screen **Self-Onboarding** card (Company Name + Aurora Customer ID). **Aurora, ScreenMeNow, and ClearMD/WebCCF** unlock together automatically.

---

### Optional: Direct ClearStar Mode (No Azure Hub)
If you want a standalone AI Studio instance without Azure, leave the 2 Azure secrets blank and add `CS_AURORA_USER`, `CS_AURORA_PASS`, and `CS_BOID` in **Settings → Secrets** (plus optional `WEBCCF_CLIENT_ID` + `WEBCCF_CLIENT_SECRET`).
