import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ALLOWED_COLLECTION_SITE_DISTANCES,
  CUSTOMER_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  type CollectionSiteDistance,
} from '../shared/types.ts';
import {
  dispatchWebCcfBarcode,
  dispatchWebCcfCollectionSites,
} from '../server/gatewayClient.ts';
import { testDirectWebCcfConnection } from './webccf.ts';
import { isAzureGatewayConfigured } from '../server/instanceConfig.ts';

export interface ScopedWebCcfMcpContext {
  customerId?: string;
  distributorId?: string;
  enforcePinnedCustomer: boolean;
}

/**
 * Standalone @modelcontextprotocol/sdk Server for ClearMD / WebCCF.
 * Uses ClearStar's confirmed read-only `/Results/api/Results?registrationId=` endpoint,
 * `/authorization/token` OAuth on `widget.webccf.com` / `testelb.webccf.com`, and
 * existing-registration Collection Sites lookup.
 */
export function createWebCcfMcpServer(scope: ScopedWebCcfMcpContext): McpServer {
  const server = new McpServer({
    name: 'clearstar-webccf-mcp',
    version: '1.2.0',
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
    'Calls ClearStar ClearMD read-only GET /Results/api/Results?registrationId= to return non-PII barcode status (unused/collected/expired) and expiration date.',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      profileNumber: z.string().regex(PROFILE_NUMBER_REGEX),
      registrationId: z.string().trim().max(64).optional(),
    },
    async ({ customerId, profileNumber, registrationId }) => {
      const targetCustomer = resolveCustomer(customerId);
      const result = await dispatchWebCcfBarcode({
        customerId: targetCustomer,
        distributorId: scope.distributorId ?? '',
        profileNumber,
        registrationId,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'webccf_collection_sites',
    'Calls ClearMD GET /RegistrationService/api/v1/registrations/{RegistrationId}/collectionSites (requires an existing RegistrationId; distance must be 10, 20, 35, 50, or 99 miles).',
    {
      customerId: z.string().regex(CUSTOMER_ID_REGEX).optional(),
      registrationId: z.string().trim().min(1).max(64),
      zipcode: z.string().regex(/^\d{5}$/),
      distance: z
        .number()
        .int()
        .refine((d): d is CollectionSiteDistance =>
          (ALLOWED_COLLECTION_SITE_DISTANCES as readonly number[]).includes(d)
        )
        .optional(),
    },
    async ({ customerId, registrationId, zipcode, distance }) => {
      const targetCustomer = resolveCustomer(customerId);
      const sites = await dispatchWebCcfCollectionSites({
        customerId: targetCustomer,
        registrationId,
        zipcode,
        distance: distance ?? 20,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ registrationId, sites }, null, 2) }],
      };
    }
  );

  server.tool(
    'webccf_test_connection',
    'Runs a zero-PII OAuth 2.0 handshake diagnostic against /authorization/token (never returns secrets or tokens).',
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
