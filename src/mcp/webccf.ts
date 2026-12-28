import { z } from 'zod';
import {
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  type SanitizedBarcodeResult,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from './errors.ts';
import { sanitizeBarcodeResponse } from '../server/checkValve.ts';
import { invokeClearStarSoap, localXmlName } from '../server/clearstarSoap.ts';
import { parseSafeXml, validateAllowlistedHttpsUrl } from '../server/xmlSafe.ts';

export const WebCcfBarcodeSchema = z.object({
  profileNumber: z.string().regex(PROFILE_NUMBER_REGEX, 'Profile # must be exactly 16 digits.'),
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z
    .string()
    .regex(DISTRIBUTOR_ID_REGEX)
    .optional()
    .or(z.literal('')),
});

export type WebCcfBarcodeInput = z.infer<typeof WebCcfBarcodeSchema>;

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

const WEBCCF_ALLOWED_HOSTS = ['medicalreviewoffice.com', 'webccf.com', 'clearstar.net'];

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

function getWebCcfBaseUrl(): URL {
  return validateAllowlistedHttpsUrl(
    process.env.WEBCCF_BASE_URL?.trim() || 'https://www.medicalreviewoffice.com',
    WEBCCF_ALLOWED_HOSTS,
    'WebCCF / Medical Review Office'
  );
}

function getWebCcfTokenUrl(baseUrl: URL): URL {
  const override = process.env.WEBCCF_TOKEN_URL?.trim();
  if (override) {
    return validateAllowlistedHttpsUrl(override, WEBCCF_ALLOWED_HOSTS, 'WebCCF OAuth');
  }
  const tokenPath = sanitizePath('WEBCCF_TOKEN_PATH', '/oauth/token');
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

/**
 * Exchanges WebCCF / Medical Review Office OAuth 2.0 `ClientID` + `ClientSecret`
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
      error: `WebCCF / Medical Review Office OAuth rejected the configured ClientID/ClientSecret (HTTP ${tokenResp.status}).`,
    });
  }

  if (!tokenResp.ok) {
    cachedWebCcfToken = null;
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: `WebCCF OAuth endpoint (${tokenUrl.host}${tokenUrl.pathname}) returned HTTP ${tokenResp.status}. Verify WEBCCF_TOKEN_PATH or WEBCCF_TOKEN_URL.`,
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
      error: 'WebCCF OAuth response did not include an access_token.',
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
 * Safe zero-PII diagnostic test verifying WebCCF / Medical Review Office OAuth handshake
 * without returning any secret or access token.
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
        'WebCCF is locked (403). Add WEBCCF_CLIENT_ID and WEBCCF_CLIENT_SECRET in Settings -> Secrets.',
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
        message: `WebCCF OAuth Bearer token acquired from ${baseUrl.host}${tokenUrl.pathname} (expires in ${expiresInSeconds}s).`,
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
        message: err instanceof Error ? err.message : 'WebCCF OAuth handshake failed.',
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
    message: 'WebCCF SOAP credentials are configured. Add WEBCCF_CLIENT_ID + WEBCCF_CLIENT_SECRET for OAuth 2.0 mode.',
    testedAt,
  };
}

/**
 * Isolated WebCCF / Medical Review Office MCP Module (RegistrationID Clinic Barcode Only).
 * - Connects directly to `https://www.medicalreviewoffice.com` (or allowlisted `webccf.com` / `clearstar.net`).
 * - Works out-of-the-box with ONLY `WEBCCF_CLIENT_ID` + `WEBCCF_CLIENT_SECRET` (OAuth 2.0),
 *   and also supports optional SOAP `GetRegistrationBarcode` when `WEBCCF_SOAP_USER` + `WEBCCF_SOAP_PASS` are set.
 * - Strictly strips all donor PII, SSN, DOB, addresses, and lab/medical results via `sanitizeBarcodeResponse()`.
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
      label: 'WebCCF / Medical Review Office',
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
    // OAuth 2.0 direct REST lookup on medicalreviewoffice.com / webccf.com
    const barcodePath = sanitizePath('WEBCCF_BARCODE_PATH', '/api/v1/registrations/barcode');
    const endpoint = new URL(barcodePath, baseUrl);
    endpoint.searchParams.set('customerId', input.customerId);
    endpoint.searchParams.set('profileNumber', input.profileNumber);
    if (boid) endpoint.searchParams.set('boid', boid);

    const resp = await fetch(endpoint.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json, text/xml',
        ...(boid ? { 'X-ClearStar-BOID': boid } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (resp.status === 401 || resp.status === 403) {
      cachedWebCcfToken = null;
      throw new FailClosedError({
        status: 403,
        code: 'UPSTREAM_ERROR',
        system: 'webccf',
        error: 'WebCCF / Medical Review Office rejected the OAuth Bearer token (403).',
      });
    }

    if (!resp.ok) {
      throw new FailClosedError({
        status: 502,
        code: 'UPSTREAM_ERROR',
        system: 'webccf',
        error: `WebCCF barcode endpoint (${endpoint.pathname}) returned HTTP ${resp.status}. Verify WEBCCF_BARCODE_PATH if your MRO tenant uses a custom path.`,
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
    ]) ?? '';
  const statusVal =
    findFieldDeep(parsed, ['status', 'orderStatus', 'registrationStatus', 'state']) ??
    'pending_collection';
  const stageVal =
    findFieldDeep(parsed, ['stage', 'milestone', 'statusDescription']) ??
    'Clinic registration barcode retrieved';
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
    dryRun: false,
  });
}
