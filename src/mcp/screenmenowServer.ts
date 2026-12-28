import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ALLOWED_SERVICE_LANES,
  CUSTOMER_ID_REGEX,
  SERVICE_ID_REGEX,
} from '../shared/types.ts';
import {
  dispatchScreenMeNowInvite,
  dispatchScreenMeNowLaunchUrl,
} from '../server/gatewayClient.ts';

export interface ScopedScreenMeNowMcpContext {
  customerId?: string;
  distributorId?: string;
  enforcePinnedCustomer: boolean;
}

/**
 * Standalone @modelcontextprotocol/sdk Server for ClearStar ScreenMeNow.
 * Consumes `customerId` and `serviceId` (`sServiceNo`) from Aurora MCP (`GetServices`)
 * and emits a 16-digit `profileNumber` back to Aurora (`GetProfileDetail`) and WebCCF.
 */
export function createScreenMeNowMcpServer(scope: ScopedScreenMeNowMcpContext): McpServer {
  const server = new McpServer({
    name: 'clearstar-screenmenow-mcp',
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
    'screenmenow_build_launch_url',
    'Generates an allowlisted ScreenMeNow applicant checkout link scoped to customerId + serviceId (from Aurora GetServices).',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      serviceId: z.string().regex(SERVICE_ID_REGEX),
      laneId: z.enum(ALLOWED_SERVICE_LANES).optional(),
    },
    async ({ customerId, serviceId, laneId }) => {
      const targetCustomer = resolveCustomer(customerId);
      const result = await dispatchScreenMeNowLaunchUrl({
        customerId: targetCustomer,
        distributorId: scope.distributorId ?? '',
        serviceId,
        laneId: laneId ?? 'workplace',
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'screenmenow_send_invite',
    'Invokes ClearStar SendRequestEmailWithNotification2 with forward-only applicant name/email (never stored in Firestore) and returns a sanitized 16-digit profileNumber.',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      serviceId: z.string().regex(SERVICE_ID_REGEX),
      laneId: z.enum(ALLOWED_SERVICE_LANES).optional(),
      firstName: z.string().trim().min(1).max(60),
      lastName: z.string().trim().min(1).max(60),
      candidateEmail: z.string().email().max(254),
      candidateLabel: z.string().trim().min(1).max(80).optional(),
    },
    async ({ customerId, serviceId, laneId, firstName, lastName, candidateEmail, candidateLabel }) => {
      const targetCustomer = resolveCustomer(customerId);
      const result = await dispatchScreenMeNowInvite({
        customerId: targetCustomer,
        distributorId: scope.distributorId ?? '',
        serviceId,
        laneId: laneId ?? 'workplace',
        firstName,
        lastName,
        candidateEmail,
        candidateLabel,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  return server;
}
