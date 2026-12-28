import { auth, isFirebaseConfigured } from './firebase';
import type {
  BillingPortalSessionResponse,
  BillingStatementEntry,
  CommissionLedgerEntry,
  DiagnosticsSnapshot,
  FailClosedPayload,
  InstanceConfigSnapshot,
  SanitizedAuroraCustomer,
  SanitizedAuroraProfileSummary,
  SanitizedAuroraServicePackage,
  SanitizedBarcodeResult,
  SanitizedInviteResult,
  SanitizedOrderStatus,
  ServiceLaneId,
} from '../shared/types';

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: FailClosedPayload };

export async function fetchInstanceConfig(): Promise<InstanceConfigSnapshot | null> {
  try {
    const resp = await fetch('/api/instance-config', { method: 'GET' });
    if (!resp.ok) return null;
    return (await resp.json()) as InstanceConfigSnapshot;
  } catch {
    return null;
  }
}

async function callProtectedEndpoint<T>(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: Record<string, unknown> } = {}
): Promise<ApiResult<T>> {
  if (!isFirebaseConfigured || !auth?.currentUser) {
    return {
      ok: false,
      error: {
        status: 401,
        code: 'UNAUTHENTICATED',
        error: 'You must be signed in to perform this action.',
      },
    };
  }

  let idToken = '';
  try {
    idToken = await auth.currentUser.getIdToken();
  } catch {
    return {
      ok: false,
      error: {
        status: 401,
        code: 'UNAUTHENTICATED',
        error: 'Could not retrieve Firebase authentication token.',
      },
    };
  }

  try {
    const response = await fetch(path, {
      method: options.method ?? 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });

    const json = (await response.json()) as unknown;
    if (!response.ok) {
      const payload = json as Partial<FailClosedPayload>;
      return {
        ok: false,
        error: {
          status: (response.status as 400 | 401 | 403 | 502) || 403,
          code: payload.code ?? 'UPSTREAM_ERROR',
          system: payload.system,
          missingEnvVars: Array.isArray(payload.missingEnvVars)
            ? payload.missingEnvVars
            : undefined,
          error: payload.error ?? `Request locked (HTTP ${response.status}).`,
        },
      };
    }

    return { ok: true, data: json as T };
  } catch {
    return {
      ok: false,
      error: {
        status: 502,
        code: 'UPSTREAM_ERROR',
        error: 'Unable to reach the portal server. Please try again.',
      },
    };
  }
}

export function fetchDiagnostics(): Promise<ApiResult<DiagnosticsSnapshot>> {
  return callProtectedEndpoint<DiagnosticsSnapshot>('/api/mcp/diagnostics', {
    method: 'GET',
  });
}

export interface LaunchUrlResponse {
  customerId: string;
  distributorId: string;
  serviceId: string;
  laneId: ServiceLaneId;
  launchUrl: string;
  dryRun: boolean;
}

export function requestScreenMeNowLaunchUrl(params: {
  customerId?: string;
  serviceId: string;
  laneId: ServiceLaneId;
}): Promise<ApiResult<LaunchUrlResponse>> {
  return callProtectedEndpoint<LaunchUrlResponse>('/api/mcp/screenmenow/launch-url', {
    method: 'POST',
    body: params,
  });
}

export function submitScreenMeNowInvite(params: {
  customerId?: string;
  serviceId: string;
  laneId: ServiceLaneId;
  candidateEmail: string;
  candidateLabel?: string;
}): Promise<ApiResult<SanitizedInviteResult>> {
  return callProtectedEndpoint<SanitizedInviteResult>('/api/mcp/screenmenow/invite', {
    method: 'POST',
    body: params,
  });
}

export function fetchAuroraCustomers(params: {
  distributorId?: string;
  search?: string;
  limit?: number;
} = {}): Promise<ApiResult<{ customers: SanitizedAuroraCustomer[]; distributorId: string }>> {
  return callProtectedEndpoint<{ customers: SanitizedAuroraCustomer[]; distributorId: string }>(
    '/api/mcp/aurora/customers',
    { method: 'POST', body: params }
  );
}

export function fetchAuroraServices(params: {
  customerId?: string;
}): Promise<ApiResult<{ customerId: string; services: SanitizedAuroraServicePackage[] }>> {
  return callProtectedEndpoint<{ customerId: string; services: SanitizedAuroraServicePackage[] }>(
    '/api/mcp/aurora/services',
    { method: 'POST', body: params }
  );
}

export function fetchAuroraProfiles(params: {
  customerId?: string;
  scope?: 'active' | 'archived' | 'all';
  limit?: number;
}): Promise<
  ApiResult<{
    customerId: string;
    scope: 'active' | 'archived' | 'all';
    profiles: SanitizedAuroraProfileSummary[];
  }>
> {
  return callProtectedEndpoint<{
    customerId: string;
    scope: 'active' | 'archived' | 'all';
    profiles: SanitizedAuroraProfileSummary[];
  }>('/api/mcp/aurora/profiles', { method: 'POST', body: params });
}

export interface AuroraConnectionTestResponse {
  ok: boolean;
  authMode: 'oauth_client_credentials' | 'basic_legacy' | 'azure_gateway' | 'unconfigured';
  gatewayHost: string;
  tokenEndpointPath: string;
  boidConfigured: boolean;
  tokenAcquired: boolean;
  expiresInSeconds?: number;
  upstreamStatus?: number;
  message: string;
  testedAt: string;
}

export function testAuroraOAuthConnection(): Promise<ApiResult<AuroraConnectionTestResponse>> {
  return callProtectedEndpoint<AuroraConnectionTestResponse>('/api/mcp/aurora/test-connection', {
    method: 'POST',
    body: {},
  });
}

export function fetchAuroraStatus(params: {
  customerId?: string;
  profileNumber: string;
  scope?: 'active' | 'archived' | 'all';
}): Promise<ApiResult<SanitizedOrderStatus>> {
  return callProtectedEndpoint<SanitizedOrderStatus>('/api/mcp/aurora/status', {
    method: 'POST',
    body: params,
  });
}

export function fetchWebCcfBarcode(params: {
  customerId?: string;
  profileNumber: string;
}): Promise<ApiResult<SanitizedBarcodeResult>> {
  return callProtectedEndpoint<SanitizedBarcodeResult>('/api/mcp/webccf/barcode', {
    method: 'POST',
    body: params,
  });
}

export function requestStripeBillingPortal(params: {
  customerId?: string;
  returnUrl?: string;
}): Promise<ApiResult<BillingPortalSessionResponse>> {
  return callProtectedEndpoint<BillingPortalSessionResponse>('/api/billing/portal-session', {
    method: 'POST',
    body: params,
  });
}

export interface BillingReconcileResult {
  statements: BillingStatementEntry[];
  commissions: CommissionLedgerEntry[];
  syncedAt: string;
}

export function requestBillingReconciliation(params: {
  customerId?: string;
}): Promise<ApiResult<BillingReconcileResult>> {
  return callProtectedEndpoint<BillingReconcileResult>('/api/billing/reconcile', {
    method: 'POST',
    body: params,
  });
}
