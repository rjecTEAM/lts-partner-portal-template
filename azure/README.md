# Minimal Azure MCP Hub (Deploy Once → 2 Secrets per AI Studio App)

Deploy [`hubServer.ts`](./hubServer.ts) once to **Azure Container Apps** (or Azure App Service). It holds your ClearStar & ClearMD secrets centrally in Azure so every Google AI Studio portal only needs **`AZURE_MCP_GATEWAY_URL`** and **`AZURE_MCP_API_KEY`**.

## 1. Deploy to Azure Container Apps
From the repository root:
```bash
az containerapp up \
  --name lts-mcp-hub \
  --resource-group rg-lts-mcp \
  --location eastus \
  --source . \
  --dockerfile azure/Dockerfile \
  --target-port 8080 \
  --ingress external
```

## 2. Set Secrets Once in Azure (Key Vault / Container App Secrets)
Never commit these to GitHub — add them in **Azure Portal → Container App → Secrets & Environment Variables**:

| Azure Secret | Purpose |
|---|---|
| `AZURE_HUB_API_KEY` | Bearer key you hand to AI Studio (`AZURE_MCP_API_KEY`) *(or use `MCP_SERVICE_ACCOUNTS_JSON` for per-partner/per-customer scoped keys)* |
| `CS_AURORA_USER` | ClearStar Gateway login (unlocks Aurora + ScreenMeNow) |
| `CS_AURORA_PASS` | ClearStar Gateway password |
| `CS_BOID` | ClearStar Business Owner ID |
| `WEBCCF_CLIENT_ID` | *(Optional)* ClearMD Production/Sandbox OAuth `client_id` |
| `WEBCCF_CLIENT_SECRET` | *(Optional)* ClearMD Production/Sandbox OAuth `client_secret` |
| `STRIPE_CUSTOMER_PORTAL_URL` | *(Optional)* Stripe Customer Portal link |

## 3. Ping Your Hub & Paste 2 Secrets Into AI Studio
```bash
curl -H "Authorization: Bearer <YOUR_AZURE_HUB_API_KEY>" \
  https://<your-app>.azurecontainerapps.io/v1/health
```
Then enter ONLY `AZURE_MCP_GATEWAY_URL` + `AZURE_MCP_API_KEY` in Google AI Studio **Settings → Secrets**.
