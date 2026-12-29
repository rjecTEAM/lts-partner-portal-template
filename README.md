# White-Label Screening Partner & Customer Portal Template

A **Google AI Studio–ready** master template for per-distributor and per-customer drug testing & HR screening portals.

- **2 Secrets in AI Studio:** Each remixed portal only needs `AZURE_MCP_GATEWAY_URL` + `AZURE_MCP_API_KEY`.
- **1 Centralized Azure MCP Hub ([`azure/hubServer.ts`](./azure/hubServer.ts)):** Holds ClearStar **Aurora**, **ScreenMeNow**, **ClearMD / WebCCF**, and Stripe credentials once in Azure Key Vault and enforces per-partner / per-customer API key scoping + strict zero-PII Check Valve stripping.
- **Zero Secrets in GitHub:** All credentials live in Azure Secrets (hub) or Google AI Studio **Settings → Secrets** (spokes).

## Quick Links
- **[`SETUP.md`](./SETUP.md)** — 3-step Google AI Studio import (2 secrets only)
- **[`azure/README.md`](./azure/README.md)** — Deploy the minimal Azure MCP Hub (`azure/hubServer.ts` + `azure/Dockerfile`)
- **[`mcp/registry.mcp.json`](./mcp/registry.mcp.json)** — Machine-readable manifests for Aurora, ScreenMeNow, and ClearMD / WebCCF
- **[`docs/AZURE_MCP_GATEWAY_CONTRACT.md`](./docs/AZURE_MCP_GATEWAY_CONTRACT.md)** — `v2026-01` HTTP/JSON API contract
