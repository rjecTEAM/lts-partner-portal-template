import { z } from 'zod';
import {
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  type SanitizedAuroraCustomer,
  type SanitizedAuroraProfileSummary,
  type SanitizedAuroraServicePackage,
  type SanitizedOrderStatus,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from './errors.ts';
import {
  sanitizeAuroraCustomer,
  sanitizeAuroraProfileSummary,
  sanitizeAuroraServicePackage,
  sanitizeOrderStatus,
} from '../server/checkValve.ts';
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
export type AuroraListProfilesInput = z.infer<typeof AuroraListProfilesSchema>;
export type AuroraLookupInput = z.infer<typeof AuroraLookupSchema>;

function findFieldDeep(obj: unknown, candidates: string[]): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (candidates.some((c) => key.toLowerCase() === c.toLowerCase())) {
      if (typeof val === 'string' || typeof val === 'number') return String(val);
    }
    if (val && typeof val === 'object') {
      const nested = findFieldDeep(val, candidates);
      if (nested) return nested;
    }
  }
  return undefined;
}

function findArrayDeep(obj: unknown, candidates: string[]): Array<Record<string, unknown>> {
  if (Array.isArray(obj)) {
    return obj.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (!obj || typeof obj !== 'object') return [];
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (candidates.some((c) => key.toLowerCase() === c.toLowerCase())) {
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

async function fetchDirectAuroraJsonOrXml(
  endpointPath: string,
  params: Record<string, string | undefined>
): Promise<{ parsed: unknown; isTestGateway: boolean }> {
  assertSystemConfigured('aurora');

  const baseUrl = validateAllowlistedHttpsUrl(
    process.env.CS_GATEWAY_BASE_URL?.trim() || 'https://testgateway.clearstar.net',
    ['clearstar.net'],
    'ClearStar'
  );

  const boid = (process.env.CS_BOID ?? '').trim();
  const auroraUser = process.env.CS_AURORA_USER!.trim();
  const auroraPass = process.env.CS_AURORA_PASS!.trim();

  const endpoint = new URL(endpointPath, baseUrl);
  if (boid) endpoint.searchParams.set('boid', boid);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') endpoint.searchParams.set(k, v);
  }

  const basicAuth = Buffer.from(`${auroraUser}:${auroraPass}`).toString('base64');

  const response = await fetch(endpoint.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      Accept: 'application/json, text/xml',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 401 || response.status === 403) {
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
      error: `Aurora gateway returned HTTP ${response.status}.`,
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
 * Aurora Level 1 (Read-Only): Account / BOID / Distributor -> Customer List.
 */
export async function listDirectAuroraCustomers(
  rawInput: AuroraListCustomersInput
): Promise<SanitizedAuroraCustomer[]> {
  const input = AuroraListCustomersSchema.parse(rawInput);
  const path = sanitizeGatewayPath('CS_AURORA_CUSTOMERS_PATH', '/api/v1/customers');
  const { parsed } = await fetchDirectAuroraJsonOrXml(path, {
    distributorId: input.distributorId || undefined,
    search: input.search || undefined,
    limit: String(input.limit),
  });

  const rows = findArrayDeep(parsed, ['customers', 'customer', 'accounts', 'items', 'data']);
  return rows
    .slice(0, input.limit)
    .map((row) => sanitizeAuroraCustomer(row))
    .filter((row) => Boolean(row.customerId));
}

/**
 * Aurora Level 2a (Read-Only): Customer -> Active Service Package IDs.
 * Output feeds directly into ScreenMeNow to auto-fill valid serviceId options.
 */
export async function listDirectAuroraServices(
  rawInput: AuroraListServicesInput
): Promise<SanitizedAuroraServicePackage[]> {
  const input = AuroraListServicesSchema.parse(rawInput);
  const path = sanitizeGatewayPath('CS_AURORA_SERVICES_PATH', '/api/v1/customers/services');
  const { parsed } = await fetchDirectAuroraJsonOrXml(path, {
    customerId: input.customerId,
    distributorId: input.distributorId || undefined,
  });

  const rows = findArrayDeep(parsed, ['services', 'service', 'packages', 'items', 'data']);
  return rows
    .slice(0, 100)
    .map((row) => sanitizeAuroraServicePackage(input.customerId, row))
    .filter((row) => Boolean(row.serviceId));
}

/**
 * Aurora Level 2b (Read-Only): Customer -> Paginated 16-digit Profile # Summary List.
 * Eliminates manual Profile # typing and enables click-to-drill-down to Aurora Detail + WebCCF.
 */
export async function listDirectAuroraProfiles(
  rawInput: AuroraListProfilesInput
): Promise<SanitizedAuroraProfileSummary[]> {
  const input = AuroraListProfilesSchema.parse(rawInput);
  const path = sanitizeGatewayPath('CS_AURORA_PROFILES_PATH', '/api/v1/orders');
  const { parsed, isTestGateway } = await fetchDirectAuroraJsonOrXml(path, {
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
 * Aurora Level 3 (Read-Only): Single 16-digit Profile # -> Sanitized Detail & Milestones.
 * Write operations are permanently disabled. All PII & raw results are stripped
 * by sanitizeOrderStatus() before returning.
 */
export async function getDirectAuroraOrderStatus(
  rawInput: AuroraLookupInput
): Promise<SanitizedOrderStatus> {
  const input = AuroraLookupSchema.parse(rawInput);
  const path = sanitizeGatewayPath('CS_AURORA_STATUS_PATH', '/api/v1/orders/status');
  const { parsed, isTestGateway } = await fetchDirectAuroraJsonOrXml(path, {
    profileNumber: input.profileNumber,
    customerId: input.customerId,
    scope: input.scope,
  });

  const statusVal = findFieldDeep(parsed, ['status', 'orderStatus', 'state']) ?? 'in_progress';
  const stageVal =
    findFieldDeep(parsed, ['stage', 'step', 'milestone']) ??
    'Retrieved via Aurora (PII stripped)';
  const serviceVal = findFieldDeep(parsed, ['serviceId', 'service', 'packageId']) ?? 'standard';
  const milestones = findArrayDeep(parsed, ['milestones', 'steps', 'events', 'history']);

  return sanitizeOrderStatus({
    profileNumber: input.profileNumber,
    customerId: input.customerId,
    distributorId: input.distributorId ?? '',
    serviceId: serviceVal,
    status: statusVal,
    stage: stageVal,
    milestones,
    dryRun: isTestGateway,
  });
}
