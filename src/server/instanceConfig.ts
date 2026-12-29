import {
  AZURE_GATEWAY_CONTRACT_VERSION,
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  type InstanceConfigSnapshot,
  type TenantMode,
  type UpstreamTransport,
} from '../shared/types.ts';

function envStr(key: string, fallback = ''): string {
  const val = process.env[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : fallback;
}

export function isAzureGatewayConfigured(): boolean {
  return Boolean(envStr('AZURE_MCP_GATEWAY_URL') && envStr('AZURE_MCP_API_KEY'));
}

export function hasAnyDirectClearStarSecret(): boolean {
  return Boolean(
    envStr('SMN_USER') ||
      envStr('SMN_PASS') ||
      envStr('CS_AURORA_CLIENT_ID') ||
      envStr('CS_AURORA_CLIENT_SECRET') ||
      envStr('CS_AURORA_USER') ||
      envStr('CS_AURORA_PASS') ||
      envStr('WEBCCF_CLIENT_ID') ||
      envStr('WEBCCF_SOAP_USER')
  );
}

export function getUpstreamTransport(): UpstreamTransport {
  if (isAzureGatewayConfigured()) return 'azure_gateway';
  if (hasAnyDirectClearStarSecret()) return 'direct_clearstar';
  return 'unconfigured';
}

export function getAllowedAzureHosts(): string[] {
  const raw = envStr(
    'AZURE_MCP_ALLOWED_HOSTS',
    'azurewebsites.net,azurecontainerapps.io,azure-api.net,azurefd.net'
  );
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

export function getTenantMode(): TenantMode {
  const raw = envStr('TENANT_MODE', 'partner').toLowerCase();
  return raw === 'customer' ? 'customer' : 'partner';
}

export function getLockedCustomerId(): string {
  const raw = envStr('LOCKED_CUSTOMER_ID');
  if (!raw) return '';
  return CUSTOMER_ID_REGEX.test(raw) ? raw : '';
}

export function getDistributorId(): string {
  const raw = envStr('DISTRIBUTOR_ID');
  if (!raw) return '';
  return DISTRIBUTOR_ID_REGEX.test(raw) ? raw : '';
}

export function getBootstrapAdminEmail(): string {
  return envStr('BOOTSTRAP_ADMIN_EMAIL').toLowerCase();
}

export function getSafeExternalUrl(raw: string, fallback: string): string {
  const candidate = raw.trim() || fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:') return parsed.toString();
  } catch {
    // ignore invalid URL
  }
  return fallback;
}

export function getInstanceConfigSnapshot(): InstanceConfigSnapshot {
  const tenantMode = getTenantMode();
  const lockedCustomerId = getLockedCustomerId();
  const distributorId = getDistributorId();
  const prefixRaw = envStr('CUSTOMER_ID_PREFIX', 'SLLT_');
  const customerIdPrefix = /^[A-Z0-9]{2,10}_$/.test(prefixRaw) ? prefixRaw : 'SLLT_';

  const stripePortalConfigured =
    isAzureGatewayConfigured() || Boolean(envStr('STRIPE_CUSTOMER_PORTAL_URL'));

  return {
    brandName: envStr('BRAND_NAME', 'Screening Partner Portal').slice(0, 80),
    brandTagline: envStr(
      'BRAND_TAGLINE',
      'Drug Testing, Background Screening & Billing Workspace'
    ).slice(0, 140),
    supportPhone: envStr('SUPPORT_PHONE', '(866) 777-8667').slice(0, 40),
    supportEmail: envStr('SUPPORT_EMAIL', 'support@example.com').slice(0, 120),
    supportHours: envStr('SUPPORT_HOURS', 'Mon-Fri · 8:00 AM - 6:00 PM CT').slice(0, 80),
    tenantMode,
    lockedCustomerId,
    distributorId,
    customerIdPrefix,
    applicantPortalUrl: getSafeExternalUrl(
      envStr('APPLICANT_PORTAL_URL'),
      'https://www.screenmenow.com/'
    ),
    auroraB2bPortalUrl: getSafeExternalUrl(
      envStr('AURORA_B2B_PORTAL_URL'),
      'https://gateway.clearstar.net/'
    ),
    webccfPortalUrl: getSafeExternalUrl(
      envStr('WEBCCF_PORTAL_URL') || envStr('WEBCCF_BASE_URL'),
      'https://www.medicalreviewoffice.com/'
    ),
    stripeCustomerPortalConfigured: stripePortalConfigured,
    stripeConnectConfigured: Boolean(envStr('STRIPE_CONNECT_ACCOUNT_ID')),
    upstreamTransport: getUpstreamTransport(),
    allowSandboxSampleData: envStr('ALLOW_SANDBOX_SAMPLE_DATA', 'false').toLowerCase() === 'true',
    contractVersion: AZURE_GATEWAY_CONTRACT_VERSION,
  };
}
