import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import 'dotenv/config';
import { z } from 'zod';
import {
  ALLOWED_SERVICE_LANES,
  AZURE_GATEWAY_CONTRACT_VERSION,
  CUSTOMER_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  SERVICE_ID_REGEX,
  type DiagnosticsSnapshot,
} from './src/shared/types.ts';
import {
  assertCustomerScope,
  assertMcpPermission,
  assertUnifiedMcpPermission,
  requireFirebaseAuth,
  requireHumanOrServiceAccountAuth,
} from './src/server/auth.ts';
import {
  assertServiceAccountPermission,
  getServiceAccountDiagnostics,
  verifyServiceAccountToken,
} from './src/server/serviceAccounts.ts';
import { FailClosedError, getSystemLockStatuses } from './src/mcp/errors.ts';
import { ScreenMeNowInviteSchema } from './src/mcp/screenmenow.ts';
import {
  AuroraListCustomersSchema,
  AuroraListProfilesSchema,
  AuroraListServicesSchema,
  AuroraLookupSchema,
  testDirectAuroraConnection,
} from './src/mcp/aurora.ts';
import { WebCcfBarcodeSchema } from './src/mcp/webccf.ts';
import {
  dispatchAuroraListCustomers,
  dispatchAuroraListProfiles,
  dispatchAuroraListServices,
  dispatchAuroraOrderStatus,
  dispatchBillingReconciliation,
  dispatchScreenMeNowInvite,
  dispatchScreenMeNowLaunchUrl,
  dispatchStripePortalSession,
  dispatchWebCcfBarcode,
} from './src/server/gatewayClient.ts';
import {
  getDistributorId,
  getInstanceConfigSnapshot,
  getLockedCustomerId,
  getTenantMode,
  getUpstreamTransport,
  isAzureGatewayConfigured,
} from './src/server/instanceConfig.ts';

const PORT = Number(process.env.PORT ?? 3000);
const isProduction = process.env.NODE_ENV === 'production';

function createAllowedOrigins(): Set<string> {
  const origins = new Set<string>([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);
  if (process.env.APP_URL) {
    try {
      origins.add(new URL(process.env.APP_URL).origin);
    } catch {
      // ignore invalid APP_URL
    }
  }
  return origins;
}

const allowedOrigins = createAllowedOrigins();

const app = express();
app.disable('x-powered-by');

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (allowedOrigins.has(origin)) return callback(null, true);
      try {
        const host = new URL(origin).hostname;
        if (host.endsWith('.run.app') || host.endsWith('.azurecontainerapps.io')) {
          return callback(null, true);
        }
      } catch {
        // reject malformed origins
      }
      return callback(null, false);
    },
    credentials: false,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-LTS-Service-Token'],
    methods: ['GET', 'POST', 'OPTIONS'],
  })
);

app.use(express.json({ limit: '64kb' }));

function sendErrorResponse(res: Response, err: unknown): void {
  if (err instanceof FailClosedError) {
    res.status(err.payload.status).json(err.payload);
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({
      status: 400,
      code: 'VALIDATION_FAILED',
      error: err.issues[0]?.message ?? 'Invalid request parameters.',
    });
    return;
  }
  res.status(502).json({
    status: 502,
    code: 'UPSTREAM_ERROR',
    error: 'Request could not be completed safely.',
  });
}

function optionalTrimmedString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

// Lightweight health check (no secrets or PII)
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true, contractVersion: AZURE_GATEWAY_CONTRACT_VERSION });
});

// Public non-secret white-label instance metadata for branding and tenant mode
app.get('/api/instance-config', (_req: Request, res: Response) => {
  res.json(getInstanceConfigSnapshot());
});

// Public non-secret Aurora MCP tool & drill-down manifest
app.get('/api/mcp/manifests/aurora', (_req: Request, res: Response) => {
  const manifestPath = path.resolve(process.cwd(), 'mcp', 'aurora.mcp.json');
  if (!fs.existsSync(manifestPath)) {
    res.status(404).json({ error: 'Aurora MCP manifest not found.' });
    return;
  }
  res.type('application/json').send(fs.readFileSync(manifestPath, 'utf-8'));
});

// Diagnostics: returns lock flags & transport mode only — never returns secret values
app.get('/api/mcp/diagnostics', requireFirebaseAuth, (req: Request, res: Response) => {
  const ctx = req.authContext!;
  const rawSystems = getSystemLockStatuses();
  const systems = ctx.isPartnerAdmin
    ? rawSystems
    : rawSystems.map((s) => ({
        ...s,
        missingEnvVars: s.configured ? [] : ['Server secret not configured'],
      }));

  let azureGatewayHost = '';
  if (process.env.AZURE_MCP_GATEWAY_URL?.trim()) {
    try {
      azureGatewayHost = new URL(process.env.AZURE_MCP_GATEWAY_URL.trim()).host;
    } catch {
      azureGatewayHost = 'invalid-url';
    }
  }

  const saDiag = getServiceAccountDiagnostics();

  const snapshot: DiagnosticsSnapshot = {
    systems,
    upstreamTransport: getUpstreamTransport(),
    azureGatewayConfigured: isAzureGatewayConfigured(),
    azureGatewayHost,
    stripePortalConfigured:
      isAzureGatewayConfigured() || Boolean(process.env.STRIPE_CUSTOMER_PORTAL_URL?.trim()),
    stripeConnectConfigured: Boolean(process.env.STRIPE_CONNECT_ACCOUNT_ID?.trim()),
    sharedBoidConfigured: Boolean(process.env.CS_BOID?.trim()),
    externalMcpTokenConfigured: saDiag.activeCount > 0,
    serviceAccountsConfiguredCount: saDiag.activeCount,
    tenantMode: getTenantMode(),
    lockedCustomerId: getLockedCustomerId(),
    distributorId: getDistributorId(),
    contractVersion: AZURE_GATEWAY_CONTRACT_VERSION,
    serverTimestamp: new Date().toISOString(),
  };

  res.json(snapshot);
});

// =====================================================================
// SYSTEM 1: AURORA READ-ONLY MCP (4-LEVEL PROGRESSIVE DRILL-DOWN)
// Accepts BOTH Firebase User Tokens and Scoped Service Account Tokens
// =====================================================================

// Safe zero-PII OAuth Service Account handshake check (Admin / Partner Admin only; never returns secrets or tokens)
app.post('/api/mcp/aurora/test-connection', requireFirebaseAuth, async (req: Request, res: Response) => {
  try {
    if (!req.authContext!.isPartnerAdmin) {
      throw new FailClosedError({
        status: 403,
        code: 'MCP_PERMISSION_DENIED',
        system: 'aurora',
        error: 'Admin or Partner Admin access is required to test upstream Aurora credentials.',
      });
    }
    if (isAzureGatewayConfigured()) {
      const host = new URL(process.env.AZURE_MCP_GATEWAY_URL!.trim()).host;
      res.json({
        ok: true,
        authMode: 'azure_gateway',
        gatewayHost: host,
        tokenEndpointPath: '/v1/aurora/*',
        boidConfigured: true,
        tokenAcquired: true,
        message: `Aurora is routed through Hub-and-Spoke Azure MCP Gateway (${host}).`,
        testedAt: new Date().toISOString(),
      });
      return;
    }
    const result = await testDirectAuroraConnection();
    res.json(result);
  } catch (err) {
    sendErrorResponse(res, err);
  }
});

// Level 1: Account / BOID / Distributor -> Customers
app.post(
  '/api/mcp/aurora/customers',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'aurora',
        tool: 'aurora_list_customers',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requestedDistributorId: optionalTrimmedString(rawBody.distributorId),
        requireCustomerId: false,
      });

      const parsed = AuroraListCustomersSchema.parse({
        distributorId: scope.distributorId || undefined,
        search: optionalTrimmedString(rawBody.search),
        limit: typeof rawBody.limit === 'number' ? rawBody.limit : 50,
      });

      const customers = await dispatchAuroraListCustomers({
        ...parsed,
        pinnedCustomerId: scope.pinnedCustomerId,
      });

      res.json({ customers, distributorId: scope.distributorId });
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

// Level 2a: Customer -> Active ClearStar Service Package IDs (feeds ScreenMeNow)
app.post(
  '/api/mcp/aurora/services',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'aurora',
        tool: 'aurora_list_services',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requestedDistributorId: optionalTrimmedString(rawBody.distributorId),
        requireCustomerId: true,
      });

      const parsed = AuroraListServicesSchema.parse({
        customerId: scope.customerId,
        distributorId: scope.distributorId || undefined,
      });

      const services = await dispatchAuroraListServices(parsed);
      res.json({ customerId: scope.customerId, services });
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

// Level 2b: Customer -> Paginated 16-Digit Profile # Summary List
app.post(
  '/api/mcp/aurora/profiles',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'aurora',
        tool: 'aurora_list_profiles',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requestedDistributorId: optionalTrimmedString(rawBody.distributorId),
        requireCustomerId: true,
      });

      const parsed = AuroraListProfilesSchema.parse({
        customerId: scope.customerId,
        distributorId: scope.distributorId || undefined,
        scope: rawBody.scope ?? 'active',
        limit: typeof rawBody.limit === 'number' ? rawBody.limit : 50,
      });

      const profiles = await dispatchAuroraListProfiles(parsed);
      res.json({ customerId: scope.customerId, scope: parsed.scope, profiles });
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

// Level 3: Single 16-Digit Profile # -> Sanitized Detail & Milestones
app.post(
  '/api/mcp/aurora/status',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'aurora',
        tool: 'aurora_get_profile_detail',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requestedDistributorId: optionalTrimmedString(rawBody.distributorId),
        requireCustomerId: true,
      });

      const parsed = AuroraLookupSchema.parse({
        profileNumber: rawBody.profileNumber,
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        scope: rawBody.scope,
      });
      const result = await dispatchAuroraOrderStatus(parsed);
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

// =====================================================================
// SYSTEM 2: SCREENMENOW MCP (CHECKOUT LAUNCH & CANDIDATE INVITES)
// =====================================================================

const LaunchUrlBodySchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
  serviceId: z.string().regex(SERVICE_ID_REGEX, 'Service ID contains invalid characters.'),
  laneId: z.enum(ALLOWED_SERVICE_LANES).default('workplace'),
});

app.post(
  '/api/mcp/screenmenow/launch-url',
  requireFirebaseAuth,
  async (req: Request, res: Response) => {
    try {
      const body = LaunchUrlBodySchema.parse(req.body);
      const scope = assertMcpPermission(req.authContext!, 'screenmenow', body.customerId);
      const result = await dispatchScreenMeNowLaunchUrl({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        serviceId: body.serviceId,
        laneId: body.laneId,
      });
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

app.post(
  '/api/mcp/screenmenow/invite',
  requireFirebaseAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertMcpPermission(
        req.authContext!,
        'screenmenow',
        optionalTrimmedString(rawBody.customerId)
      );
      const parsed = ScreenMeNowInviteSchema.parse({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        serviceId: rawBody.serviceId,
        laneId: rawBody.laneId ?? 'workplace',
        candidateEmail: rawBody.candidateEmail,
        candidateLabel: rawBody.candidateLabel,
      });
      const result = await dispatchScreenMeNowInvite(parsed);
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

// =====================================================================
// SYSTEM 3: WEBCCF / CLEARMD MCP (REGISTRATION BARCODE ONLY)
// =====================================================================

app.post('/api/mcp/webccf/barcode', requireFirebaseAuth, async (req: Request, res: Response) => {
  try {
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const scope = assertMcpPermission(
      req.authContext!,
      'webccf',
      optionalTrimmedString(rawBody.customerId)
    );
    const parsed = WebCcfBarcodeSchema.parse({
      profileNumber: rawBody.profileNumber,
      customerId: scope.customerId,
      distributorId: scope.distributorId,
    });
    const result = await dispatchWebCcfBarcode(parsed);
    res.json(result);
  } catch (err) {
    sendErrorResponse(res, err);
  }
});

// =====================================================================
// BILLING & STRIPE RECONCILIATION
// =====================================================================

const BillingPortalBodySchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
  returnUrl: z.string().url().max(300).optional(),
});

app.post(
  '/api/billing/portal-session',
  requireFirebaseAuth,
  async (req: Request, res: Response) => {
    try {
      const body = BillingPortalBodySchema.parse(req.body ?? {});
      const scope = assertCustomerScope(req.authContext!, body.customerId);
      if (!scope.customerId) {
        throw new FailClosedError({
          status: 403,
          code: 'TENANT_UNASSIGNED',
          system: 'billing',
          error: 'Select or assign a ClearStar Customer ID before opening the Stripe Billing Portal.',
        });
      }
      const result = await dispatchStripePortalSession({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        returnUrl: body.returnUrl,
      });
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

const BillingReconcileBodySchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
});

app.post(
  '/api/billing/reconcile',
  requireFirebaseAuth,
  async (req: Request, res: Response) => {
    try {
      const body = BillingReconcileBodySchema.parse(req.body ?? {});
      const ctx = req.authContext!;
      const scope = assertCustomerScope(ctx, body.customerId);
      const result = await dispatchBillingReconciliation({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        includeCommissions: ctx.isPartnerAdmin,
      });
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

// =====================================================================
// EXTERNAL SERVICE-ACCOUNT MCP INVOCATION (PER-CUSTOMER / PER-USER SCOPED)
// Strictly fail-closed 403 unless a valid scoped Service Account token is presented
// =====================================================================

const ExternalMcpSchema = z.discriminatedUnion('tool', [
  z.object({
    tool: z.literal('aurora_list_customers'),
    distributorId: z.string().optional(),
    search: z.string().trim().max(80).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  z.object({
    tool: z.literal('aurora_list_services'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
  }),
  z.object({
    tool: z.literal('aurora_list_profiles'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    scope: z.enum(['active', 'archived', 'all']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  z.object({
    tool: z.literal('aurora_get_profile_detail'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
    scope: z.enum(['active', 'archived', 'all']).optional(),
  }),
  z.object({
    tool: z.literal('aurora_order_status'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
    scope: z.enum(['active', 'archived', 'all']).optional(),
  }),
  z.object({
    tool: z.literal('webccf_barcode_lookup'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
  }),
]);

function extractServiceToken(req: Request): string | undefined {
  const custom = req.headers['x-lts-service-token'];
  if (typeof custom === 'string' && custom.trim()) return custom.trim();
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  return undefined;
}

app.post('/api/external-mcp/invoke', async (req: Request, res: Response) => {
  const serviceAccount = verifyServiceAccountToken(extractServiceToken(req));
  if (!serviceAccount) {
    res.status(403).json({
      status: 403,
      code: 'MCP_PERMISSION_DENIED',
      error:
        'External MCP endpoint is locked (403). Configure MCP_SERVICE_ACCOUNTS_JSON (or MCP_AUTH_TOKEN) and present a valid scoped Service Account token.',
    });
    return;
  }

  try {
    const parsed = ExternalMcpSchema.parse(req.body);

    if (parsed.tool === 'aurora_list_customers') {
      const scope = assertServiceAccountPermission({
        account: serviceAccount,
        system: 'aurora',
        tool: 'aurora_list_customers',
        requestedDistributorId: parsed.distributorId,
        requireCustomerId: false,
      });
      const pinned =
        serviceAccount.scopeType === 'customer' || serviceAccount.scopeType === 'user'
          ? scope.customerId
          : undefined;
      const customers = await dispatchAuroraListCustomers({
        distributorId: scope.distributorId,
        pinnedCustomerId: pinned,
        search: parsed.search,
        limit: parsed.limit ?? 50,
      });
      res.json({ serviceAccountId: serviceAccount.id, customers });
      return;
    }

    if (parsed.tool === 'aurora_list_services') {
      const scope = assertServiceAccountPermission({
        account: serviceAccount,
        system: 'aurora',
        tool: 'aurora_list_services',
        requestedCustomerId: parsed.customerId,
        requireCustomerId: true,
      });
      const services = await dispatchAuroraListServices({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
      });
      res.json({ serviceAccountId: serviceAccount.id, customerId: scope.customerId, services });
      return;
    }

    if (parsed.tool === 'aurora_list_profiles') {
      const scope = assertServiceAccountPermission({
        account: serviceAccount,
        system: 'aurora',
        tool: 'aurora_list_profiles',
        requestedCustomerId: parsed.customerId,
        requireCustomerId: true,
      });
      const profiles = await dispatchAuroraListProfiles({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        scope: parsed.scope ?? 'active',
        limit: parsed.limit ?? 50,
      });
      res.json({ serviceAccountId: serviceAccount.id, customerId: scope.customerId, profiles });
      return;
    }

    if (parsed.tool === 'aurora_get_profile_detail' || parsed.tool === 'aurora_order_status') {
      const scope = assertServiceAccountPermission({
        account: serviceAccount,
        system: 'aurora',
        tool: parsed.tool,
        requestedCustomerId: parsed.customerId,
        requireCustomerId: true,
      });
      const detail = await dispatchAuroraOrderStatus({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        profileNumber: parsed.profileNumber,
        scope: parsed.scope,
      });
      res.json({ serviceAccountId: serviceAccount.id, ...detail });
      return;
    }

    const scope = assertServiceAccountPermission({
      account: serviceAccount,
      system: 'webccf',
      tool: 'webccf_barcode_lookup',
      requestedCustomerId: parsed.customerId,
      requireCustomerId: true,
    });
    const barcode = await dispatchWebCcfBarcode({
      customerId: scope.customerId,
      distributorId: scope.distributorId,
      profileNumber: parsed.profileNumber,
    });
    res.json({ serviceAccountId: serviceAccount.id, ...barcode });
  } catch (err) {
    sendErrorResponse(res, err);
  }
});

async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req: Request, res: Response) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    const cfg = getInstanceConfigSnapshot();
    console.log(
      `${cfg.brandName} (${cfg.tenantMode} mode · transport=${cfg.upstreamTransport}) listening on http://localhost:${PORT}`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
