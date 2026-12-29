import { z } from 'zod';
import {
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  SERVICE_ID_REGEX,
  type SanitizedAuroraCustomer,
  type SanitizedAuroraProfileSummary,
  type SanitizedAuroraServiceDetail,
  type SanitizedAuroraServicePackage,
  type SanitizedOrderStatus,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from './errors.ts';
import {
  sanitizeAuroraCustomer,
  sanitizeAuroraProfileSummary,
  sanitizeAuroraServiceFieldDefinition,
  sanitizeAuroraServicePackage,
  sanitizeOrderStatus,
} from '../server/checkValve.ts';
import {
  discoverClearStarWsdl,
  invokeClearStarSoap,
  localXmlName,
} from '../server/clearstarSoap.ts';
import { parseSafeXml, validateAllowlistedHttpsUrl } from '../server/xmlSafe.ts';

export const AuroraListCustomersSchema = z.object({
  distributorId: z.string().regex(DISTRIBUTOR_ID_REGEX).optional().or(z.literal('')),
  search: z.string().trim().max(80).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const AuroraListServicesSchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z.string().regex(DISTRIBUTOR_ID_REGEX).optional().or(z.literal('')),
});

export const AuroraServiceDetailSchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  serviceId: z.string().regex(SERVICE_ID_REGEX, 'Service ID contains invalid characters.'),
  distributorId: z.string().regex(DISTRIBUTOR_ID_REGEX).optional().or(z.literal('')),
});

export const AuroraListProfilesSchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z.string().regex(DISTRIBUTOR_ID_REGEX).optional().or(z.literal('')),
  scope: z.enum(['active', 'archived', 'all']).default('active'),
  limit: z.number().int().min(1).max(100).default(50),
});

export const AuroraLookupSchema = z.object({
  profileNumber: z.string().regex(PROFILE_NUMBER_REGEX, 'Profile # must be exactly 16 digits.'),
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z.string().regex(DISTRIBUTOR_ID_REGEX).optional().or(z.literal('')),
  scope: z.enum(['active', 'archived', 'all']).optional(),
});

export type AuroraListCustomersInput = z.infer<typeof AuroraListCustomersSchema>;
export type AuroraListServicesInput = z.infer<typeof AuroraListServicesSchema>;
export type AuroraServiceDetailInput = z.infer<typeof AuroraServiceDetailSchema>;
export type AuroraListProfilesInput = z.infer<typeof AuroraListProfilesSchema>;
export type AuroraLookupInput = z.infer<typeof AuroraLookupSchema>;

export interface AuroraConnectionTestResult {
  ok: boolean;
  authMode:
    | 'soap_and_oauth'
    | 'soap_gateway'
    | 'oauth_client_credentials'
    | 'azure_gateway'
    | 'unconfigured';
  gatewayHost: string;
  serviceAsmxPath: string;
  profileAsmxPath: string;
  tokenEndpointPath: string;
  boidConfigured: boolean;
  soapWsdlReachable: boolean;
  tokenAcquired: boolean;
  servicesCount?: number;
  expiresInSeconds?: number;
  upstreamStatus?: number;
  message: string;
  testedAt: string;
}

// Short-lived in-memory OAuth access token cache (never persisted to disk or Firestore)
let cachedOAuthToken: {
  cacheKey: string;
  accessToken: string;
  expiresAtMs: number;
  expiresInSeconds: number;
} | null = null;

function findFieldDeep(obj: unknown, candidates: string[]): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const lowers = candidates.map((c) => c.toLowerCase());
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    const cleanKey = localXmlName(key).toLowerCase();
    if (lowers.includes(cleanKey)) {
      if (typeof val === 'string' || typeof val === 'number') {
        const s = String(val).trim();
        if (s !== '') return s;
      }
    }
    if (val && typeof val === 'object') {
      const nested = findFieldDeep(val, candidates);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function findArrayDeep(obj: unknown, candidates: string[]): Array<Record<string, unknown>> {
  if (Array.isArray(obj)) {
    return obj.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (!obj || typeof obj !== 'object') return [];
  const lowers = candidates.map((c) => c.toLowerCase());
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    const cleanKey = localXmlName(key).toLowerCase();
    if (lowers.includes(cleanKey)) {
      if (Array.isArray(val)) {
        return val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
      }
      if (val && typeof val === 'object') {
        return [val as Record<string, unknown>];
      }
    }
    if (val && typeof val === 'object') {
      const nested = findArrayDeep(val, candidates);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

function sanitizeGatewayPath(envKey: string, fallbackPath: string): string {
  const candidate = process.env[envKey]?.trim();
  if (candidate && candidate.startsWith('/') && !candidate.includes('..') && candidate.length <= 160) {
    return candidate;
  }
  return fallbackPath;
}

function getAuroraGatewayBaseUrl(): URL {
  return validateAllowlistedHttpsUrl(
    process.env.CS_GATEWAY_BASE_URL?.trim() || 'https://testgateway.clearstar.net',
    ['clearstar.net'],
    'ClearStar'
  );
}

/**
 * Official ClearStar Service Gateway endpoint:
 * - Test:       https://testgateway.clearstar.net/CSGWService/service.asmx
 * - Production: https://gateway.clearstar.net/CSGWService/service.asmx
 */
function getClearStarServiceAsmxUrl(baseUrl: URL): string {
  const path = sanitizeGatewayPath('CS_SOAP_SERVICE_PATH', '/CSGWService/service.asmx');
  return new URL(path, baseUrl).toString();
}

/**
 * Official ClearStar Profile Gateway endpoint:
 * - Test:       https://testgateway.clearstar.net/csgwprofile/profile.asmx
 * - Production: https://gateway.clearstar.net/csgwprofile/profile.asmx
 */
function getClearStarProfileAsmxUrl(baseUrl: URL): string {
  const path = sanitizeGatewayPath('CS_SOAP_PROFILE_PATH', '/csgwprofile/profile.asmx');
  return new URL(path, baseUrl).toString();
}

function getAuroraOAuthTokenUrl(baseUrl: URL): URL {
  const fullOverride = process.env.CS_AURORA_TOKEN_URL?.trim();
  if (fullOverride) {
    return validateAllowlistedHttpsUrl(fullOverride, ['clearstar.net'], 'ClearStar OAuth');
  }
  const tokenPath = sanitizeGatewayPath('CS_AURORA_TOKEN_PATH', '/oauth/token');
  return new URL(tokenPath, baseUrl);
}

function hasSoapCredentials(): boolean {
  return Boolean(process.env.CS_AURORA_USER?.trim() && process.env.CS_AURORA_PASS?.trim());
}

function hasOAuthCredentials(): boolean {
  return Boolean(
    process.env.CS_AURORA_CLIENT_ID?.trim() && process.env.CS_AURORA_CLIENT_SECRET?.trim()
  );
}

function shouldUseSoapTransport(): boolean {
  const forced = (process.env.CS_AURORA_TRANSPORT ?? 'auto').trim().toLowerCase();
  if (forced === 'soap') return true;
  if (forced === 'rest') return false;
  return hasSoapCredentials();
}

function resolveSoapCredentials(): { username: string; password: string; boid: string } {
  const username = process.env.CS_AURORA_USER?.trim() ?? '';
  const password = process.env.CS_AURORA_PASS?.trim() ?? '';
  const boid = process.env.CS_BOID?.trim() ?? '';
  if (!username || !password) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system: 'aurora',
      missingEnvVars: ['CS_AURORA_USER', 'CS_AURORA_PASS', 'CS_BOID'],
      error:
        'ClearStar SOAP Gateway requires CS_AURORA_USER, CS_AURORA_PASS, and CS_BOID in Settings -> Secrets.',
    });
  }
  if (!boid) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system: 'aurora',
      missingEnvVars: ['CS_BOID'],
      error: 'ClearStar SOAP Gateway requires Business Owner ID (CS_BOID) on every request.',
    });
  }
  return { username, password, boid };
}

/**
 * Exchanges ClearStar Aurora Service Account OAuth Credentials
 * (CS_AURORA_CLIENT_ID + CS_AURORA_CLIENT_SECRET) for a short-lived Bearer token.
 */
async function acquireAuroraOAuthToken(
  baseUrl: URL,
  forceRefresh = false
): Promise<{ accessToken: string; expiresInSeconds: number; tokenUrl: URL }> {
  const clientId = process.env.CS_AURORA_CLIENT_ID?.trim() ?? '';
  const clientSecret = process.env.CS_AURORA_CLIENT_SECRET?.trim() ?? '';
  const scope = process.env.CS_AURORA_SCOPE?.trim() ?? '';
  const authMethod = (process.env.CS_AURORA_TOKEN_AUTH_METHOD ?? 'body').trim().toLowerCase();
  const tokenUrl = getAuroraOAuthTokenUrl(baseUrl);
  const cacheKey = `${tokenUrl.toString()}|${clientId}|${scope}|${authMethod}`;

  if (
    !forceRefresh &&
    cachedOAuthToken &&
    cachedOAuthToken.cacheKey === cacheKey &&
    Date.now() < cachedOAuthToken.expiresAtMs
  ) {
    return {
      accessToken: cachedOAuthToken.accessToken,
      expiresInSeconds: cachedOAuthToken.expiresInSeconds,
      tokenUrl,
    };
  }

  const formParams = new URLSearchParams({ grant_type: 'client_credentials' });
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };

  if (authMethod === 'basic') {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  } else {
    formParams.set('client_id', clientId);
    formParams.set('client_secret', clientSecret);
  }
  if (scope) {
    formParams.set('scope', scope);
  }

  const tokenResp = await fetch(tokenUrl.toString(), {
    method: 'POST',
    headers,
    body: formParams,
    signal: AbortSignal.timeout(15_000),
  });

  if (tokenResp.status === 401 || tokenResp.status === 403) {
    cachedOAuthToken = null;
    throw new FailClosedError({
      status: 403,
      code: 'UPSTREAM_ERROR',
      system: 'aurora',
      error: `ClearStar Aurora OAuth rejected the configured Service Account ClientID/Secret (HTTP ${tokenResp.status}).`,
    });
  }

  if (!tokenResp.ok) {
    cachedOAuthToken = null;
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'aurora',
      error: `ClearStar Aurora OAuth token endpoint (${tokenUrl.pathname}) returned HTTP ${tokenResp.status}. Verify CS_AURORA_TOKEN_PATH or CS_AURORA_TOKEN_URL.`,
    });
  }

  const tokenJson = (await tokenResp.json()) as {
    access_token?: string;
    token?: string;
    expires_in?: number | string;
  };

  const accessToken = (tokenJson.access_token ?? tokenJson.token ?? '').trim();
  if (!accessToken) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'aurora',
      error: 'ClearStar Aurora OAuth response did not include an access_token.',
    });
  }

  const rawExpires = Number(tokenJson.expires_in ?? 900);
  const expiresInSeconds = Number.isFinite(rawExpires) && rawExpires > 60 ? Math.round(rawExpires) : 900;
  cachedOAuthToken = {
    cacheKey,
    accessToken,
    expiresInSeconds,
    expiresAtMs: Date.now() + Math.max(30, expiresInSeconds - 60) * 1000,
  };

  return { accessToken, expiresInSeconds, tokenUrl };
}

async function resolveOptionalSoapOAuthHeaders(baseUrl: URL): Promise<Record<string, string>> {
  if (
    hasOAuthCredentials() &&
    (process.env.CS_AURORA_USE_OAUTH_ON_SOAP ?? 'false').trim().toLowerCase() === 'true'
  ) {
    const { accessToken } = await acquireAuroraOAuthToken(baseUrl);
    return { Authorization: `Bearer ${accessToken}` };
  }
  return {};
}

async function fetchDirectAuroraRest(
  endpointPath: string,
  params: Record<string, string | undefined>
): Promise<{ parsed: unknown; isTestGateway: boolean }> {
  assertSystemConfigured('aurora');

  const baseUrl = getAuroraGatewayBaseUrl();
  const boid = (process.env.CS_BOID ?? '').trim();

  const endpoint = new URL(endpointPath, baseUrl);
  if (boid) endpoint.searchParams.set('boid', boid);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') endpoint.searchParams.set(k, v);
  }

  let authorization = '';
  if (hasOAuthCredentials()) {
    const { accessToken } = await acquireAuroraOAuthToken(baseUrl);
    authorization = `Bearer ${accessToken}`;
  } else {
    const user = process.env.CS_AURORA_USER?.trim() ?? '';
    const pass = process.env.CS_AURORA_PASS?.trim() ?? '';
    authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  }

  const response = await fetch(endpoint.toString(), {
    method: 'GET',
    headers: {
      Authorization: authorization,
      Accept: 'application/json, text/xml',
      ...(boid ? { 'X-ClearStar-BOID': boid } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 401 || response.status === 403) {
    cachedOAuthToken = null;
    throw new FailClosedError({
      status: 403,
      code: 'UPSTREAM_ERROR',
      system: 'aurora',
      error: 'Aurora gateway rejected the configured service account credentials (403).',
    });
  }

  if (!response.ok) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'aurora',
      error: `Aurora gateway returned HTTP ${response.status} on ${endpoint.pathname}.`,
    });
  }

  const contentType = response.headers.get('content-type') ?? '';
  const bodyText = await response.text();
  const parsed: unknown = contentType.includes('json')
    ? JSON.parse(bodyText)
    : parseSafeXml(bodyText);

  return {
    parsed,
    isTestGateway: baseUrl.hostname.includes('testgateway'),
  };
}

/**
 * Safe zero-PII diagnostic test verifying Aurora Gateway connectivity.
 * - Checks live ClearStar SOAP WSDL (`CSGWService/service.asmx?WSDL`) and optionally executes
 *   a zero-PII `GetServices` call when `customerId` + SOAP credentials are provided.
 * - Verifies OAuth 2.0 Service Account handshake when `CS_AURORA_CLIENT_ID` + `CS_AURORA_CLIENT_SECRET` are set.
 */
export async function testDirectAuroraConnection(
  sampleCustomerId?: string
): Promise<AuroraConnectionTestResult> {
  const testedAt = new Date().toISOString();
  const baseUrl = getAuroraGatewayBaseUrl();
  const serviceAsmxUrl = new URL(getClearStarServiceAsmxUrl(baseUrl));
  const profileAsmxUrl = new URL(getClearStarProfileAsmxUrl(baseUrl));
  const tokenUrl = getAuroraOAuthTokenUrl(baseUrl);
  const boidConfigured = Boolean(process.env.CS_BOID?.trim());

  const soapReady = hasSoapCredentials();
  const oauthReady = hasOAuthCredentials();

  if (!soapReady && !oauthReady) {
    return {
      ok: false,
      authMode: 'unconfigured',
      gatewayHost: baseUrl.host,
      serviceAsmxPath: serviceAsmxUrl.pathname,
      profileAsmxPath: profileAsmxUrl.pathname,
      tokenEndpointPath: tokenUrl.pathname,
      boidConfigured,
      soapWsdlReachable: false,
      tokenAcquired: false,
      message:
        'Aurora is locked (403). Add CS_AURORA_USER + CS_AURORA_PASS + CS_BOID (SOAP) or CS_AURORA_CLIENT_ID + CS_AURORA_CLIENT_SECRET (OAuth) in Settings -> Secrets.',
      testedAt,
    };
  }

  const authMode: AuroraConnectionTestResult['authMode'] =
    soapReady && oauthReady
      ? 'soap_and_oauth'
      : soapReady
        ? 'soap_gateway'
        : 'oauth_client_credentials';

  let soapWsdlReachable = false;
  let servicesCount: number | undefined;
  let tokenAcquired = false;
  let expiresInSeconds: number | undefined;
  const notes: string[] = [];

  if (soapReady) {
    const wsdl = await discoverClearStarWsdl(serviceAsmxUrl, 'GetServices');
    soapWsdlReachable = Boolean(wsdl?.discoveredViaWsdl);
    if (soapWsdlReachable) {
      notes.push(`ClearStar SOAP WSDL reachable (${serviceAsmxUrl.pathname})`);
    } else {
      notes.push(`SOAP WSDL probe did not return GetServices on ${serviceAsmxUrl.host}`);
    }

    if (boidConfigured && sampleCustomerId && CUSTOMER_ID_REGEX.test(sampleCustomerId)) {
      try {
        const services = await listDirectAuroraServices({ customerId: sampleCustomerId });
        servicesCount = services.length;
        notes.push(`GetServices succeeded for ${sampleCustomerId} (${services.length} package(s))`);
      } catch (err) {
        return {
          ok: false,
          authMode,
          gatewayHost: baseUrl.host,
          serviceAsmxPath: serviceAsmxUrl.pathname,
          profileAsmxPath: profileAsmxUrl.pathname,
          tokenEndpointPath: tokenUrl.pathname,
          boidConfigured,
          soapWsdlReachable,
          tokenAcquired: false,
          upstreamStatus: err instanceof FailClosedError ? err.payload.status : 502,
          message: err instanceof Error ? err.message : 'ClearStar GetServices test failed.',
          testedAt,
        };
      }
    } else if (!boidConfigured) {
      notes.push('CS_BOID is not set yet (required on every ClearStar SOAP request)');
    }
  }

  if (oauthReady) {
    try {
      const tokenResult = await acquireAuroraOAuthToken(baseUrl, true);
      tokenAcquired = true;
      expiresInSeconds = tokenResult.expiresInSeconds;
      notes.push(
        `OAuth Bearer token acquired from ${baseUrl.host}${tokenUrl.pathname} (${expiresInSeconds}s)`
      );
    } catch (err) {
      if (!soapReady) {
        return {
          ok: false,
          authMode,
          gatewayHost: baseUrl.host,
          serviceAsmxPath: serviceAsmxUrl.pathname,
          profileAsmxPath: profileAsmxUrl.pathname,
          tokenEndpointPath: tokenUrl.pathname,
          boidConfigured,
          soapWsdlReachable,
          tokenAcquired: false,
          upstreamStatus: err instanceof FailClosedError ? err.payload.status : 502,
          message: err instanceof Error ? err.message : 'Aurora OAuth token handshake failed.',
          testedAt,
        };
      }
      notes.push(
        `OAuth probe note: ${err instanceof Error ? err.message : 'token endpoint unavailable'}`
      );
    }
  }

  const ok = Boolean(
    (soapReady && (servicesCount !== undefined || soapWsdlReachable) && boidConfigured) ||
      tokenAcquired
  );

  return {
    ok,
    authMode,
    gatewayHost: baseUrl.host,
    serviceAsmxPath: serviceAsmxUrl.pathname,
    profileAsmxPath: profileAsmxUrl.pathname,
    tokenEndpointPath: tokenUrl.pathname,
    boidConfigured,
    soapWsdlReachable,
    tokenAcquired,
    servicesCount,
    expiresInSeconds,
    upstreamStatus: ok ? 200 : 502,
    message: notes.join(' · ') || 'Aurora diagnostics completed.',
    testedAt,
  };
}

/**
 * Official ClearStar Customer Gateway endpoint (verified live on gateway.clearstar.net):
 * - Test:       https://testgateway.clearstar.net/CSGWCustomer/customer.asmx
 * - Production: https://gateway.clearstar.net/CSGWCustomer/customer.asmx
 */
function getClearStarCustomerAsmxUrl(baseUrl: URL): string {
  const path = sanitizeGatewayPath('CS_SOAP_CUSTOMER_PATH', '/CSGWCustomer/customer.asmx');
  return new URL(path, baseUrl).toString();
}

/**
 * Aurora Level 1 (Read-Only): Account / BOID / Distributor -> Customer List.
 * Uses ClearStar's live SOAP `CSGWCustomer/customer.asmx` (`GetCustomers`) when SOAP credentials
 * are set (hydrating exact ClearStar Customer IDs and company names for portal headers),
 * or falls back to configured OAuth REST path.
 */
export async function listDirectAuroraCustomers(
  rawInput: AuroraListCustomersInput
): Promise<SanitizedAuroraCustomer[]> {
  assertSystemConfigured('aurora');
  const input = AuroraListCustomersSchema.parse(rawInput);
  const baseUrl = getAuroraGatewayBaseUrl();

  let parsed: unknown;
  if (shouldUseSoapTransport()) {
    const creds = resolveSoapCredentials();
    const extraHeaders = await resolveOptionalSoapOAuthHeaders(baseUrl);
    const customerNs =
      process.env.CS_SOAP_CUSTOMER_NS?.trim() || 'http://clearstar.net/Gateway/Customer';

    const soapResult = await invokeClearStarSoap({
      asmxUrl: getClearStarCustomerAsmxUrl(baseUrl),
      allowedHosts: ['clearstar.net'],
      label: 'ClearStar Customer Gateway',
      system: 'aurora',
      operationName: 'GetCustomers',
      fallbackNamespace: customerNs,
      canonicalParams: {
        username: creds.username,
        password: creds.password,
        boid: creds.boid,
        extra: { sCreatedDate: '' },
      },
      defaultOrderedParams: [
        ['sUserName', creds.username],
        ['sPassword', creds.password],
        ['iBOID', creds.boid],
        ['sCreatedDate', ''],
      ],
      extraHeaders,
    });
    parsed = soapResult.parsed;
  } else {
    const path = sanitizeGatewayPath('CS_AURORA_CUSTOMERS_PATH', '/api/v1/customers');
    const restResult = await fetchDirectAuroraRest(path, {
      distributorId: input.distributorId || undefined,
      search: input.search || undefined,
      limit: String(input.limit),
    });
    parsed = restResult.parsed;
  }

  const rows = findArrayDeep(parsed, ['Customer', 'customers', 'customer', 'accounts', 'items', 'data']);
  const searchLower = (input.search ?? '').trim().toLowerCase();
  return rows
    .map((row) => sanitizeAuroraCustomer(row))
    .filter((row) => {
      if (!row.customerId) return false;
      if (!searchLower) return true;
      return (
        row.customerId.toLowerCase().includes(searchLower) ||
        row.name.toLowerCase().includes(searchLower)
      );
    })
    .slice(0, input.limit);
}

/**
 * Aurora Level 2a (Read-Only — Official ClearStar `GetServices`):
 * Calls `POST ${CS_GATEWAY_BASE_URL}/CSGWService/service.asmx` (`GetServices`)
 * returning `<Service>` nodes (`sServiceNo`, `bIsPackage`, `sType`, `PkgSvc`).
 */
export async function listDirectAuroraServices(
  rawInput: AuroraListServicesInput
): Promise<SanitizedAuroraServicePackage[]> {
  assertSystemConfigured('aurora');
  const input = AuroraListServicesSchema.parse(rawInput);
  const baseUrl = getAuroraGatewayBaseUrl();

  let parsed: unknown;
  if (shouldUseSoapTransport()) {
    const creds = resolveSoapCredentials();
    const extraHeaders = await resolveOptionalSoapOAuthHeaders(baseUrl);
    const serviceNs =
      process.env.CS_SOAP_SERVICE_NS?.trim() || 'http://clearstar.net/Gateway/wsService';

    const soapResult = await invokeClearStarSoap({
      asmxUrl: getClearStarServiceAsmxUrl(baseUrl),
      allowedHosts: ['clearstar.net'],
      label: 'ClearStar Service Gateway',
      system: 'aurora',
      operationName: 'GetServices',
      fallbackNamespace: serviceNs,
      canonicalParams: {
        username: creds.username,
        password: creds.password,
        boid: creds.boid,
        customerId: input.customerId,
      },
      defaultOrderedParams: [
        ['sUserName', creds.username],
        ['sPassword', creds.password],
        ['iBOID', creds.boid],
        ['sCustID', input.customerId],
      ],
      extraHeaders,
    });
    parsed = soapResult.parsed;
  } else {
    const path = sanitizeGatewayPath('CS_AURORA_SERVICES_PATH', '/api/v1/customers/services');
    const restResult = await fetchDirectAuroraRest(path, {
      customerId: input.customerId,
      distributorId: input.distributorId || undefined,
    });
    parsed = restResult.parsed;
  }

  const rows = findArrayDeep(parsed, ['Service', 'services', 'packages', 'items', 'data']);
  return rows
    .slice(0, 100)
    .map((row) => sanitizeAuroraServicePackage(input.customerId, row))
    .filter((row) => Boolean(row.serviceId));
}

/**
 * Aurora Level 2a Field Schema (Read-Only — Official ClearStar `GetServiceDetail`):
 * Calls `POST ${CS_GATEWAY_BASE_URL}/CSGWService/service.asmx` (`GetServiceDetail`)
 * returning `iFieldID`, `sColumnName`, `bRequired`, and `DD:` dropdown options in `sDefaultValue`.
 * Required for `sType = N/L` services before invoking `AddOrderToProfile`.
 */
export async function getDirectAuroraServiceDetail(
  rawInput: AuroraServiceDetailInput
): Promise<SanitizedAuroraServiceDetail> {
  assertSystemConfigured('aurora');
  const input = AuroraServiceDetailSchema.parse(rawInput);
  const baseUrl = getAuroraGatewayBaseUrl();

  let parsed: unknown;
  if (shouldUseSoapTransport()) {
    const creds = resolveSoapCredentials();
    const extraHeaders = await resolveOptionalSoapOAuthHeaders(baseUrl);
    const serviceNs =
      process.env.CS_SOAP_SERVICE_NS?.trim() || 'http://clearstar.net/Gateway/wsService';

    const soapResult = await invokeClearStarSoap({
      asmxUrl: getClearStarServiceAsmxUrl(baseUrl),
      allowedHosts: ['clearstar.net'],
      label: 'ClearStar Service Gateway',
      system: 'aurora',
      operationName: 'GetServiceDetail',
      fallbackNamespace: serviceNs,
      canonicalParams: {
        username: creds.username,
        password: creds.password,
        boid: creds.boid,
        customerId: input.customerId,
        serviceNo: input.serviceId,
        extra: {
          sDotConnectExample: '',
          sGWOrderFieldsExample: '',
        },
      },
      defaultOrderedParams: [
        ['sUserName', creds.username],
        ['sPassword', creds.password],
        ['iBOID', creds.boid],
        ['sCustID', input.customerId],
        ['sServiceNo', input.serviceId],
        ['sDotConnectExample', ''],
        ['sGWOrderFieldsExample', ''],
      ],
      extraHeaders,
    });
    parsed = soapResult.parsed;
  } else {
    const path = sanitizeGatewayPath('CS_AURORA_SERVICE_DETAIL_PATH', '/api/v1/customers/service-detail');
    const restResult = await fetchDirectAuroraRest(path, {
      customerId: input.customerId,
      serviceId: input.serviceId,
      distributorId: input.distributorId || undefined,
    });
    parsed = restResult.parsed;
  }

  const rawFields = findArrayDeep(parsed, [
    'Field',
    'ServiceField',
    'OrderField',
    'Fields',
    'fields',
    'items',
    'data',
  ]);
  const fields = rawFields
    .slice(0, 100)
    .map((f) => sanitizeAuroraServiceFieldDefinition(f))
    .filter((f): f is NonNullable<typeof f> => f !== null);

  return {
    customerId: input.customerId,
    serviceId: input.serviceId,
    fields,
    recommendedMapping: 'sOrderFieldsXML',
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Aurora Level 2b (Read-Only): Customer -> Paginated 16-digit Profile # Summary List.
 */
export async function listDirectAuroraProfiles(
  rawInput: AuroraListProfilesInput
): Promise<SanitizedAuroraProfileSummary[]> {
  const input = AuroraListProfilesSchema.parse(rawInput);
  const path = sanitizeGatewayPath('CS_AURORA_PROFILES_PATH', '/api/v1/orders');
  const { parsed, isTestGateway } = await fetchDirectAuroraRest(path, {
    customerId: input.customerId,
    distributorId: input.distributorId || undefined,
    scope: input.scope,
    limit: String(input.limit),
  });

  const rows = findArrayDeep(parsed, ['profiles', 'profile', 'orders', 'order', 'items', 'data']);
  return rows
    .slice(0, input.limit)
    .map((row) =>
      sanitizeAuroraProfileSummary(input.customerId, input.distributorId ?? '', row, isTestGateway)
    )
    .filter((row) => row.profileNumber.length === 16);
}

/**
 * Aurora Level 3 (Read-Only — Official ClearStar `GetProfileDetail`):
 * Calls `POST ${CS_GATEWAY_BASE_URL}/csgwprofile/profile.asmx` (`GetProfileDetail`),
 * parses `<ErrorStatus>` and official `PassFailStatus` (`0/1/2/3`), and strips ALL donor PII
 * and medical/lab results via `sanitizeOrderStatus()`.
 */
export async function getDirectAuroraOrderStatus(
  rawInput: AuroraLookupInput
): Promise<SanitizedOrderStatus> {
  assertSystemConfigured('aurora');
  const input = AuroraLookupSchema.parse(rawInput);
  const baseUrl = getAuroraGatewayBaseUrl();

  let parsed: unknown;
  let isTestGateway = baseUrl.hostname.includes('testgateway');

  if (shouldUseSoapTransport()) {
    const creds = resolveSoapCredentials();
    const extraHeaders = await resolveOptionalSoapOAuthHeaders(baseUrl);
    const profileNs =
      process.env.CS_SOAP_PROFILE_NS?.trim() || 'http://clearstar.net/Gateway/Profile';

    const soapResult = await invokeClearStarSoap({
      asmxUrl: getClearStarProfileAsmxUrl(baseUrl),
      allowedHosts: ['clearstar.net'],
      label: 'ClearStar Profile Gateway',
      system: 'aurora',
      operationName: 'GetProfileDetail',
      fallbackNamespace: profileNs,
      canonicalParams: {
        username: creds.username,
        password: creds.password,
        boid: creds.boid,
        customerId: input.customerId,
        profileNumber: input.profileNumber,
      },
      defaultOrderedParams: [
        ['sUserName', creds.username],
        ['sPassword', creds.password],
        ['iBOID', creds.boid],
        ['sCustID', input.customerId],
        ['sProfNo', input.profileNumber],
      ],
      extraHeaders,
    });
    parsed = soapResult.parsed;
    isTestGateway = soapResult.isTestGateway;
  } else {
    const path = sanitizeGatewayPath('CS_AURORA_STATUS_PATH', '/api/v1/orders/status');
    const restResult = await fetchDirectAuroraRest(path, {
      profileNumber: input.profileNumber,
      customerId: input.customerId,
      scope: input.scope,
    });
    parsed = restResult.parsed;
    isTestGateway = restResult.isTestGateway;
  }

  const statusVal =
    findFieldDeep(parsed, ['sStatus', 'ProfileStatus', 'status', 'orderStatus', 'state']) ??
    'in_progress';
  const passFailVal = findFieldDeep(parsed, ['PassFailStatus', 'iPassFailStatus', 'passFailScore']);
  const stageVal =
    findFieldDeep(parsed, ['sStatusDesc', 'stage', 'step', 'milestone']) ??
    'Verified via ClearStar GetProfileDetail';
  const serviceVal =
    findFieldDeep(parsed, ['sServiceNo', 'ServiceNo', 'serviceId', 'service', 'packageId']) ??
    'standard';
  const milestones = findArrayDeep(parsed, [
    'Order',
    'Service',
    'milestones',
    'steps',
    'events',
    'history',
  ]);

  return sanitizeOrderStatus({
    profileNumber: input.profileNumber,
    customerId: input.customerId,
    distributorId: input.distributorId ?? '',
    serviceId: serviceVal,
    status: statusVal,
    passFailStatus: passFailVal,
    stage: stageVal,
    milestones,
    dryRun: isTestGateway,
  });
}
