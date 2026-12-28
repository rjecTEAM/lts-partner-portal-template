import { z } from 'zod';
import {
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  PROFILE_NUMBER_REGEX,
  type SanitizedBarcodeResult,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from './errors.ts';
import { sanitizeBarcodeResponse } from '../server/checkValve.ts';
import { escapeXml, parseSafeXml, validateAllowlistedHttpsUrl } from '../server/xmlSafe.ts';

export const WebCcfBarcodeSchema = z.object({
  profileNumber: z.string().regex(PROFILE_NUMBER_REGEX, 'Profile # must be exactly 16 digits.'),
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z
    .string()
    .regex(DISTRIBUTOR_ID_REGEX)
    .optional()
    .or(z.literal('')),
});

export type WebCcfBarcodeInput = z.infer<typeof WebCcfBarcodeSchema>;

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
 * Isolated WebCCF / ClearMD MCP Module (OAuth + SOAP RegistrationID Barcode Only).
 * Never returns donor PII, SSN, DOB, full addresses, or lab/medical results.
 */
export async function lookupDirectWebCcfBarcode(
  rawInput: WebCcfBarcodeInput
): Promise<SanitizedBarcodeResult> {
  assertSystemConfigured('webccf');

  const input = WebCcfBarcodeSchema.parse(rawInput);
  const baseUrl = validateAllowlistedHttpsUrl(
    process.env.WEBCCF_BASE_URL?.trim() || 'https://widget.webccf.com',
    ['webccf.com', 'clearstar.net'],
    'WebCCF'
  );

  const clientId = process.env.WEBCCF_CLIENT_ID!.trim();
  const clientSecret = process.env.WEBCCF_CLIENT_SECRET!.trim();
  const soapUser = process.env.WEBCCF_SOAP_USER!.trim();
  const soapPass = process.env.WEBCCF_SOAP_PASS!.trim();

  const tokenUrl = new URL('/oauth/token', baseUrl);
  const tokenResp = await fetch(tokenUrl.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (tokenResp.status === 401 || tokenResp.status === 403) {
    throw new FailClosedError({
      status: 403,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: 'WebCCF OAuth rejected the configured client credentials (403).',
    });
  }

  if (!tokenResp.ok) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: `WebCCF OAuth returned HTTP ${tokenResp.status}.`,
    });
  }

  const tokenData = (await tokenResp.json()) as { access_token?: string };
  const accessToken = tokenData.access_token ?? '';

  const soapUrl = new URL('/services/registration.asmx', baseUrl);
  const soapEnvelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:xsd="http://www.w3.org/2001/XMLSchema"
  xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <GetRegistrationBarcode xmlns="https://widget.webccf.com/">
      <UserName>${escapeXml(soapUser)}</UserName>
      <Password>${escapeXml(soapPass)}</Password>
      <CustomerID>${escapeXml(input.customerId)}</CustomerID>
      <ProfileNumber>${escapeXml(input.profileNumber)}</ProfileNumber>
    </GetRegistrationBarcode>
  </soap:Body>
</soap:Envelope>`;

  const soapResp = await fetch(soapUrl.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: 'https://widget.webccf.com/GetRegistrationBarcode',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: soapEnvelope,
    signal: AbortSignal.timeout(15_000),
  });

  if (!soapResp.ok) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'webccf',
      error: `WebCCF barcode service returned HTTP ${soapResp.status}.`,
    });
  }

  const xmlText = await soapResp.text();
  const parsed = parseSafeXml(xmlText);

  const registrationId =
    findFieldDeep(parsed, ['RegistrationID', 'registrationId', 'barcode', 'ccfNumber']) ?? '';
  const statusVal =
    findFieldDeep(parsed, ['status', 'orderStatus', 'state']) ?? 'pending_collection';
  const stageVal =
    findFieldDeep(parsed, ['stage', 'milestone']) ??
    'WebCCF barcode lookup completed (PII stripped)';
  const expiresAt = findFieldDeep(parsed, ['expiresAt', 'expirationDate', 'expiry']) ?? '';

  return sanitizeBarcodeResponse({
    profileNumber: input.profileNumber,
    customerId: input.customerId,
    distributorId: input.distributorId ?? '',
    registrationId,
    status: statusVal,
    stage: stageVal,
    expiresAt,
    dryRun: false,
  });
}
