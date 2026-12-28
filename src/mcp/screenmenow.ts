import crypto from 'node:crypto';
import { z } from 'zod';
import {
  ALLOWED_SERVICE_LANES,
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  SERVICE_ID_REGEX,
  type SanitizedInviteResult,
} from '../shared/types.ts';
import { assertSystemConfigured, FailClosedError } from './errors.ts';
import { sanitizeInviteResponse } from '../server/checkValve.ts';
import { escapeXml, parseSafeXml, validateAllowlistedHttpsUrl } from '../server/xmlSafe.ts';

export const ScreenMeNowInviteSchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z
    .string()
    .regex(DISTRIBUTOR_ID_REGEX, 'Distributor ID contains invalid characters.')
    .optional()
    .or(z.literal('')),
  serviceId: z.string().regex(SERVICE_ID_REGEX, 'Service ID contains invalid characters.'),
  laneId: z.enum(ALLOWED_SERVICE_LANES).default('workplace'),
  candidateEmail: z.string().email('Enter a valid candidate email address.').max(254),
  candidateLabel: z.string().trim().min(1).max(80).optional(),
});

export type ScreenMeNowInviteInput = z.infer<typeof ScreenMeNowInviteSchema>;

export function buildScreenMeNowLaunchUrl(
  customerId: string,
  serviceId: string,
  distributorId?: string
): string {
  const safeCustomerId = z.string().regex(CUSTOMER_ID_REGEX).parse(customerId);
  const safeServiceId = z.string().regex(SERVICE_ID_REGEX).parse(serviceId);
  const rawLogin =
    process.env.SMN_URL_LOGIN && process.env.SMN_URL_LOGIN.trim()
      ? process.env.SMN_URL_LOGIN.trim()
      : 'https://www.screenmenow.com/login.aspx';
  const base = validateAllowlistedHttpsUrl(
    rawLogin,
    ['screenmenow.com', 'clearstar.net'],
    'ClearStar'
  );
  base.searchParams.set('c', safeCustomerId);
  base.searchParams.set('s', safeServiceId);
  if (distributorId && DISTRIBUTOR_ID_REGEX.test(distributorId)) {
    base.searchParams.set('ref', distributorId);
  }
  return base.toString();
}

export async function sendDirectScreenMeNowInvite(
  rawInput: ScreenMeNowInviteInput
): Promise<SanitizedInviteResult> {
  // Fail closed with 403 whenever SMN_USER / SMN_PASS are unset
  assertSystemConfigured('screenmenow');

  const input = ScreenMeNowInviteSchema.parse(rawInput);
  const dryRun = (process.env.SMN_DRY_RUN ?? 'true').toLowerCase() !== 'false';
  const distributorId = input.distributorId ?? '';
  const launchUrl = buildScreenMeNowLaunchUrl(input.customerId, input.serviceId, distributorId);

  if (dryRun) {
    const refToken = crypto.randomBytes(4).toString('hex').toUpperCase();
    return sanitizeInviteResponse({
      requestId: `DRYRUN-${refToken}`,
      profileNumber: '',
      customerId: input.customerId,
      distributorId,
      serviceId: input.serviceId,
      laneId: input.laneId,
      launchUrl,
      status: 'dry_run_queued',
      stage: 'Dry run validated — no live ScreenMeNow order submitted',
      dryRun: true,
    });
  }

  const serviceUrl = validateAllowlistedHttpsUrl(
    process.env.SMN_SERVICE_URL?.trim() || 'https://www.screenmenow.com/services/sendrequest.asmx',
    ['screenmenow.com', 'clearstar.net'],
    'ClearStar'
  );

  const smnUser = process.env.SMN_USER!.trim();
  const smnPass = process.env.SMN_PASS!.trim();
  const boid = (process.env.CS_BOID ?? '').trim();

  const soapEnvelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:xsd="http://www.w3.org/2001/XMLSchema"
  xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <SendRequest xmlns="https://www.screenmenow.com/">
      <sUserName>${escapeXml(smnUser)}</sUserName>
      <sPassword>${escapeXml(smnPass)}</sPassword>
      <sBOID>${escapeXml(boid)}</sBOID>
      <sCustID>${escapeXml(input.customerId)}</sCustID>
      <sServiceID>${escapeXml(input.serviceId)}</sServiceID>
      <sApplicantEmail>${escapeXml(input.candidateEmail)}</sApplicantEmail>
    </SendRequest>
  </soap:Body>
</soap:Envelope>`;

  const response = await fetch(serviceUrl.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: 'https://www.screenmenow.com/SendRequest',
    },
    body: soapEnvelope,
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: 'screenmenow',
      error: `ScreenMeNow service returned HTTP ${response.status}.`,
    });
  }

  const xmlText = await response.text();
  const parsed = parseSafeXml(xmlText);
  const flatText = JSON.stringify(parsed);
  const profileMatch = flatText.match(/\b(\d{16})\b/);
  const requestId = `SMN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  return sanitizeInviteResponse({
    requestId,
    profileNumber: profileMatch?.[1] ?? '',
    customerId: input.customerId,
    distributorId,
    serviceId: input.serviceId,
    laneId: input.laneId,
    launchUrl,
    status: 'invite_sent',
    stage: profileMatch?.[1]
      ? 'Live invite sent — 16-digit Profile # issued'
      : 'Live invite submitted to ScreenMeNow',
    dryRun: false,
  });
}
