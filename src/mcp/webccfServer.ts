import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CUSTOMER_ID_REGEX, PROFILE_NUMBER_REGEX } from '../shared/types.ts';
import { dispatchWebCcfBarcode } from '../server/gatewayClient.ts';
import { testDirectWebCcfConnection } from './webccf.ts';
import { isAzureGatewayConfigured } from '../server/instanceConfig.ts';

export interface ScopedWebCcfMcpContext {
  customerId?: string;
  distributorId?: string;
  enforcePinnedCustomer: boolean;
}

/**
 * Standalone @modelcontextprotocol/sdk Server for WebCCF / Medical Review Office.
 * Consumes `customerId` + 16-digit `profileNumber` from Aurora / ScreenMeNow and
 * returns ONLY the non-PII `RegistrationID` clinic barcode pass and expiry date.
 */
export function createWebCcfMcpServer(scope: ScopedWebCcfMcpContext): McpServer {
  const server = new McpServer({
    name: 'clearstar-webccf-mcp',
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
    'webccf_barcode_lookup',
    'Fetches the sanitized WebCCF / Medical Review Office RegistrationID clinic barcode and expiration date for one 16-digit Profile #.',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
    },
    async ({ customerId, profileNumber }) => {
      const targetCustomer = resolveCustomer(customerId);
      const result = await dispatchWebCcfBarcode({
        customerId: targetCustomer,
        distributorId: scope.distributorId ?? '',
        profileNumber,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'webccf_test_connection',
    'Runs a zero-PII OAuth 2.0 handshake diagnostic against https://www.medicalreviewoffice.com (never returns secrets or tokens).',
    {},
    async () => {
      if (isAzureGatewayConfigured()) {
        const host = new URL(process.env.AZURE_MCP_GATEWAY_URL!.trim()).host;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  authMode: 'azure_gateway',
                  baseHost: host,
                  message: `WebCCF is routed through Hub-and-Spoke Azure MCP Gateway (${host}).`,
                },
                null,
                2
              ),
            },
          ],
        };
      }
      const diag = await testDirectWebCcfConnection();
      return {
        content: [{ type: 'text', text: JSON.stringify(diag, null, 2) }],
      };
    }
  );

  return server;
}
