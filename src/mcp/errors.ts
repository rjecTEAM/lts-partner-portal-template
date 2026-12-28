import type { McpId, FailClosedPayload, SystemLockStatus } from '../shared/types.ts';
import { getUpstreamTransport, isAzureGatewayConfigured } from '../server/instanceConfig.ts';

export class FailClosedError extends Error {
  readonly payload: FailClosedPayload;

  constructor(payload: FailClosedPayload) {
    super(payload.error);
    this.name = 'FailClosedError';
    this.payload = payload;
  }
}

function isSet(envName: string): boolean {
  const val = process.env[envName];
  return typeof val === 'string' && val.trim().length > 0;
}

function getSafeHost(rawUrl: string | undefined, fallback: string): string {
  const candidate = rawUrl && rawUrl.trim() ? rawUrl.trim() : fallback;
  try {
    return new URL(candidate).host;
  } catch {
    return new URL(fallback).host;
  }
}

function buildAzureProxiedStatus(
  id: McpId,
  label: string,
  readOnly: boolean
): SystemLockStatus {
  const dryRun =
    id === 'screenmenow' && (process.env.SMN_DRY_RUN ?? 'false').toLowerCase() === 'true';
  return {
    id,
    label,
    configured: true,
    dryRun,
    mode: dryRun ? 'dry_run' : 'live',
    missingEnvVars: [],
    baseUrlHost: getSafeHost(process.env.AZURE_MCP_GATEWAY_URL, 'https://gateway.azure-api.net'),
    readOnly,
    transport: 'azure_gateway',
  };
}

export function getScreenMeNowStatus(): SystemLockStatus {
  if (isAzureGatewayConfigured()) {
    return buildAzureProxiedStatus('screenmenow', 'ScreenMeNow (via Azure)', false);
  }

  const missing: string[] = [];
  if (!isSet('SMN_USER')) missing.push('SMN_USER');
  if (!isSet('SMN_PASS')) missing.push('SMN_PASS');

  const dryRun = (process.env.SMN_DRY_RUN ?? 'true').toLowerCase() !== 'false';
  const configured = missing.length === 0;
  const transport = getUpstreamTransport();

  return {
    id: 'screenmenow',
    label: 'ScreenMeNow (SendRequestEmailWithNotification2)',
    configured,
    dryRun,
    mode: !configured ? 'locked' : dryRun ? 'dry_run' : 'live',
    missingEnvVars: configured
      ? []
      : ['SMN_USER + SMN_PASS (+ CS_BOID) — or AZURE_MCP_GATEWAY_URL + AZURE_MCP_API_KEY'],
    baseUrlHost: getSafeHost(
      process.env.SMN_SERVICE_URL,
      'https://www.screenmenow.com/services/sendrequest.asmx'
    ),
    readOnly: false,
    transport,
  };
}

export function getAuroraStatus(): SystemLockStatus {
  if (isAzureGatewayConfigured()) {
    return buildAzureProxiedStatus('aurora', 'Aurora Read-Only (via Azure)', true);
  }

  const hasOAuth = isSet('CS_AURORA_CLIENT_ID') && isSet('CS_AURORA_CLIENT_SECRET');
  const hasSoap = isSet('CS_AURORA_USER') && isSet('CS_AURORA_PASS');
  const configured = hasOAuth || hasSoap;
  const transport = getUpstreamTransport();

  const label =
    hasSoap && hasOAuth
      ? 'Aurora (SOAP + OAuth)'
      : hasSoap
        ? 'Aurora (ClearStar SOAP)'
        : hasOAuth
          ? 'Aurora (OAuth Service Account)'
          : 'Aurora (Read-Only)';

  return {
    id: 'aurora',
    label,
    configured,
    dryRun: false,
    mode: configured ? 'live' : 'locked',
    missingEnvVars: configured
      ? []
      : [
          'CS_AURORA_USER + CS_AURORA_PASS + CS_BOID (SOAP) or CS_AURORA_CLIENT_ID + CS_AURORA_CLIENT_SECRET (OAuth)',
        ],
    baseUrlHost: getSafeHost(
      process.env.CS_GATEWAY_BASE_URL,
      'https://testgateway.clearstar.net'
    ),
    readOnly: true,
    transport,
  };
}

export function getWebCcfStatus(): SystemLockStatus {
  if (isAzureGatewayConfigured()) {
    return buildAzureProxiedStatus('webccf', 'WebCCF / MRO (via Azure)', true);
  }

  const hasOAuth = isSet('WEBCCF_CLIENT_ID') && isSet('WEBCCF_CLIENT_SECRET');
  const hasSoap = isSet('WEBCCF_SOAP_USER') && isSet('WEBCCF_SOAP_PASS');
  const configured = hasOAuth || hasSoap;
  const transport = getUpstreamTransport();

  const label =
    hasOAuth && hasSoap
      ? 'WebCCF / MRO (OAuth + SOAP)'
      : hasOAuth
        ? 'WebCCF / MRO (OAuth)'
        : 'WebCCF / Medical Review Office';

  return {
    id: 'webccf',
    label,
    configured,
    dryRun: false,
    mode: configured ? 'live' : 'locked',
    missingEnvVars: configured
      ? []
      : [
          'WEBCCF_CLIENT_ID + WEBCCF_CLIENT_SECRET (or AZURE_MCP_GATEWAY_URL + AZURE_MCP_API_KEY)',
        ],
    baseUrlHost: getSafeHost(
      process.env.WEBCCF_BASE_URL,
      'https://www.medicalreviewoffice.com'
    ),
    readOnly: true,
    transport,
  };
}

export function getSystemLockStatuses(): SystemLockStatus[] {
  return [getScreenMeNowStatus(), getAuroraStatus(), getWebCcfStatus()];
}

export function assertSystemConfigured(system: McpId): void {
  const status =
    system === 'screenmenow'
      ? getScreenMeNowStatus()
      : system === 'aurora'
        ? getAuroraStatus()
        : getWebCcfStatus();

  if (!status.configured) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system,
      missingEnvVars: status.missingEnvVars,
      error: `${status.label} is locked (403). Add the required secrets in Google AI Studio Settings -> Secrets.`,
    });
  }
}
