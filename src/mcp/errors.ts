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
    label: 'ScreenMeNow',
    configured,
    dryRun,
    mode: !configured ? 'locked' : dryRun ? 'dry_run' : 'live',
    missingEnvVars: configured
      ? []
      : ['AZURE_MCP_GATEWAY_URL + AZURE_MCP_API_KEY (or SMN_USER + SMN_PASS)'],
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
  const hasBasic = isSet('CS_AURORA_USER') && isSet('CS_AURORA_PASS');
  const configured = hasOAuth || hasBasic;
  const transport = getUpstreamTransport();

  return {
    id: 'aurora',
    label: hasOAuth ? 'Aurora Read-Only (OAuth Service Account)' : 'Aurora (Read-Only)',
    configured,
    dryRun: false,
    mode: configured ? 'live' : 'locked',
    missingEnvVars: configured
      ? []
      : [
          'CS_AURORA_CLIENT_ID + CS_AURORA_CLIENT_SECRET (or AZURE_MCP_GATEWAY_URL + AZURE_MCP_API_KEY)',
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
    return buildAzureProxiedStatus('webccf', 'WebCCF / ClearMD (via Azure)', true);
  }

  const missing: string[] = [];
  if (!isSet('WEBCCF_CLIENT_ID')) missing.push('WEBCCF_CLIENT_ID');
  if (!isSet('WEBCCF_CLIENT_SECRET')) missing.push('WEBCCF_CLIENT_SECRET');
  if (!isSet('WEBCCF_SOAP_USER')) missing.push('WEBCCF_SOAP_USER');
  if (!isSet('WEBCCF_SOAP_PASS')) missing.push('WEBCCF_SOAP_PASS');

  const configured = missing.length === 0;
  const transport = getUpstreamTransport();

  return {
    id: 'webccf',
    label: 'WebCCF / ClearMD',
    configured,
    dryRun: false,
    mode: configured ? 'live' : 'locked',
    missingEnvVars: configured
      ? []
      : [
          'AZURE_MCP_GATEWAY_URL + AZURE_MCP_API_KEY (or WEBCCF_CLIENT_ID, WEBCCF_CLIENT_SECRET, WEBCCF_SOAP_USER, WEBCCF_SOAP_PASS)',
        ],
    baseUrlHost: getSafeHost(process.env.WEBCCF_BASE_URL, 'https://widget.webccf.com'),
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
      error: `${status.label} is locked (403). Configure Azure MCP Gateway secrets or direct ClearStar credentials in Server Secrets.`,
    });
  }
}
