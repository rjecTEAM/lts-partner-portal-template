import crypto from 'node:crypto';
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
  requireFirebaseAuth,
} from './src/server/auth.ts';
import { FailClosedError, getSystemLockStatuses } from './src/mcp/errors.ts';
import { ScreenMeNowInviteSchema } from './src/mcp/screenmenow.ts';
import { AuroraLookupSchema } from './src/mcp/aurora.ts';
import { WebCcfBarcodeSchema } from './src/mcp/webccf.ts';
import {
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
    allowedHeaders: ['Content-Type', 'Authorization'],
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

// Lightweight health check (no secrets or PII)
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true, contractVersion: AZURE_GATEWAY_CONTRACT_VERSION });
});

// Public non-secret white-label instance metadata for branding and tenant mode
app.get('/api/instance-config', (_req: Request, res: Response) => {
  res.json(getInstanceConfigSnapshot());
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

  const snapshot: DiagnosticsSnapshot = {
    systems,
    upstreamTransport: getUpstreamTransport(),
    azureGatewayConfigured: isAzureGatewayConfigured(),
    azureGatewayHost,
    stripePortalConfigured:
      isAzureGatewayConfigured() || Boolean(process.env.STRIPE_CUSTOMER_PORTAL_URL?.trim()),
    stripeConnectConfigured: Boolean(process.env.STRIPE_CONNECT_ACCOUNT_ID?.trim()),
    sharedBoidConfigured: Boolean(process.env.CS_BOID?.trim()),
    externalMcpTokenConfigured: Boolean(process.env.MCP_AUTH_TOKEN?.trim()),
    tenantMode: getTenantMode(),
    lockedCustomerId: getLockedCustomerId(),
    distributorId: getDistributorId(),
    contractVersion: AZURE_GATEWAY_CONTRACT_VERSION,
    serverTimestamp: new Date().toISOString(),
  };

  res.json(snapshot);
});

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
      const requestedCustomerId =
        typeof rawBody.customerId === 'string' && rawBody.customerId.trim()
          ? rawBody.customerId.trim()
          : undefined;
      const scope = assertMcpPermission(req.authContext!, 'screenmenow', requestedCustomerId);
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

app.post('/api/mcp/aurora/status', requireFirebaseAuth, async (req: Request, res: Response) => {
  try {
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const requestedCustomerId =
      typeof rawBody.customerId === 'string' && rawBody.customerId.trim()
        ? rawBody.customerId.trim()
        : undefined;
    const scope = assertMcpPermission(req.authContext!, 'aurora', requestedCustomerId);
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
});

app.post('/api/mcp/webccf/barcode', requireFirebaseAuth, async (req: Request, res: Response) => {
  try {
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const requestedCustomerId =
      typeof rawBody.customerId === 'string' && rawBody.customerId.trim()
        ? rawBody.customerId.trim()
        : undefined;
    const scope = assertMcpPermission(req.authContext!, 'webccf', requestedCustomerId);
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

// Billing: Stripe Customer Portal session (Azure Key Vault minted or static portal magic link)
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

// Billing: Live Azure reconciliation (Aurora orders + Single-Stripe-Key charges + Stripe Connect Transfers)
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

// Optional external AI MCP endpoint — strictly fail-closed 403 unless MCP_AUTH_TOKEN is configured
const ExternalMcpSchema = z.discriminatedUnion('tool', [
  z.object({
    tool: z.literal('aurora_order_status'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX),
    profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
  }),
  z.object({
    tool: z.literal('webccf_barcode_lookup'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX),
    profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
  }),
]);

function verifyMcpBearerToken(authHeader: string | undefined): boolean {
  const configured = process.env.MCP_AUTH_TOKEN?.trim();
  if (!configured) return false;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const presented = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(presented, 'utf-8');
  const b = Buffer.from(configured, 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

app.post('/api/external-mcp/invoke', async (req: Request, res: Response) => {
  if (!verifyMcpBearerToken(req.headers.authorization)) {
    res.status(403).json({
      status: 403,
      code: 'MCP_PERMISSION_DENIED',
      error: 'External MCP endpoint is locked (403). Valid MCP_AUTH_TOKEN required.',
    });
    return;
  }

  try {
    const parsed = ExternalMcpSchema.parse(req.body);
    const lockedCustomer = getTenantMode() === 'customer' ? getLockedCustomerId() : '';
    if (lockedCustomer && parsed.customerId !== lockedCustomer) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_MISMATCH',
        error: `This instance is pinned to ${lockedCustomer}.`,
      });
    }

    if (parsed.tool === 'aurora_order_status') {
      const result = await dispatchAuroraOrderStatus({
        customerId: parsed.customerId,
        distributorId: getDistributorId(),
        profileNumber: parsed.profileNumber,
      });
      res.json(result);
      return;
    }

    const result = await dispatchWebCcfBarcode({
      customerId: parsed.customerId,
      distributorId: getDistributorId(),
      profileNumber: parsed.profileNumber,
    });
    res.json(result);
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
