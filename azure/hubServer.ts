import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import {
  AZURE_GATEWAY_CONTRACT_VERSION,
  CUSTOMER_ID_REGEX,
  SERVICE_ID_REGEX,
  type McpId,
} from '../src/shared/types.ts';
import {
  FailClosedError,
  getAuroraStatus,
  getScreenMeNowStatus,
  getWebCcfStatus,
} from '../src/mcp/errors.ts';
import {
  AuroraListCustomersSchema,
  AuroraListProfilesSchema,
  AuroraListServicesSchema,
  AuroraLookupSchema,
  AuroraServiceDetailSchema,
  getDirectAuroraOrderStatus,
  getDirectAuroraServiceDetail,
  listDirectAuroraCustomers,
  listDirectAuroraProfiles,
  listDirectAuroraServices,
} from '../src/mcp/aurora.ts';
import {
  ScreenMeNowInviteSchema,
  buildScreenMeNowLaunchUrl,
  sendDirectScreenMeNowInvite,
} from '../src/mcp/screenmenow.ts';
import {
  WebCcfBarcodeSchema,
  WebCcfCollectionSitesSchema,
  lookupDirectWebCcfBarcode,
  lookupDirectWebCcfCollectionSites,
} from '../src/mcp/webccf.ts';
import {
  assertServiceAccountPermission,
  verifyServiceAccountToken,
  type McpToolName,
  type VerifiedServiceAccount,
} from '../src/server/serviceAccounts.ts';
import { validateAllowlistedHttpsUrl } from '../src/server/xmlSafe.ts';

/**
 * Minimal Hub-and-Spoke Azure MCP Gateway (`v2026-01`).
 * Holds ClearStar (Aurora, ScreenMeNow, ClearMD/WebCCF) & Stripe credentials centrally in Azure
 * so every Google AI Studio portal only needs 2 secrets:
 *   AZURE_MCP_GATEWAY_URL + AZURE_MCP_API_KEY
 */

interface HubRequest extends Request {
  hubAccount?: VerifiedServiceAccount;
  hubMasterKey?: boolean;
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearer(req: Request): string {
  const header = req.headers.authorization ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m?.[1]?.trim() ?? '';
}

function requireHubAuth(req: HubRequest, res: Response, next: NextFunction): void {
  const token = extractBearer(req);
  if (!token) {
    res.status(401).json({
      error: 'Missing Authorization: Bearer <AZURE_MCP_API_KEY> header.',
      code: 'UNAUTHENTICATED',
    });
    return;
  }

  // 1. Prefer scoped per-partner / per-customer service accounts (MCP_SERVICE_ACCOUNTS_JSON)
  const account = verifyServiceAccountToken(token);
  if (account) {
    req.hubAccount = account;
    next();
    return;
  }

  // 2. Simple single-key mode (AZURE_HUB_API_KEY) for fast single-hub bootstrap
  const masterKey = process.env.AZURE_HUB_API_KEY?.trim() ?? '';
  if (masterKey && timingSafeMatch(token, masterKey)) {
    req.hubMasterKey = true;
    next();
    return;
  }

  res.status(403).json({
    error: 'Invalid or unauthorized Azure MCP Hub API key (403).',
    code: 'MCP_PERMISSION_DENIED',
  });
}

function resolveScope(
  req: HubRequest,
  system: McpId,
  tool: McpToolName,
  requireCustomerId = true
): { customerId: string; distributorId: string } {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reqCust =
    (typeof body.customerId === 'string' && body.customerId.trim()) ||
    String(req.headers['x-lts-customer-id'] ?? '').trim();
  const reqDist =
    (typeof body.distributorId === 'string' && body.distributorId.trim()) ||
    String(req.headers['x-lts-distributor-id'] ?? '').trim();

  if (req.hubAccount) {
    return assertServiceAccountPermission({
      account: req.hubAccount,
      system,
      tool,
      requestedCustomerId: reqCust || undefined,
      requestedDistributorId: reqDist || undefined,
      requireCustomerId,
    });
  }

  if (requireCustomerId && !CUSTOMER_ID_REGEX.test(reqCust)) {
    throw new FailClosedError({
      status: 400,
      code: 'VALIDATION_FAILED',
      system,
      error: 'Valid ClearStar Customer ID (e.g., SLLT_10001) is required.',
    });
  }
  return { customerId: reqCust, distributorId: reqDist };
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof FailClosedError) {
    res.status(err.payload.status).json(err.payload);
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: err.issues[0]?.message || 'Request validation failed.',
      code: 'VALIDATION_FAILED',
    });
    return;
  }
  res.status(502).json({
    error: err instanceof Error ? err.message : 'Azure MCP Hub upstream error.',
    code: 'UPSTREAM_ERROR',
  });
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Unauthenticated Azure Container Apps / App Service liveness probe
app.get('/health', (_req, res) => {
  res.json({ ok: true, contractVersion: AZURE_GATEWAY_CONTRACT_VERSION });
});

// Authenticated live ping used by AI Studio "Test Connection"
app.get('/v1/health', requireHubAuth, (_req, res) => {
  res.json({
    ok: true,
    contractVersion: AZURE_GATEWAY_CONTRACT_VERSION,
    systems: {
      aurora: getAuroraStatus().configured,
      screenmenow: getScreenMeNowStatus().configured,
      webccf: getWebCcfStatus().configured,
    },
    testedAt: new Date().toISOString(),
  });
});

// Serve the MCP registry manifest directly from Azure for discovery
app.get('/v1/mcp/registry', requireHubAuth, (_req, res) => {
  const regPath = path.resolve(process.cwd(), 'mcp', 'registry.mcp.json');
  const data = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
  res.json(data);
});

// --- 1. Aurora (Read-Only) ---
app.post('/v1/aurora/customers', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'aurora', 'aurora_list_customers', false);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = AuroraListCustomersSchema.parse({
      distributorId: scope.distributorId,
      search: typeof body.search === 'string' ? body.search : undefined,
      limit: typeof body.limit === 'number' ? body.limit : undefined,
    });
    const customers = await listDirectAuroraCustomers(parsed);
    const filtered = scope.customerId
      ? customers.filter((c) => c.customerId === scope.customerId)
      : customers;
    res.json({ customers: filtered });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/v1/aurora/services', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'aurora', 'aurora_list_services', true);
    const parsed = AuroraListServicesSchema.parse({
      customerId: scope.customerId,
      distributorId: scope.distributorId,
    });
    const services = await listDirectAuroraServices(parsed);
    res.json({ services });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/v1/aurora/service-detail', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'aurora', 'aurora_service_detail', true);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = AuroraServiceDetailSchema.parse({
      customerId: scope.customerId,
      serviceId: body.serviceId,
      distributorId: scope.distributorId,
    });
    const detail = await getDirectAuroraServiceDetail(parsed);
    res.json(detail);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/v1/aurora/profiles', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'aurora', 'aurora_list_profiles', true);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = AuroraListProfilesSchema.parse({
      customerId: scope.customerId,
      distributorId: scope.distributorId,
      scope: body.scope === 'archived' ? 'archived' : 'active',
      limit: typeof body.limit === 'number' ? body.limit : undefined,
    });
    const profiles = await listDirectAuroraProfiles(parsed);
    res.json({ profiles });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/v1/aurora/status', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'aurora', 'aurora_order_status', true);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = AuroraLookupSchema.parse({
      customerId: scope.customerId,
      distributorId: scope.distributorId,
      profileNumber: body.profileNumber,
      scope: body.scope === 'archived' ? 'archived' : 'active',
    });
    const status = await getDirectAuroraOrderStatus(parsed);
    res.json(status);
  } catch (err) {
    sendError(res, err);
  }
});

// --- 2. ScreenMeNow ---
app.post('/v1/screenmenow/launch-url', requireHubAuth, (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'screenmenow', 'screenmenow_build_launch_url', true);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const serviceId = typeof body.serviceId === 'string' ? body.serviceId.trim() : '';
    if (!SERVICE_ID_REGEX.test(serviceId)) {
      throw new FailClosedError({
        status: 400,
        code: 'VALIDATION_FAILED',
        system: 'screenmenow',
        error: 'Valid ClearStar serviceId is required.',
      });
    }
    const launchUrl = buildScreenMeNowLaunchUrl(scope.customerId, serviceId, scope.distributorId);
    const dryRun = (process.env.SMN_DRY_RUN ?? 'true').toLowerCase() !== 'false';
    res.json({ launchUrl, dryRun });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/v1/screenmenow/invite', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'screenmenow', 'screenmenow_send_invite', true);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = ScreenMeNowInviteSchema.parse({
      ...body,
      customerId: scope.customerId,
      distributorId: scope.distributorId,
    });
    const result = await sendDirectScreenMeNowInvite(parsed);
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

// --- 3. ClearMD / WebCCF (Read-Only) ---
app.post('/v1/webccf/barcode', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'webccf', 'webccf_barcode_lookup', true);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = WebCcfBarcodeSchema.parse({
      customerId: scope.customerId,
      distributorId: scope.distributorId,
      profileNumber: body.profileNumber,
      registrationId: typeof body.registrationId === 'string' ? body.registrationId.trim() : undefined,
    });
    const result = await lookupDirectWebCcfBarcode(parsed);
    res.json(result);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/v1/webccf/collection-sites', requireHubAuth, async (req: HubRequest, res) => {
  try {
    const scope = resolveScope(req, 'webccf', 'webccf_collection_sites', true);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = WebCcfCollectionSitesSchema.parse({
      customerId: scope.customerId,
      registrationId: body.registrationId,
      zipcode: body.zipcode,
      distance:
        body.distance === undefined || body.distance === null || body.distance === ''
          ? undefined
          : Number(body.distance),
    });
    const sites = await lookupDirectWebCcfCollectionSites(parsed);
    res.json({ sites });
  } catch (err) {
    sendError(res, err);
  }
});

// --- 4. Billing (Stripe Customer Portal Link) ---
app.post('/v1/billing/portal-session', requireHubAuth, (req: HubRequest, res) => {
  try {
    const portalUrl = process.env.STRIPE_CUSTOMER_PORTAL_URL?.trim() ?? '';
    if (!portalUrl) {
      throw new FailClosedError({
        status: 403,
        code: 'SYSTEM_UNCONFIGURED',
        system: 'billing',
        error: 'Configure STRIPE_CUSTOMER_PORTAL_URL in Azure secrets to enable billing portal links.',
      });
    }
    const validated = validateAllowlistedHttpsUrl(portalUrl, ['stripe.com'], 'Stripe Customer Portal');
    res.json({ portalUrl: validated.toString() });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/v1/billing/reconcile', requireHubAuth, (_req, res) => {
  res.status(403).json({
    error: 'Connect your Stripe + Aurora reconciliation job in Azure to enable /v1/billing/reconcile.',
    code: 'SYSTEM_UNCONFIGURED',
    system: 'billing',
  });
});

const port = Number(process.env.PORT || 8080);
app.listen(port, '0.0.0.0', () => {
  console.log(`Azure MCP Hub listening on port ${port} (contract ${AZURE_GATEWAY_CONTRACT_VERSION})`);
});
