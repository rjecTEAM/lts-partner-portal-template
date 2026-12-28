import { z } from 'zod';
import {
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  type SanitizedOrderStatus,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from './errors.ts';
import { sanitizeOrderStatus } from '../server/checkValve.ts';
import { parseSafeXml, validateAllowlistedHttpsUrl } from '../server/xmlSafe.ts';

export const AuroraLookupSchema = z.object({
  profileNumber: z.string().regex(PROFILE_NUMBER_REGEX, 'Profile # must be exactly 16 digits.'),
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z
    .string()
    .regex(DISTRIBUTOR_ID_REGEX)
    .optional()
    .or(z.literal('')),
  scope: z.enum(['active', 'archived', 'all']).optional(),
});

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

/**
 * Isolated Aurora MCP Module (Strictly Read-Only).
 * Write operations are permanently disabled. All PII & raw results are stripped
 * by sanitizeOrderStatus() before returning.
 */
export async function getDirectAuroraOrderStatus(
  rawInput: AuroraLookupInput
): Promise<SanitizedOrderStatus> {
  assertSystemConfigured('aurora');

  const input = AuroraLookupSchema.parse(rawInput);
  const baseUrl = validateAllowlistedHttpsUrl(
    process.env.CS_GATEWAY_BASE_URL?.trim() || 'https://testgateway.clearstar.net',
    ['clearstar.net'],
    'ClearStar'
  );

  const boid = (process.env.CS_BOID ?? '').trim();
  const auroraUser = process.env.CS_AURORA_USER!.trim();
  const auroraPass = process.env.CS_AURORA_PASS!.trim();

  const endpoint = new URL('/api/v1/orders/status', baseUrl);
  endpoint.searchParams.set('profileNumber', input.profileNumber);
  endpoint.searchParams.set('customerId', input.customerId);
  if (input.scope) endpoint.searchParams.set('scope', input.scope);
  if (boid) endpoint.searchParams.set('boid', boid);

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
      error: 'Aurora gateway rejected the configured service credentials (403).',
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
  const parsed: Record<string, unknown> = contentType.includes('json')
    ? (JSON.parse(bodyText) as Record<string, unknown>)
    : parseSafeXml(bodyText);

  const statusVal = findFieldDeep(parsed, ['status', 'orderStatus', 'state']) ?? 'in_progress';
  const stageVal =
    findFieldDeep(parsed, ['stage', 'step', 'milestone']) ?? 'Retrieved via Aurora (PII stripped)';
  const serviceVal = findFieldDeep(parsed, ['serviceId', 'service', 'packageId']) ?? 'standard';

  return sanitizeOrderStatus({
    profileNumber: input.profileNumber,
    customerId: input.customerId,
    distributorId: input.distributorId ?? '',
    serviceId: serviceVal,
    status: statusVal,
    stage: stageVal,
    dryRun: baseUrl.hostname.includes('testgateway'),
  });
}
