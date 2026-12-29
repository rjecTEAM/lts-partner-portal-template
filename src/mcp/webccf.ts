import { z } from 'zod';
import {
  ALLOWED_COLLECTION_SITE_DISTANCES,
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  type CollectionSiteDistance,
  type SanitizedBarcodeResult,
  type SanitizedCollectionSite,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from './errors.ts';
import { sanitizeBarcodeResponse, sanitizeCollectionSite } from '../server/checkValve.ts';
import { invokeClearStarSoap, localXmlName } from '../server/clearstarSoap.ts';
import { parseSafeXml, validateAllowlistedHttpsUrl } from '../server/xmlSafe.ts';

export const WebCcfBarcodeSchema = z.object({
  profileNumber: z.string().regex(PROFILE_NUMBER_REGEX, 'Profile # must be exactly 16 digits.'),
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  registrationId: z.string().trim().max(64).optional(),
  distributorId: z
    .string()
    .regex(DISTRIBUTOR_ID_REGEX)
    .optional()
    .or(z.literal('')),
});

export const WebCcfCollectionSitesSchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  registrationId: z.string().trim().min(1, 'Existing RegistrationId is required.').max(64),
  zipcode: z.string().regex(/^\d{5}$/, 'Enter a 5-digit US ZIP code.'),
  distance: z
    .number()
    .int()
    .refine(
      (d): d is CollectionSiteDistance =>
        (ALLOWED_COLLECTION_SITE_DISTANCES as readonly number[]).includes(d),
      'Distance must be 10, 20, 35, 50, or 99 miles.'
    )
    .default(20),
});

export type WebCcfBarcodeInput = z.infer<typeof WebCcfBarcodeSchema>;
export type WebCcfCollectionSitesInput = z.infer<typeof WebCcfCollectionSitesSchema>;

export interface WebCcfConnectionTestResult {
  ok: boolean;
  authMode: 'oauth_and_soap' | 'oauth_client_credentials' | 'soap_only' | 'azure_gateway' | 'unconfigured';
  baseHost: string;
  tokenEndpointPath: string;
  tokenAcquired: boolean;
  expiresInSeconds?: number;
  upstreamStatus?: number;
  message: string;
  testedAt: string;
}

const WEBCCF_ALLOWED_HOSTS = ['webccf.com', 'medicalreviewoffice.com', 'clearstar.net'];

// Short-lived in-memory OAuth access token cache (never written to disk or Firestore)
let cachedWebCcfToken: {
  cacheKey: string;
  accessToken: string;
  expiresAtMs: number;
  expiresInSeconds: number;
} | null = null;

function sanitizePath(envKey: string, fallbackPath: string): string {
  const candidate = process.env[envKey]?.trim();
  if (candidate && candidate.startsWith('/') && !candidate.includes('..') && candidate.length <= 160) {
    return candidate;
  }
  return fallbackPath;
}

/**
 * Official ClearStar ClearMD / WebCCF OAuth & REST API hosts:
 * - Production: https://widget.webccf.com (Token: /authorization/token)
 * - Sandbox:    https://testelb.webccf.com (Token: /authorization/token)
 */
function getWebCcfBaseUrl(): URL {
  return validateAllowlistedHttpsUrl(
    process.env.WEBCCF_BASE_URL?.trim() || 'https://widget.webccf.com',
    WEBCCF_ALLOWED_HOSTS,
    'WebCCF / ClearMD'
  );
}

function getWebCcfTokenUrl(baseUrl: URL): URL {
  const override = process.env.WEBCCF_TOKEN_URL?.trim();
  if (override) {
    return validateAllowlistedHttpsUrl(override, WEBCCF_ALLOWED_HOSTS, 'WebCCF OAuth');
  }
  const tokenPath = sanitizePath('WEBCCF_TOKEN_PATH', '/authorization/token');
  return new URL(tokenPath, baseUrl);
}

function hasWebCcfOAuth(): boolean {
  return Boolean(process.env.WEBCCF_CLIENT_ID?.trim() && process.env.WEBCCF_CLIENT_SECRET?.trim());
}

function hasWebCcfSoap(): boolean {
  return Boolean(process.env.WEBCCF_SOAP_USER?.trim() && process.env.WEBCCF_SOAP_PASS?.trim());
}

function findFieldDeep(obj: unknown, candidates: string[]): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const lowers = candidates.map((c) => c.toLowerCase());
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (lowers.includes(localXmlName(key).toLowerCase())) {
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

function findArrayDeep(obj: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(obj)) {
    return obj.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (!obj || typeof obj !== 'object') return [];
  const rec = obj as Record<string, unknown>;
  for (const key of ['collectionSites', 'sites', 'items', 'data', 'results']) {
    const v = rec[key];
    if (Array.isArray(v)) {
      return v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
  }
  return [];
}

/**
 * Exchanges ClearStar ClearMD / WebCCF OAuth 2.0 `client_id` + `client_secret`
 * at `https://widget.webccf.com/authorization/token` (or sandbox `testelb.webccf.com`)
 * for a short-lived Bearer token cached only in server memory.
 */
async function acquireWebCcfOAuthToken(
  baseUrl: URL,
  forceRefresh = false
): Promise<{ accessToken: string; expiresInSeconds: number; tokenUrl: URL }> {
  const clientId = process.env.WEBCCF_CLIENT_ID?.trim() ?? '';
  const clientSecret = process.env.WEBCCF_CLIENT_SECRET?.trim() ?? '';
  const scope = process.env.WEBCCF_SCOPE?.trim() ?? '';
  const authMethod = (process.env.WEBCCF_TOKEN_AUTH_METHOD ?? 'body').trim().toLowerCase();
  const tokenUrl = getWebCcfTokenUrl(baseUrl);
  const cacheKey = `${tokenUrl.toString()}|${clientId}|${scope}|${authMethod}`;

  if (
    !forceRefresh &&
    cachedWebCcfToken &&
    cachedWebCcfToken.cacheKey === cacheKey &&
    Date.now() < cachedWebCcfToken.expiresAtMs
  ) {
    return {
      accessToken: cachedWebCcfToken.accessToken,
      expiresInSeconds: cachedWebCcfToken.expiresInSeconds,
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
    cachedWebCcfToken = null;
    throw new FailClosedError({
      status: 403,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: `ClearMD / WebCCF OAuth rejected the configured client_id/client_secret (HTTP ${tokenResp.status}).`,
    });
  }

  if (!tokenResp.ok) {
    cachedWebCcfToken = null;
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: `ClearMD / WebCCF OAuth endpoint (${tokenUrl.host}${tokenUrl.pathname}) returned HTTP ${tokenResp.status}.`,
    });
  }

  const tokenData = (await tokenResp.json()) as {
    access_token?: string;
    token?: string;
    expires_in?: number | string;
  };
  const accessToken = (tokenData.access_token ?? tokenData.token ?? '').trim();
  if (!accessToken) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: 'ClearMD / WebCCF OAuth response did not include an access_token.',
    });
  }

  const rawExpires = Number(tokenData.expires_in ?? 900);
  const expiresInSeconds = Number.isFinite(rawExpires) && rawExpires > 60 ? Math.round(rawExpires) : 900;
  cachedWebCcfToken = {
    cacheKey,
    accessToken,
    expiresInSeconds,
    expiresAtMs: Date.now() + Math.max(30, expiresInSeconds - 60) * 1000,
  };

  return { accessToken, expiresInSeconds, tokenUrl };
}

/**
 * Safe zero-PII diagnostic test verifying ClearMD / WebCCF OAuth token handshake
 * against `widget.webccf.com/authorization/token` (or sandbox `testelb.webccf.com`).
 */
export async function testDirectWebCcfConnection(): Promise<WebCcfConnectionTestResult> {
  const testedAt = new Date().toISOString();
  const baseUrl = getWebCcfBaseUrl();
  const tokenUrl = getWebCcfTokenUrl(baseUrl);
  const oauthReady = hasWebCcfOAuth();
  const soapReady = hasWebCcfSoap();

  if (!oauthReady && !soapReady) {
    return {
      ok: false,
      authMode: 'unconfigured',
      baseHost: baseUrl.host,
      tokenEndpointPath: tokenUrl.pathname,
      tokenAcquired: false,
      message:
        'WebCCF API is optional (use sidebar WebCCF Portal link, or add WEBCCF_CLIENT_ID + WEBCCF_CLIENT_SECRET in Settings -> Secrets).',
      testedAt,
    };
  }

  const authMode: WebCcfConnectionTestResult['authMode'] =
    oauthReady && soapReady
      ? 'oauth_and_soap'
      : oauthReady
        ? 'oauth_client_credentials'
        : 'soap_only';

  if (oauthReady) {
    try {
      const { expiresInSeconds } = await acquireWebCcfOAuthToken(baseUrl, true);
      return {
        ok: true,
        authMode,
        baseHost: baseUrl.host,
        tokenEndpointPath: tokenUrl.pathname,
        tokenAcquired: true,
        expiresInSeconds,
        upstreamStatus: 200,
        message: `ClearMD / WebCCF OAuth token acquired from ${baseUrl.host}${tokenUrl.pathname} (expires in ${expiresInSeconds}s).`,
        testedAt,
      };
    } catch (err) {
      return {
        ok: false,
        authMode,
        baseHost: baseUrl.host,
        tokenEndpointPath: tokenUrl.pathname,
        tokenAcquired: false,
        upstreamStatus: err instanceof FailClosedError ? err.payload.status : 502,
        message: err instanceof Error ? err.message : 'ClearMD / WebCCF OAuth handshake failed.',
        testedAt,
      };
    }
  }

  return {
    ok: true,
    authMode: 'soap_only',
    baseHost: baseUrl.host,
    tokenEndpointPath: '(SOAP credentials only)',
    tokenAcquired: false,
    message: 'WebCCF SOAP credentials present. Prefer ClearMD OAuth (WEBCCF_CLIENT_ID + WEBCCF_CLIENT_SECRET).',
    testedAt,
  };
}

/**
 * Isolated ClearMD / WebCCF Read-Only Results & Barcode Lookup.
 * - Uses ClearStar's confirmed always-read-only endpoint:
 *   `GET /Results/api/Results?registrationId=<id>` (verifies unused / collected / expired status)
 *   OR optional SOAP `GetRegistrationBarcode` when `WEBCCF_SOAP_USER` + `WEBCCF_SOAP_PASS` are configured.
 * - Strictly strips all donor PII, SSN, DOB, addresses, and lab/MRO medical results via `sanitizeBarcodeResponse()`.
 */
export async function lookupDirectWebCcfBarcode(
  rawInput: WebCcfBarcodeInput
): Promise<SanitizedBarcodeResult> {
  assertSystemConfigured('webccf');

  const input = WebCcfBarcodeSchema.parse(rawInput);
  const baseUrl = getWebCcfBaseUrl();
  const boid = (process.env.CS_BOID ?? '').trim();

  let accessToken = '';
  if (hasWebCcfOAuth()) {
    const tokenRes = await acquireWebCcfOAuthToken(baseUrl);
    accessToken = tokenRes.accessToken;
  }

  let parsed: unknown;

  if (hasWebCcfSoap()) {
    const soapUser = process.env.WEBCCF_SOAP_USER!.trim();
    const soapPass = process.env.WEBCCF_SOAP_PASS!.trim();
    const soapPath = sanitizePath('WEBCCF_SOAP_PATH', '/services/registration.asmx');
    const soapNs = process.env.WEBCCF_SOAP_NS?.trim() || `${baseUrl.origin}/`;

    const soapResult = await invokeClearStarSoap({
      asmxUrl: new URL(soapPath, baseUrl).toString(),
      allowedHosts: WEBCCF_ALLOWED_HOSTS,
      label: 'ClearMD / WebCCF',
      system: 'webccf',
      operationName: 'GetRegistrationBarcode',
      fallbackNamespace: soapNs,
      canonicalParams: {
        username: soapUser,
        password: soapPass,
        boid,
        customerId: input.customerId,
        profileNumber: input.profileNumber,
      },
      defaultOrderedParams: [
        ['UserName', soapUser],
        ['Password', soapPass],
        ['CustomerID', input.customerId],
        ['ProfileNumber', input.profileNumber],
      ],
      extraHeaders: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    });
    parsed = soapResult.parsed;
  } else {
    // Official ClearStar ClearMD Read-Only Results API: GET /Results/api/Results?registrationId=
    const resultsPath = sanitizePath('WEBCCF_RESULTS_PATH', '/Results/api/Results');
    const endpoint = new URL(resultsPath, baseUrl);
    const lookupKey = input.registrationId?.trim() || input.profileNumber;
    endpoint.searchParams.set('registrationId', lookupKey);

    const resp = await fetch(endpoint.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json, text/xml',
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (resp.status === 401 || resp.status === 403) {
      cachedWebCcfToken = null;
      throw new FailClosedError({
        status: 403,
        code: 'UPSTREAM_ERROR',
        system: 'webccf',
        error: 'ClearMD / WebCCF rejected the OAuth Bearer token (403).',
      });
    }

    if (resp.status === 404) {
      throw new FailClosedError({
        status: 400,
        code: 'VALIDATION_FAILED',
        system: 'webccf',
        error: 'ClearMD registrationId was not found (HTTP 404).',
      });
    }

    if (!resp.ok) {
      throw new FailClosedError({
        status: 502,
        code: 'UPSTREAM_ERROR',
        system: 'webccf',
        error: `ClearMD Results API (${endpoint.pathname}) returned HTTP ${resp.status}.`,
      });
    }

    const contentType = resp.headers.get('content-type') ?? '';
    const bodyText = await resp.text();
    parsed = contentType.includes('json') ? JSON.parse(bodyText) : parseSafeXml(bodyText);
  }

  const registrationId =
    findFieldDeep(parsed, [
      'RegistrationID',
      'registrationId',
      'registrationNumber',
      'barcode',
      'barcodeNumber',
      'ccfNumber',
      'donorPassId',
    ]) ??
    input.registrationId ??
    '';
  const statusVal =
    findFieldDeep(parsed, ['status', 'orderStatus', 'registrationStatus', 'collectionStatus', 'state']) ??
    'pending_collection';
  const stageVal =
    findFieldDeep(parsed, ['stage', 'milestone', 'statusDescription', 'collectionStatus']) ??
    'ClearMD read-only status retrieved';
  const expiresAt =
    findFieldDeep(parsed, ['expiresAt', 'expirationDate', 'expiryDate', 'expiry']) ?? '';

  return sanitizeBarcodeResponse({
    profileNumber: input.profileNumber,
    customerId: input.customerId,
    distributorId: input.distributorId ?? '',
    registrationId,
    status: statusVal,
    stage: stageVal,
    expiresAt,
    dryRun: baseUrl.hostname.includes('testelb'),
  });
}

/**
 * Official ClearStar ClearMD Collection Sites Lookup (requires an existing RegistrationId):
 * `GET /RegistrationService/api/v1/registrations/{RegistrationId}/collectionSites?zipcode=&distance=`
 * Valid distances strictly: 10, 20, 35, 50, or 99 miles.
 */
export async function lookupDirectWebCcfCollectionSites(
  rawInput: WebCcfCollectionSitesInput
): Promise<SanitizedCollectionSite[]> {
  assertSystemConfigured('webccf');
  const input = WebCcfCollectionSitesSchema.parse(rawInput);
  const baseUrl = getWebCcfBaseUrl();
  const { accessToken } = await acquireWebCcfOAuthToken(baseUrl);

  const safeRegId = encodeURIComponent(input.registrationId);
  const endpoint = new URL(
    `/RegistrationService/api/v1/registrations/${safeRegId}/collectionSites`,
    baseUrl
  );
  endpoint.searchParams.set('zipcode', input.zipcode);
  endpoint.searchParams.set('distance', String(input.distance));

  const resp = await fetch(endpoint.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (resp.status === 401 || resp.status === 403) {
    cachedWebCcfToken = null;
    throw new FailClosedError({
      status: 403,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: 'ClearMD Collection Sites API rejected the OAuth Bearer token (403).',
    });
  }

  if (resp.status === 400 || resp.status === 404) {
    let detail = 'ClearMD requires an existing, valid RegistrationId to list collection sites.';
    try {
      const errBody = (await resp.json()) as { primaryMessage?: unknown };
      if (typeof errBody.primaryMessage === 'string' && errBody.primaryMessage.trim()) {
        detail = errBody.primaryMessage.trim().slice(0, 180);
      }
    } catch {
      // Keep default non-PII message
    }
    throw new FailClosedError({
      status: 400,
      code: 'VALIDATION_FAILED',
      system: 'webccf',
      error: detail,
    });
  }

  if (!resp.ok) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: `ClearMD Collection Sites API returned HTTP ${resp.status}.`,
    });
  }

  const parsed = (await resp.json()) as unknown;
  const rows = findArrayDeep(parsed);
  return rows
    .slice(0, 50)
    .map((r) => sanitizeCollectionSite(r))
    .filter((s): s is SanitizedCollectionSite => s !== null);
}
