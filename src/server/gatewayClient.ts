import crypto from 'node:crypto';
import {
  AZURE_GATEWAY_CONTRACT_VERSION,
  type BillingPortalSessionResponse,
  type BillingStatementEntry,
  type CommissionLedgerEntry,
  type McpId,
  type SanitizedAuroraCustomer,
  type SanitizedAuroraProfileSummary,
  type SanitizedAuroraServiceDetail,
  type SanitizedAuroraServicePackage,
  type SanitizedBarcodeResult,
  type SanitizedCollectionSite,
  type SanitizedInviteResult,
  type SanitizedOrderStatus,
  type ServiceLaneId,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from '../mcp/errors.ts';
import {
  buildScreenMeNowLaunchUrl,
  sendDirectScreenMeNowInvite,
  type ScreenMeNowInviteInput,
} from '../mcp/screenmenow.ts';
import {
  getDirectAuroraOrderStatus,
  getDirectAuroraServiceDetail,
  listDirectAuroraCustomers,
  listDirectAuroraProfiles,
  listDirectAuroraServices,
  type AuroraListCustomersInput,
  type AuroraListProfilesInput,
  type AuroraListServicesInput,
  type AuroraLookupInput,
  type AuroraServiceDetailInput,
} from '../mcp/aurora.ts';
import {
  lookupDirectWebCcfBarcode,
  lookupDirectWebCcfCollectionSites,
  type WebCcfBarcodeInput,
  type WebCcfCollectionSitesInput,
} from '../mcp/webccf.ts';
import {
  sanitizeAuroraCustomer,
  sanitizeAuroraProfileSummary,
  sanitizeAuroraServiceFieldDefinition,
  sanitizeAuroraServicePackage,
  sanitizeBarcodeResponse,
  sanitizeBillingStatementRow,
  sanitizeCollectionSite,
  sanitizeCommissionLedgerRow,
  sanitizeInviteResponse,
  sanitizeOrderStatus,
} from './checkValve.ts';
import {
  getAllowedAzureHosts,
  getTenantMode,
  isAzureGatewayConfigured,
} from './instanceConfig.ts';
import { validateAllowlistedHttpsUrl } from './xmlSafe.ts';

function getAzureGatewayBaseUrl(): URL {
  const raw = process.env.AZURE_MCP_GATEWAY_URL?.trim() ?? '';
  if (!raw) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system: 'azure_gateway',
      missingEnvVars: ['AZURE_MCP_GATEWAY_URL', 'AZURE_MCP_API_KEY'],
      error: 'Azure MCP Gateway is locked (403). Configure AZURE_MCP_GATEWAY_URL and AZURE_MCP_API_KEY.',
    });
  }
  return validateAllowlistedHttpsUrl(raw, getAllowedAzureHosts(), 'Azure MCP Gateway');
}

async function callAzureGateway<T>(params: {
  path: string;
  system: McpId | 'billing' | 'azure_gateway';
  customerId: string;
  distributorId: string;
  body: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<T> {
  const baseUrl = getAzureGatewayBaseUrl();
  const apiKey = process.env.AZURE_MCP_API_KEY?.trim();
  if (!apiKey) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system: params.system,
      missingEnvVars: ['AZURE_MCP_API_KEY'],
      error: 'Azure MCP Gateway is locked (403). Missing AZURE_MCP_API_KEY.',
    });
  }

  const endpoint = new URL(params.path, baseUrl);
  const response = await fetch(endpoint.toString(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-LTS-Contract-Version': AZURE_GATEWAY_CONTRACT_VERSION,
      'X-LTS-Tenant-Mode': getTenantMode(),
      'X-LTS-Customer-Id': params.customerId,
      ...(params.distributorId ? { 'X-LTS-Distributor-Id': params.distributorId } : {}),
      'X-LTS-Idempotency-Key': params.idempotencyKey || crypto.randomUUID(),
    },
    body: JSON.stringify(params.body),
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 401 || response.status === 403) {
    throw new FailClosedError({
      status: 403,
      code: 'UPSTREAM_ERROR',
      system: params.system,
      error: 'Azure MCP Gateway rejected this instance API key or tenant scope (403).',
    });
  }

  if (!response.ok) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: params.system,
      error: `Azure MCP Gateway returned HTTP ${response.status}.`,
    });
  }

  return (await response.json()) as T;
}

export interface AzureHubPingResult {
  ok: boolean;
  host: string;
  upstreamStatus?: number;
  systems?: { aurora?: boolean; screenmenow?: boolean; webccf?: boolean };
  message: string;
  testedAt: string;
}

/**
 * Live ping against `GET ${AZURE_MCP_GATEWAY_URL}/v1/health` with `Bearer ${AZURE_MCP_API_KEY}`.
 */
export async function pingAzureGateway(): Promise<AzureHubPingResult> {
  const testedAt = new Date().toISOString();
  const baseUrl = getAzureGatewayBaseUrl();
  const apiKey = process.env.AZURE_MCP_API_KEY?.trim() ?? '';
  const endpoint = new URL('/v1/health', baseUrl);
  try {
    const resp = await fetch(endpoint.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'X-LTS-Contract-Version': AZURE_GATEWAY_CONTRACT_VERSION,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        host: baseUrl.host,
        upstreamStatus: resp.status,
        message: `Azure MCP Hub (${baseUrl.host}) rejected AZURE_MCP_API_KEY (HTTP ${resp.status}).`,
        testedAt,
      };
    }
    if (!resp.ok) {
      return {
        ok: false,
        host: baseUrl.host,
        upstreamStatus: resp.status,
        message: `Azure MCP Hub (${baseUrl.host}/v1/health) returned HTTP ${resp.status}.`,
        testedAt,
      };
    }
    const data = (await resp.json()) as {
      ok?: boolean;
      systems?: { aurora?: boolean; screenmenow?: boolean; webccf?: boolean };
    };
    return {
      ok: data.ok !== false,
      host: baseUrl.host,
      upstreamStatus: 200,
      systems: data.systems,
      message: `Live ping succeeded against Azure MCP Hub (${baseUrl.host}).`,
      testedAt,
    };
  } catch (err) {
    return {
      ok: false,
      host: baseUrl.host,
      upstreamStatus: 502,
      message: err instanceof Error ? err.message : `Could not reach Azure MCP Hub (${baseUrl.host}).`,
      testedAt,
    };
  }
}

export async function dispatchScreenMeNowLaunchUrl(params: {
  customerId: string;
  distributorId: string;
  serviceId: string;
  laneId: ServiceLaneId;
}): Promise<{
  customerId: string;
  distributorId: string;
  serviceId: string;
  laneId: ServiceLaneId;
  launchUrl: string;
  dryRun: boolean;
}> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<Record<string, unknown>>({
      path: '/v1/screenmenow/launch-url',
      system: 'screenmenow',
      customerId: params.customerId,
      distributorId: params.distributorId,
      body: {
        customerId: params.customerId,
        distributorId: params.distributorId,
        serviceId: params.serviceId,
        laneId: params.laneId,
      },
    });

    const launchUrl = validateAllowlistedHttpsUrl(
      String(raw.launchUrl ?? ''),
      ['screenmenow.com', 'clearstar.net'],
      'ClearStar'
    ).toString();

    return {
      customerId: params.customerId,
      distributorId: params.distributorId,
      serviceId: params.serviceId,
      laneId: params.laneId,
      launchUrl,
      dryRun: Boolean(raw.dryRun),
    };
  }

  assertSystemConfigured('screenmenow');
  const launchUrl = buildScreenMeNowLaunchUrl(
    params.customerId,
    params.serviceId,
    params.distributorId
  );
  const dryRun = (process.env.SMN_DRY_RUN ?? 'true').toLowerCase() !== 'false';
  return {
    customerId: params.customerId,
    distributorId: params.distributorId,
    serviceId: params.serviceId,
    laneId: params.laneId,
    launchUrl,
    dryRun,
  };
}

export async function dispatchScreenMeNowInvite(
  input: ScreenMeNowInviteInput
): Promise<SanitizedInviteResult> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<Record<string, unknown>>({
      path: '/v1/screenmenow/invite',
      system: 'screenmenow',
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      body: {
        customerId: input.customerId,
        distributorId: input.distributorId ?? '',
        serviceId: input.serviceId,
        laneId: input.laneId,
        firstName: input.firstName,
        lastName: input.lastName,
        candidateEmail: input.candidateEmail,
        candidateLabel: input.candidateLabel,
      },
    });

    // Defense-in-depth: still run the local One-Way Check Valve
    return sanitizeInviteResponse({
      requestId: raw.requestId || `AZ-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      profileNumber: raw.profileNumber,
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      serviceId: raw.serviceId || input.serviceId,
      laneId: raw.laneId || input.laneId,
      launchUrl: raw.launchUrl,
      status: raw.status || 'invite_sent',
      stage: raw.stage || 'Submitted via Azure MCP Gateway',
      dryRun: Boolean(raw.dryRun),
    });
  }

  return sendDirectScreenMeNowInvite(input);
}

export async function dispatchAuroraListCustomers(
  input: AuroraListCustomersInput & { pinnedCustomerId?: string }
): Promise<SanitizedAuroraCustomer[]> {
  let rows: SanitizedAuroraCustomer[];
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<{ customers?: Array<Record<string, unknown>> }>({
      path: '/v1/aurora/customers',
      system: 'aurora',
      customerId: input.pinnedCustomerId ?? '',
      distributorId: input.distributorId ?? '',
      body: {
        distributorId: input.distributorId ?? '',
        search: input.search,
        limit: input.limit,
      },
    });
    rows = Array.isArray(raw.customers)
      ? raw.customers.map((r) => sanitizeAuroraCustomer(r)).filter((r) => Boolean(r.customerId))
      : [];
  } else {
    rows = await listDirectAuroraCustomers({
      distributorId: input.distributorId,
      search: input.search,
      limit: input.limit,
    });
  }

  if (input.pinnedCustomerId) {
    return rows.filter((r) => r.customerId === input.pinnedCustomerId);
  }
  return rows;
}

export async function dispatchAuroraListServices(
  input: AuroraListServicesInput
): Promise<SanitizedAuroraServicePackage[]> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<{ services?: Array<Record<string, unknown>> }>({
      path: '/v1/aurora/services',
      system: 'aurora',
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      body: {
        customerId: input.customerId,
        distributorId: input.distributorId ?? '',
      },
    });
    return Array.isArray(raw.services)
      ? raw.services
          .map((r) => sanitizeAuroraServicePackage(input.customerId, r))
          .filter((r) => Boolean(r.serviceId))
      : [];
  }
  return listDirectAuroraServices(input);
}

export async function dispatchAuroraServiceDetail(
  input: AuroraServiceDetailInput
): Promise<SanitizedAuroraServiceDetail> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<{ fields?: Array<Record<string, unknown>> }>({
      path: '/v1/aurora/service-detail',
      system: 'aurora',
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      body: {
        customerId: input.customerId,
        serviceId: input.serviceId,
        distributorId: input.distributorId ?? '',
      },
    });
    const fields = Array.isArray(raw.fields)
      ? raw.fields
          .map((f) => sanitizeAuroraServiceFieldDefinition(f))
          .filter((f): f is NonNullable<typeof f> => f !== null)
      : [];
    return {
      customerId: input.customerId,
      serviceId: input.serviceId,
      fields,
      recommendedMapping: 'sOrderFieldsXML',
      updatedAt: new Date().toISOString(),
    };
  }
  return getDirectAuroraServiceDetail(input);
}

export async function dispatchAuroraListProfiles(
  input: AuroraListProfilesInput
): Promise<SanitizedAuroraProfileSummary[]> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<{ profiles?: Array<Record<string, unknown>> }>({
      path: '/v1/aurora/profiles',
      system: 'aurora',
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      body: {
        customerId: input.customerId,
        distributorId: input.distributorId ?? '',
        scope: input.scope,
        limit: input.limit,
      },
    });
    return Array.isArray(raw.profiles)
      ? raw.profiles
          .map((r) =>
            sanitizeAuroraProfileSummary(input.customerId, input.distributorId ?? '', r)
          )
          .filter((r) => r.profileNumber.length === 16)
      : [];
  }
  return listDirectAuroraProfiles(input);
}

export async function dispatchAuroraOrderStatus(
  input: AuroraLookupInput
): Promise<SanitizedOrderStatus> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<Record<string, unknown>>({
      path: '/v1/aurora/status',
      system: 'aurora',
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      body: {
        customerId: input.customerId,
        distributorId: input.distributorId ?? '',
        profileNumber: input.profileNumber,
        scope: input.scope ?? 'active',
      },
    });

    return sanitizeOrderStatus({
      profileNumber: input.profileNumber,
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      serviceId: raw.serviceId,
      status: raw.status,
      passFailStatus: raw.passFailScore ?? raw.passFailStatus ?? raw.PassFailStatus,
      stage: raw.stage || 'Verified via Azure MCP Gateway',
      milestones: raw.milestones,
      dryRun: Boolean(raw.dryRun),
    });
  }

  return getDirectAuroraOrderStatus(input);
}

export async function dispatchWebCcfBarcode(
  input: WebCcfBarcodeInput
): Promise<SanitizedBarcodeResult> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<Record<string, unknown>>({
      path: '/v1/webccf/barcode',
      system: 'webccf',
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      body: {
        customerId: input.customerId,
        distributorId: input.distributorId ?? '',
        profileNumber: input.profileNumber,
        registrationId: input.registrationId,
      },
    });

    return sanitizeBarcodeResponse({
      profileNumber: input.profileNumber,
      customerId: input.customerId,
      distributorId: input.distributorId ?? '',
      registrationId: raw.registrationId,
      status: raw.status,
      stage: raw.stage || 'Retrieved via Azure MCP Gateway (PII stripped)',
      expiresAt: raw.expiresAt,
      dryRun: Boolean(raw.dryRun),
    });
  }

  return lookupDirectWebCcfBarcode(input);
}

export async function dispatchWebCcfCollectionSites(
  input: WebCcfCollectionSitesInput
): Promise<SanitizedCollectionSite[]> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<{ sites?: Array<Record<string, unknown>> }>({
      path: '/v1/webccf/collection-sites',
      system: 'webccf',
      customerId: input.customerId,
      distributorId: '',
      body: {
        customerId: input.customerId,
        registrationId: input.registrationId,
        zipcode: input.zipcode,
        distance: input.distance,
      },
    });
    return Array.isArray(raw.sites)
      ? raw.sites
          .map((s) => sanitizeCollectionSite(s))
          .filter((s): s is SanitizedCollectionSite => s !== null)
      : [];
  }
  return lookupDirectWebCcfCollectionSites(input);
}

/**
 * Returns a Stripe Customer Portal link for the active customer.
 * - Preferred: Azure MCP Gateway mints a short-lived Stripe Billing Portal session
 *   using LTS's single master Stripe key stored in Azure Key Vault.
 * - Fallback: Static Stripe Customer Portal login URL (magic-link email login, zero secrets in browser).
 * - Otherwise: Fails closed with HTTP 403.
 */
export async function dispatchStripePortalSession(params: {
  customerId: string;
  distributorId: string;
  returnUrl?: string;
}): Promise<BillingPortalSessionResponse> {
  if (isAzureGatewayConfigured()) {
    const raw = await callAzureGateway<Record<string, unknown>>({
      path: '/v1/billing/portal-session',
      system: 'billing',
      customerId: params.customerId,
      distributorId: params.distributorId,
      body: {
        customerId: params.customerId,
        distributorId: params.distributorId,
        returnUrl: params.returnUrl,
      },
    });

    const portalUrl = validateAllowlistedHttpsUrl(
      String(raw.portalUrl ?? ''),
      ['stripe.com'],
      'Stripe Customer Portal'
    ).toString();

    return {
      customerId: params.customerId,
      portalUrl,
      source: 'azure_gateway',
      expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : undefined,
    };
  }

  const staticUrl = process.env.STRIPE_CUSTOMER_PORTAL_URL?.trim();
  if (staticUrl) {
    const validated = validateAllowlistedHttpsUrl(
      staticUrl,
      ['stripe.com'],
      'Stripe Customer Portal'
    ).toString();
    return {
      customerId: params.customerId,
      portalUrl: validated,
      source: 'static_portal_link',
    };
  }

  throw new FailClosedError({
    status: 403,
    code: 'SYSTEM_UNCONFIGURED',
    system: 'billing',
    missingEnvVars: [
      'AZURE_MCP_GATEWAY_URL + AZURE_MCP_API_KEY (or STRIPE_CUSTOMER_PORTAL_URL)',
    ],
    error:
      'Stripe Customer Portal is locked (403). Configure Azure MCP Gateway or STRIPE_CUSTOMER_PORTAL_URL in Server Secrets.',
  });
}

export interface ReconcileBillingResponse {
  statements: BillingStatementEntry[];
  commissions: CommissionLedgerEntry[];
  syncedAt: string;
}

/**
 * Fetches reconciled Aurora + Single-Stripe-Key billing & Stripe Connect Transfer
 * profit-share rows from the Hub-and-Spoke Azure MCP Gateway.
 */
export async function dispatchBillingReconciliation(params: {
  customerId: string;
  distributorId: string;
  includeCommissions: boolean;
}): Promise<ReconcileBillingResponse> {
  if (!isAzureGatewayConfigured()) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system: 'billing',
      missingEnvVars: ['AZURE_MCP_GATEWAY_URL', 'AZURE_MCP_API_KEY'],
      error:
        'Live Azure Stripe/Aurora reconciliation is locked (403) until AZURE_MCP_GATEWAY_URL and AZURE_MCP_API_KEY are configured.',
    });
  }

  const raw = await callAzureGateway<{
    statements?: Array<Record<string, unknown>>;
    commissions?: Array<Record<string, unknown>>;
    syncedAt?: string;
  }>({
    path: '/v1/billing/reconcile',
    system: 'billing',
    customerId: params.customerId,
    distributorId: params.distributorId,
    body: {
      customerId: params.customerId,
      distributorId: params.distributorId,
      includeCommissions: params.includeCommissions,
    },
  });

  const statements = Array.isArray(raw.statements)
    ? raw.statements.map((row) => sanitizeBillingStatementRow(row))
    : [];
  const commissions =
    params.includeCommissions && Array.isArray(raw.commissions)
      ? raw.commissions.map((row) => sanitizeCommissionLedgerRow(row))
      : [];

  return {
    statements,
    commissions,
    syncedAt: typeof raw.syncedAt === 'string' ? raw.syncedAt : new Date().toISOString(),
  };
}
