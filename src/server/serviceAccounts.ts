import crypto from 'node:crypto';
import { z } from 'zod';
import {
  ALLOWED_MCPS,
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  type McpId,
} from '../shared/types.ts';
import { FailClosedError } from '../mcp/errors.ts';
import { getLockedCustomerId, getTenantMode } from './instanceConfig.ts';

export type ServiceAccountScopeType = 'platform' | 'distributor' | 'customer' | 'user';

export const ALLOWED_AURORA_TOOLS = [
  'aurora_list_customers',
  'aurora_list_services',
  'aurora_get_service_detail',
  'aurora_list_profiles',
  'aurora_get_profile_detail',
  'aurora_order_status',
] as const;

export const ALLOWED_MCP_TOOLS = [
  ...ALLOWED_AURORA_TOOLS,
  'screenmenow_build_launch_url',
  'screenmenow_send_invite',
  'webccf_barcode_lookup',
  'webccf_collection_sites',
] as const;

export type McpToolName = (typeof ALLOWED_MCP_TOOLS)[number];

const ServiceAccountSecretSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{2,64}$/),
  label: z.string().trim().min(1).max(120),
  /** Plain secret configured ONLY in Server Secrets / Azure Key Vault; hashed immediately in memory */
  token: z.string().min(16).max(256).optional(),
  /** Optional pre-hashed SHA-256 hex digest (64 lowercase hex chars) */
  tokenSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  scopeType: z.enum(['platform', 'distributor', 'customer', 'user']),
  distributorId: z.string().regex(DISTRIBUTOR_ID_REGEX).optional().or(z.literal('')),
  customerId: z.string().regex(CUSTOMER_ID_REGEX).optional().or(z.literal('')),
  boundUserUid: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional().or(z.literal('')),
  allowedMcps: z.array(z.enum(ALLOWED_MCPS)).min(1).max(3),
  allowedTools: z.array(z.enum(ALLOWED_MCP_TOOLS)).optional(),
  active: z.boolean().default(true),
  expiresAt: z.string().optional(),
});

export interface VerifiedServiceAccount {
  id: string;
  label: string;
  scopeType: ServiceAccountScopeType;
  distributorId: string;
  customerId: string;
  boundUserUid: string;
  allowedMcps: McpId[];
  allowedTools: McpToolName[];
  expiresAt?: string;
}

interface IndexedServiceAccount extends VerifiedServiceAccount {
  digest: Buffer;
  active: boolean;
}

function sha256Buffer(raw: string): Buffer {
  return crypto.createHash('sha256').update(raw, 'utf-8').digest();
}

/**
 * Parses scoped Service Accounts from process.env.MCP_SERVICE_ACCOUNTS_JSON
 * plus optional legacy process.env.MCP_AUTH_TOKEN.
 * Tokens are converted to SHA-256 digests so verification is always constant-time.
 */
function loadConfiguredServiceAccounts(): IndexedServiceAccount[] {
  const accounts: IndexedServiceAccount[] = [];

  const rawJson = process.env.MCP_SERVICE_ACCOUNTS_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      const list = z.array(ServiceAccountSecretSchema).max(100).parse(parsed);
      for (const item of list) {
        let digest: Buffer | null = null;
        if (item.tokenSha256) {
          digest = Buffer.from(item.tokenSha256, 'hex');
        } else if (item.token) {
          digest = sha256Buffer(item.token.trim());
        }
        if (!digest || digest.length !== 32) continue;

        accounts.push({
          id: item.id,
          label: item.label,
          scopeType: item.scopeType,
          distributorId: item.distributorId ?? '',
          customerId: item.customerId ?? '',
          boundUserUid: item.boundUserUid ?? '',
          allowedMcps: item.allowedMcps,
          allowedTools: item.allowedTools ?? [...ALLOWED_MCP_TOOLS],
          active: item.active,
          expiresAt: item.expiresAt,
          digest,
        });
      }
    } catch {
      // Fail closed if malformed JSON secret
      return [];
    }
  }

  // Backward-compatible single platform read-only token
  const legacyToken = process.env.MCP_AUTH_TOKEN?.trim();
  if (legacyToken) {
    accounts.push({
      id: 'legacy_mcp_token',
      label: 'Legacy Platform Read-Only Token',
      scopeType: 'platform',
      distributorId: '',
      customerId: '',
      boundUserUid: '',
      allowedMcps: ['aurora', 'webccf'],
      allowedTools: [...ALLOWED_AURORA_TOOLS, 'webccf_barcode_lookup'],
      active: true,
      digest: sha256Buffer(legacyToken),
    });
  }

  return accounts;
}

export function getServiceAccountDiagnostics(): {
  configuredCount: number;
  activeCount: number;
  hasLegacyToken: boolean;
} {
  const list = loadConfiguredServiceAccounts();
  const activeCount = list.filter((a) => {
    if (!a.active) return false;
    if (a.expiresAt && Date.now() > Date.parse(a.expiresAt)) return false;
    return true;
  }).length;
  return {
    configuredCount: list.length,
    activeCount,
    hasLegacyToken: Boolean(process.env.MCP_AUTH_TOKEN?.trim()),
  };
}

/**
 * Verifies a presented service account token using constant-time SHA-256 comparison.
 * Returns null if no active, unexpired service account matches.
 */
export function verifyServiceAccountToken(presentedToken: string | undefined): VerifiedServiceAccount | null {
  const token = presentedToken?.trim();
  if (!token) return null;

  const accounts = loadConfiguredServiceAccounts();
  if (accounts.length === 0) return null;

  const presentedDigest = sha256Buffer(token);
  let matched: IndexedServiceAccount | null = null;

  for (const acct of accounts) {
    if (acct.digest.length === presentedDigest.length && crypto.timingSafeEqual(acct.digest, presentedDigest)) {
      matched = acct;
    }
  }

  if (!matched || !matched.active) return null;
  if (matched.expiresAt) {
    const expiryMs = Date.parse(matched.expiresAt);
    if (Number.isNaN(expiryMs) || Date.now() > expiryMs) return null;
  }

  return {
    id: matched.id,
    label: matched.label,
    scopeType: matched.scopeType,
    distributorId: matched.distributorId,
    customerId: matched.customerId,
    boundUserUid: matched.boundUserUid,
    allowedMcps: matched.allowedMcps,
    allowedTools: matched.allowedTools,
    expiresAt: matched.expiresAt,
  };
}

/**
 * Enforces strict tenant, MCP, and tool boundaries for a verified Service Account.
 * Guarantees a customer-scoped or user-scoped service account can NEVER read cross-tenant data.
 */
export function assertServiceAccountPermission(params: {
  account: VerifiedServiceAccount;
  system: McpId;
  tool: McpToolName;
  requestedCustomerId?: string;
  requestedDistributorId?: string;
  requireCustomerId?: boolean;
}): { customerId: string; distributorId: string } {
  const { account, system, tool } = params;

  if (!account.allowedMcps.includes(system)) {
    throw new FailClosedError({
      status: 403,
      code: 'MCP_PERMISSION_DENIED',
      system,
      error: `Service account ${account.id} is not permitted to access ${system}.`,
    });
  }

  if (!account.allowedTools.includes(tool)) {
    throw new FailClosedError({
      status: 403,
      code: 'MCP_PERMISSION_DENIED',
      system,
      error: `Service account ${account.id} is not permitted to invoke tool ${tool}.`,
    });
  }

  const lockedCustomer = getTenantMode() === 'customer' ? getLockedCustomerId() : '';
  const pinnedCustomer = lockedCustomer || (account.scopeType === 'customer' || account.scopeType === 'user' ? account.customerId : '');

  if (pinnedCustomer) {
    if (params.requestedCustomerId && params.requestedCustomerId !== pinnedCustomer) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_MISMATCH',
        system,
        error: `Service account ${account.id} is hard-pinned to ${pinnedCustomer}. Cross-tenant access blocked.`,
      });
    }
    return {
      customerId: pinnedCustomer,
      distributorId: account.distributorId || params.requestedDistributorId || '',
    };
  }

  if (account.scopeType === 'distributor') {
    if (!account.distributorId) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_UNASSIGNED',
        system,
        error: `Distributor service account ${account.id} has no distributorId assigned.`,
      });
    }
    if (params.requestedDistributorId && params.requestedDistributorId !== account.distributorId) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_MISMATCH',
        system,
        error: `Service account ${account.id} is locked to distributor ${account.distributorId}.`,
      });
    }
  }

  const resolvedCustomerId = params.requestedCustomerId || account.customerId || '';
  if (params.requireCustomerId && !resolvedCustomerId) {
    throw new FailClosedError({
      status: 403,
      code: 'TENANT_UNASSIGNED',
      system,
      error: `Tool ${tool} requires a valid customerId.`,
    });
  }

  return {
    customerId: resolvedCustomerId,
    distributorId: account.distributorId || params.requestedDistributorId || '',
  };
}
