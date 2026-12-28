import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CUSTOMER_ID_REGEX, PROFILE_NUMBER_REGEX, SERVICE_ID_REGEX } from '../shared/types.ts';
import {
  dispatchAuroraListCustomers,
  dispatchAuroraListProfiles,
  dispatchAuroraListServices,
  dispatchAuroraOrderStatus,
  dispatchAuroraServiceDetail,
} from '../server/gatewayClient.ts';

export interface ScopedAuroraMcpContext {
  customerId?: string;
  distributorId?: string;
  enforcePinnedCustomer: boolean;
}

/**
 * Standalone @modelcontextprotocol/sdk Server for ClearStar Aurora (Read-Only).
 * Registers the progressive drill-down tools from mcp/aurora.mcp.json scoped
 * strictly to the authenticated human user or Service Account context.
 */
export function createAuroraMcpServer(scope: ScopedAuroraMcpContext): McpServer {
  const server = new McpServer({
    name: 'clearstar-aurora-mcp',
    version: '1.1.0',
  });

  const resolveCustomer = (requested?: string): string => {
    if (scope.enforcePinnedCustomer) {
      if (!scope.customerId) {
        throw new Error('Caller is not assigned a ClearStar customerId.');
      }
      if (requested && requested !== scope.customerId) {
        throw new Error(`Cross-tenant access blocked. Caller is pinned to ${scope.customerId}.`);
      }
      return scope.customerId;
    }
    const target = requested || scope.customerId || '';
    if (!target) {
      throw new Error('Specify a valid customerId.');
    }
    return target;
  };

  server.tool(
    'aurora_list_customers',
    'Level 1 Drill-Down: Lists non-PII ClearStar customer accounts scoped to caller BOID / Distributor.',
    {
      search: z.string().trim().max(80).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ search, limit }) => {
      const customers = await dispatchAuroraListCustomers({
        distributorId: scope.distributorId ?? '',
        pinnedCustomerId: scope.enforcePinnedCustomer ? scope.customerId : undefined,
        search,
        limit: limit ?? 50,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ customers }, null, 2) }],
      };
    }
  );

  server.tool(
    'aurora_list_services',
    'Level 2a Drill-Down (ClearStar GetServices): Lists active sServiceNo packages/services (bIsPackage, sType, PkgSvc) for one customerId to auto-fill ScreenMeNow.',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
    },
    async ({ customerId }) => {
      const targetCustomer = resolveCustomer(customerId);
      const services = await dispatchAuroraListServices({
        customerId: targetCustomer,
        distributorId: scope.distributorId ?? '',
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ customerId: targetCustomer, services }, null, 2) }],
      };
    }
  );

  server.tool(
    'aurora_get_service_detail',
    'Level 2a Schema (ClearStar GetServiceDetail): Retrieves iFieldID, sColumnName, bRequired, and DD: dropdown options for an N/L service.',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      serviceId: z.string().regex(SERVICE_ID_REGEX),
    },
    async ({ customerId, serviceId }) => {
      const targetCustomer = resolveCustomer(customerId);
      const detail = await dispatchAuroraServiceDetail({
        customerId: targetCustomer,
        serviceId,
        distributorId: scope.distributorId ?? '',
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }],
      };
    }
  );

  server.tool(
    'aurora_list_profiles',
    'Level 2b Drill-Down: Lists non-PII 16-digit Profile # summary rows for one customerId.',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      scope: z.enum(['active', 'archived', 'all']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ customerId, scope: profileScope, limit }) => {
      const targetCustomer = resolveCustomer(customerId);
      const profiles = await dispatchAuroraListProfiles({
        customerId: targetCustomer,
        distributorId: scope.distributorId ?? '',
        scope: profileScope ?? 'active',
        limit: limit ?? 50,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ customerId: targetCustomer, profiles }, null, 2) }],
      };
    }
  );

  server.tool(
    'aurora_get_profile_detail',
    'Level 3 Drill-Down (ClearStar GetProfileDetail): Fetches non-PII status, official PassFailStatus (0/1/2/3), stage, and milestones for one 16-digit Profile #.',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
      scope: z.enum(['active', 'archived', 'all']).optional(),
    },
    async ({ customerId, profileNumber, scope: profileScope }) => {
      const targetCustomer = resolveCustomer(customerId);
      const detail = await dispatchAuroraOrderStatus({
        customerId: targetCustomer,
        distributorId: scope.distributorId ?? '',
        profileNumber,
        scope: profileScope,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }],
      };
    }
  );

  return server;
}
