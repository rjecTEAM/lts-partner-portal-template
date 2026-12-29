import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import 'dotenv/config';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import {
  ALLOWED_SERVICE_LANES,
  AZURE_GATEWAY_CONTRACT_VERSION,
  CUSTOMER_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  SERVICE_ID_REGEX,
  type DiagnosticsSnapshot,
  type OrderStatus,
  type PassFailScore,
} from './src/shared/types.ts';
import {
  assertCustomerScope,
  assertMcpPermission,
  assertUnifiedMcpPermission,
  getOptionalAdminFirestore,
  requireFirebaseAuth,
  requireHumanOrServiceAccountAuth,
} from './src/server/auth.ts';
import {
  assertServiceAccountPermission,
  getServiceAccountDiagnostics,
  verifyServiceAccountToken,
} from './src/server/serviceAccounts.ts';
import { FailClosedError, getAuroraStatus, getSystemLockStatuses } from './src/mcp/errors.ts';
import {
  ScreenMeNowInviteSchema,
  testDirectScreenMeNowConnection,
} from './src/mcp/screenmenow.ts';
import {
  AuroraListCustomersSchema,
  AuroraListProfilesSchema,
  AuroraListServicesSchema,
  AuroraLookupSchema,
  AuroraServiceDetailSchema,
  testDirectAuroraConnection,
} from './src/mcp/aurora.ts';
import {
  WebCcfBarcodeSchema,
  WebCcfCollectionSitesSchema,
  testDirectWebCcfConnection,
} from './src/mcp/webccf.ts';
import {
  dispatchAuroraListCustomers,
  dispatchAuroraListProfiles,
  dispatchAuroraListServices,
  dispatchAuroraOrderStatus,
  dispatchAuroraServiceDetail,
  dispatchBillingReconciliation,
  dispatchScreenMeNowInvite,
  dispatchScreenMeNowLaunchUrl,
  dispatchStripePortalSession,
  dispatchWebCcfBarcode,
  dispatchWebCcfCollectionSites,
  pingAzureGateway,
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

// Bounded in-memory non-PII ring buffer of recent ClearStar status notifications
interface SanitizedWebhookEvent {
  profileNumber: string;
  customerId: string;
  status: OrderStatus;
  rawStatus: string;
  passFailScore?: PassFailScore;
  persistedToFirestore: boolean;
  receivedAt: string;
}
const recentClearStarNotifications: SanitizedWebhookEvent[] = [];

function recordWebhookEvent(event: SanitizedWebhookEvent): void {
  recentClearStarNotifications.unshift(event);
  if (recentClearStarNotifications.length > 200) {
    recentClearStarNotifications.length = 200;
  }
}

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

function serveMcpManifest(fileName: string, res: Response): void {
  const manifestPath = path.resolve(process.cwd(), 'mcp', fileName);
  if (!fs.existsSync(manifestPath)) {
    res.status(404).json({ error: `MCP manifest ${fileName} not found.` });
    return;
  }
  res.type('application/json').send(fs.readFileSync(manifestPath, 'utf-8'));
}

function timingSafeTokenMatch(expected: string, presented: string): boolean {
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf-8').digest();
  const presentedDigest = crypto.createHash('sha256').update(presented, 'utf-8').digest();
  return crypto.timingSafeEqual(expectedDigest, presentedDigest);
}

function getQueryParamCaseInsensitive(req: Request, names: string[]): string {
  const lowers = names.map((n) => n.toLowerCase());
  const sources: Array<Record<string, unknown>> = [
    (req.query ?? {}) as Record<string, unknown>,
    (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
  ];
  for (const src of sources) {
    for (const [k, v] of Object.entries(src)) {
      if (lowers.includes(k.toLowerCase())) {
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
      }
    }
  }
  return '';
}

function mapClearStarNotificationStatus(rawStatus: string): OrderStatus {
  const norm = rawStatus.trim().toLowerCase();
  if (norm === 'complete' || norm === 'completed') return 'completed';
  if (norm === 'cancelled' || norm === 'canceled') return 'cancelled';
  return 'in_progress';
}

// Lightweight health check (no secrets or PII)
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true, contractVersion: AZURE_GATEWAY_CONTRACT_VERSION });
});

// Public non-secret white-label instance metadata for branding and tenant mode
app.get('/api/instance-config', (_req: Request, res: Response) => {
  res.json(getInstanceConfigSnapshot());
});

// Public non-secret standalone MCP manifests + chain registry
app.get('/api/mcp/manifests/registry', (_req: Request, res: Response) =>
  serveMcpManifest('registry.mcp.json', res)
);
app.get('/api/mcp/manifests/aurora', (_req: Request, res: Response) =>
  serveMcpManifest('aurora.mcp.json', res)
);
app.get('/api/mcp/manifests/screenmenow', (_req: Request, res: Response) =>
  serveMcpManifest('screenmenow.mcp.json', res)
);
app.get('/api/mcp/manifests/webccf', (_req: Request, res: Response) =>
  serveMcpManifest('webccf.mcp.json', res)
);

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
    clearStarNotifyTokenConfigured: Boolean(process.env.CLEARSTAR_NOTIFY_TOKEN?.trim()),
    notificationWebhookPath: '/api/webhooks/clearstar/notify',
    tenantMode: getTenantMode(),
    lockedCustomerId: getLockedCustomerId(),
    distributorId: getDistributorId(),
    contractVersion: AZURE_GATEWAY_CONTRACT_VERSION,
    serverTimestamp: new Date().toISOString(),
  };

  res.json(snapshot);
});

// =====================================================================
// OFFICIAL CLEARSTAR REAL-TIME STATUS NOTIFICATION WEBHOOK
// ClearStar calls: GET/POST /api/webhooks/clearstar/notify?prof_no=...&custid=...&status=Complete&token=...
// =====================================================================

async function handleClearStarNotification(req: Request, res: Response): Promise<void> {
  const expectedToken = process.env.CLEARSTAR_NOTIFY_TOKEN?.trim() ?? '';
  if (!expectedToken) {
    res.status(403).json({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      error:
        'ClearStar notification webhook is locked (403). Set CLEARSTAR_NOTIFY_TOKEN in Settings -> Secrets.',
    });
    return;
  }

  const presentedToken =
    getQueryParamCaseInsensitive(req, ['token']) ||
    optionalTrimmedString(req.headers['x-clearstar-notify-token']) ||
    '';

  if (!presentedToken || !timingSafeTokenMatch(expectedToken, presentedToken)) {
    res.status(403).json({
      status: 403,
      code: 'MCP_PERMISSION_DENIED',
      error: 'Invalid ClearStar notification token (403).',
    });
    return;
  }

  const rawProfNo = getQueryParamCaseInsensitive(req, ['prof_no', 'profileNumber', 'sProfNo']).replace(
    /\D/g,
    ''
  );
  const rawCustId = getQueryParamCaseInsensitive(req, ['custid', 'customerId', 'sCustID']);
  const rawStatus = getQueryParamCaseInsensitive(req, ['status']) || 'In Progress';

  if (!PROFILE_NUMBER_REGEX.test(rawProfNo) || !CUSTOMER_ID_REGEX.test(rawCustId)) {
    res.status(400).json({
      status: 400,
      code: 'VALIDATION_FAILED',
      error: 'Expected valid 16-digit prof_no and PREFIX_xxxxx custid query parameters.',
    });
    return;
  }

  const lockedCustomer = getTenantMode() === 'customer' ? getLockedCustomerId() : '';
  if (lockedCustomer && rawCustId !== lockedCustomer) {
    res.status(403).json({
      status: 403,
      code: 'TENANT_MISMATCH',
      error: `Notification rejected: instance is pinned to ${lockedCustomer}.`,
    });
    return;
  }

  const mappedStatus = mapClearStarNotificationStatus(rawStatus);
  let passFailScore: PassFailScore | undefined;
  let stage = `ClearStar notification: ${rawStatus.slice(0, 40)}`;
  let serviceId = 'standard';

  // Official ClearStar HRIS workflow: when status transitions to Complete, call GetProfileDetail for PassFailStatus
  if (mappedStatus === 'completed' && getAuroraStatus().configured) {
    try {
      const detail = await dispatchAuroraOrderStatus({
        profileNumber: rawProfNo,
        customerId: rawCustId,
        distributorId: getDistributorId(),
      });
      passFailScore = detail.passFailScore;
      stage = detail.stage || stage;
      serviceId = detail.serviceId || serviceId;
    } catch {
      // Non-blocking: still acknowledge ClearStar webhook cleanly
    }
  }

  let persistedToFirestore = false;
  const adminDb = getOptionalAdminFirestore();
  if (adminDb) {
    try {
      const docId = `AURORA_${rawProfNo}`;
      const ref = adminDb.collection('order_pointers').doc(docId);
      const snap = await ref.get();
      if (snap.exists) {
        await ref.update({
          status: mappedStatus,
          ...(passFailScore ? { passFailScore } : {}),
          stage: stage.slice(0, 80),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        await ref.set({
          docId,
          customerId: rawCustId,
          distributorId: getDistributorId(),
          profileNumber: rawProfNo,
          serviceId,
          laneId: 'workplace',
          provider: 'aurora',
          status: mappedStatus,
          ...(passFailScore ? { passFailScore } : {}),
          stage: stage.slice(0, 80),
          registrationId: '',
          dryRun: false,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      persistedToFirestore = true;
    } catch {
      persistedToFirestore = false;
    }
  }

  const event: SanitizedWebhookEvent = {
    profileNumber: rawProfNo,
    customerId: rawCustId,
    status: mappedStatus,
    rawStatus: rawStatus.slice(0, 40),
    ...(passFailScore ? { passFailScore } : {}),
    persistedToFirestore,
    receivedAt: new Date().toISOString(),
  };
  recordWebhookEvent(event);

  res.json({ ok: true, ...event });
}

app.get('/api/webhooks/clearstar/notify', (req: Request, res: Response) => {
  void handleClearStarNotification(req, res);
});
app.post('/api/webhooks/clearstar/notify', (req: Request, res: Response) => {
  void handleClearStarNotification(req, res);
});

app.get('/api/webhooks/clearstar/recent', requireFirebaseAuth, (req: Request, res: Response) => {
  const ctx = req.authContext!;
  if (!ctx.isPartnerAdmin) {
    res.status(403).json({
      status: 403,
      code: 'MCP_PERMISSION_DENIED',
      error: 'Admin or Partner Admin access is required to inspect webhook notifications.',
    });
    return;
  }
  const lockedCustomer = getTenantMode() === 'customer' ? getLockedCustomerId() : '';
  const events = lockedCustomer
    ? recentClearStarNotifications.filter((e) => e.customerId === lockedCustomer)
    : recentClearStarNotifications.slice(0, 25);
  res.json({ events });
});

// =====================================================================
// SYSTEM 1: AURORA READ-ONLY MCP (PROGRESSIVE DRILL-DOWN)
// Accepts BOTH Firebase User Tokens and Scoped Service Account Tokens
// =====================================================================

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
      const ping = await pingAzureGateway();
      res.json({
        ok: ping.ok && ping.systems?.aurora !== false,
        authMode: 'azure_gateway',
        gatewayHost: ping.host,
        serviceAsmxPath: '/v1/aurora/services',
        profileAsmxPath: '/v1/aurora/status',
        tokenEndpointPath: '/v1/health',
        boidConfigured: ping.systems?.aurora !== false,
        soapWsdlReachable: ping.ok,
        tokenAcquired: ping.ok,
        upstreamStatus: ping.upstreamStatus,
        message: ping.message,
        testedAt: ping.testedAt,
      });
      return;
    }
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const sampleCustomerId = optionalTrimmedString(rawBody.customerId);
    const result = await testDirectAuroraConnection(sampleCustomerId);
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

// Level 2a: Customer -> ClearStar GetServices (sServiceNo, bIsPackage, sType, PkgSvc)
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

// Level 2a Schema: Customer + sServiceNo -> ClearStar GetServiceDetail (iFieldID, sColumnName, DD: options)
app.post(
  '/api/mcp/aurora/service-detail',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'aurora',
        tool: 'aurora_get_service_detail',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requestedDistributorId: optionalTrimmedString(rawBody.distributorId),
        requireCustomerId: true,
      });

      const parsed = AuroraServiceDetailSchema.parse({
        customerId: scope.customerId,
        serviceId: rawBody.serviceId,
        distributorId: scope.distributorId || undefined,
      });

      const detail = await dispatchAuroraServiceDetail(parsed);
      res.json(detail);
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

// Level 3: Single 16-Digit Profile # -> ClearStar GetProfileDetail (Status, PassFailStatus 0-3, Milestones)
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
// SYSTEM 2: SCREENMENOW MCP (SendRequestEmailWithNotification2 & CHECKOUT)
// =====================================================================

app.post(
  '/api/mcp/screenmenow/test-connection',
  requireFirebaseAuth,
  async (req: Request, res: Response) => {
    try {
      if (!req.authContext!.isPartnerAdmin) {
        throw new FailClosedError({
          status: 403,
          code: 'MCP_PERMISSION_DENIED',
          system: 'screenmenow',
          error: 'Admin or Partner Admin access is required to test ScreenMeNow connectivity.',
        });
      }
      if (isAzureGatewayConfigured()) {
        const ping = await pingAzureGateway();
        res.json({
          ok: ping.ok && ping.systems?.screenmenow !== false,
          serviceHost: ping.host,
          servicePath: '/v1/screenmenow/invite',
          dryRun: (process.env.SMN_DRY_RUN ?? 'false').toLowerCase() === 'true',
          boidConfigured: ping.systems?.screenmenow !== false,
          wsdlReachable: ping.ok,
          notificationUrlConfigured: Boolean(process.env.CLEARSTAR_NOTIFY_TOKEN?.trim()),
          message: ping.message,
          testedAt: ping.testedAt,
        });
        return;
      }
      const result = await testDirectScreenMeNowConnection();
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

const LaunchUrlBodySchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
  serviceId: z.string().regex(SERVICE_ID_REGEX, 'Service ID contains invalid characters.'),
  laneId: z.enum(ALLOWED_SERVICE_LANES).default('workplace'),
});

app.post(
  '/api/mcp/screenmenow/launch-url',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const body = LaunchUrlBodySchema.parse(req.body);
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'screenmenow',
        tool: 'screenmenow_build_launch_url',
        requestedCustomerId: body.customerId,
        requireCustomerId: true,
      });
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
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'screenmenow',
        tool: 'screenmenow_send_invite',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requireCustomerId: true,
      });
      const parsed = ScreenMeNowInviteSchema.parse({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        serviceId: rawBody.serviceId,
        laneId: rawBody.laneId ?? 'workplace',
        firstName: rawBody.firstName,
        lastName: rawBody.lastName,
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
// SYSTEM 3: WEBCCF / MEDICAL REVIEW OFFICE MCP (REGISTRATION BARCODE ONLY)
// =====================================================================

app.post(
  '/api/mcp/webccf/test-connection',
  requireFirebaseAuth,
  async (req: Request, res: Response) => {
    try {
      if (!req.authContext!.isPartnerAdmin) {
        throw new FailClosedError({
          status: 403,
          code: 'MCP_PERMISSION_DENIED',
          system: 'webccf',
          error: 'Admin or Partner Admin access is required to test WebCCF OAuth connectivity.',
        });
      }
      if (isAzureGatewayConfigured()) {
        const ping = await pingAzureGateway();
        res.json({
          ok: ping.ok && ping.systems?.webccf !== false,
          authMode: 'azure_gateway',
          baseHost: ping.host,
          tokenEndpointPath: '/v1/health',
          tokenAcquired: ping.ok,
          upstreamStatus: ping.upstreamStatus,
          message: ping.message,
          testedAt: ping.testedAt,
        });
        return;
      }
      const result = await testDirectWebCcfConnection();
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

app.post(
  '/api/mcp/webccf/barcode',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'webccf',
        tool: 'webccf_barcode_lookup',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requireCustomerId: true,
      });
      const parsed = WebCcfBarcodeSchema.parse({
        profileNumber: rawBody.profileNumber,
        registrationId: optionalTrimmedString(rawBody.registrationId),
        customerId: scope.customerId,
        distributorId: scope.distributorId,
      });
      const result = await dispatchWebCcfBarcode(parsed);
      res.json(result);
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

app.post(
  '/api/mcp/webccf/collection-sites',
  requireHumanOrServiceAccountAuth,
  async (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const scope = assertUnifiedMcpPermission({
        req,
        system: 'webccf',
        tool: 'webccf_collection_sites',
        requestedCustomerId: optionalTrimmedString(rawBody.customerId),
        requireCustomerId: true,
      });
      const parsed = WebCcfCollectionSitesSchema.parse({
        customerId: scope.customerId,
        registrationId: rawBody.registrationId,
        zipcode: rawBody.zipcode,
        distance:
          rawBody.distance === undefined || rawBody.distance === null || rawBody.distance === ''
            ? undefined
            : Number(rawBody.distance),
      });
      const sites = await dispatchWebCcfCollectionSites(parsed);
      res.json({ customerId: scope.customerId, registrationId: parsed.registrationId, sites });
    } catch (err) {
      sendErrorResponse(res, err);
    }
  }
);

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
    tool: z.literal('aurora_get_service_detail'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    serviceId: z.string().regex(SERVICE_ID_REGEX),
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
    tool: z.literal('screenmenow_build_launch_url'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    serviceId: z.string().regex(SERVICE_ID_REGEX),
    laneId: z.enum(ALLOWED_SERVICE_LANES).optional(),
  }),
  z.object({
    tool: z.literal('screenmenow_send_invite'),
    customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    serviceId: z.string().regex(SERVICE_ID_REGEX),
    laneId: z.enum(ALLOWED_SERVICE_LANES).optional(),
    firstName: z.string().trim().min(1).max(60),
    lastName: z.string().trim().min(1).max(60),
    candidateEmail: z.string().email().max(254),
    candidateLabel: z.string().trim().min(1).max(80).optional(),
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

    if (parsed.tool === 'aurora_get_service_detail') {
      const scope = assertServiceAccountPermission({
        account: serviceAccount,
        system: 'aurora',
        tool: 'aurora_get_service_detail',
        requestedCustomerId: parsed.customerId,
        requireCustomerId: true,
      });
      const detail = await dispatchAuroraServiceDetail({
        customerId: scope.customerId,
        serviceId: parsed.serviceId,
        distributorId: scope.distributorId,
      });
      res.json({ serviceAccountId: serviceAccount.id, ...detail });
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

    if (parsed.tool === 'screenmenow_build_launch_url') {
      const scope = assertServiceAccountPermission({
        account: serviceAccount,
        system: 'screenmenow',
        tool: 'screenmenow_build_launch_url',
        requestedCustomerId: parsed.customerId,
        requireCustomerId: true,
      });
      const result = await dispatchScreenMeNowLaunchUrl({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        serviceId: parsed.serviceId,
        laneId: parsed.laneId ?? 'workplace',
      });
      res.json({ serviceAccountId: serviceAccount.id, ...result });
      return;
    }

    if (parsed.tool === 'screenmenow_send_invite') {
      const scope = assertServiceAccountPermission({
        account: serviceAccount,
        system: 'screenmenow',
        tool: 'screenmenow_send_invite',
        requestedCustomerId: parsed.customerId,
        requireCustomerId: true,
      });
      const result = await dispatchScreenMeNowInvite({
        customerId: scope.customerId,
        distributorId: scope.distributorId,
        serviceId: parsed.serviceId,
        laneId: parsed.laneId ?? 'workplace',
        firstName: parsed.firstName,
        lastName: parsed.lastName,
        candidateEmail: parsed.candidateEmail,
        candidateLabel: parsed.candidateLabel,
      });
      res.json({ serviceAccountId: serviceAccount.id, ...result });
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
