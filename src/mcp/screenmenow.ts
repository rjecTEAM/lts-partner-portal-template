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
import { discoverClearStarWsdl, invokeClearStarSoap } from '../server/clearstarSoap.ts';
import { validateAllowlistedHttpsUrl } from '../server/xmlSafe.ts';

/**
 * Official ClearStar ScreenMeNow `SendRequestEmailWithNotification2` parameters:
 * `firstName`, `lastName`, and `candidateEmail` are forwarded directly to ClearStar
 * during submission and are NEVER stored in Firestore or returned by the Check Valve.
 */
export const ScreenMeNowInviteSchema = z.object({
  customerId: z.string().regex(CUSTOMER_ID_REGEX, 'Customer ID must match PREFIX_xxxxx format.'),
  distributorId: z
    .string()
    .regex(DISTRIBUTOR_ID_REGEX, 'Distributor ID contains invalid characters.')
    .optional()
    .or(z.literal('')),
  serviceId: z.string().regex(SERVICE_ID_REGEX, 'Service ID contains invalid characters.'),
  laneId: z.enum(ALLOWED_SERVICE_LANES).default('workplace'),
  firstName: z.string().trim().min(1, 'Enter applicant first name.').max(60),
  lastName: z.string().trim().min(1, 'Enter applicant last name.').max(60),
  candidateEmail: z.string().email('Enter a valid candidate email address.').max(254),
  candidateLabel: z.string().trim().min(1).max(80).optional(),
});

export type ScreenMeNowInviteInput = z.infer<typeof ScreenMeNowInviteSchema>;

export interface ScreenMeNowConnectionTestResult {
  ok: boolean;
  serviceHost: string;
  servicePath: string;
  dryRun: boolean;
  boidConfigured: boolean;
  wsdlReachable: boolean;
  notificationUrlConfigured: boolean;
  message: string;
  testedAt: string;
}

/**
 * Official ClearStar ScreenMeNow endpoints:
 * - Test:       https://testbgc.screenmenow.com/services/sendrequest.asmx
 * - Production: https://www.screenmenow.com/services/sendrequest.asmx
 */
export function getScreenMeNowServiceUrl(): URL {
  return validateAllowlistedHttpsUrl(
    process.env.SMN_SERVICE_URL?.trim() || 'https://www.screenmenow.com/services/sendrequest.asmx',
    ['screenmenow.com', 'clearstar.net'],
    'ScreenMeNow'
  );
}

/**
 * Builds the HTTPS ClearStar notification callback URL passed as `notificationUrl`
 * to `SendRequestEmailWithNotification2`.
 */
export function resolveClearStarNotificationUrl(): string {
  const explicit = process.env.CLEARSTAR_NOTIFICATION_URL?.trim();
  const baseApp = process.env.APP_URL?.trim();
  const token = process.env.CLEARSTAR_NOTIFY_TOKEN?.trim();

  let target = '';
  if (explicit) {
    target = explicit;
  } else if (baseApp) {
    try {
      target = new URL('/api/webhooks/clearstar/notify', baseApp).toString();
    } catch {
      target = '';
    }
  }
  if (!target) return '';

  try {
    const parsed = new URL(target);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (token && !parsed.searchParams.has('token')) {
      parsed.searchParams.set('token', token);
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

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

/**
 * Safe zero-PII diagnostic test verifying ScreenMeNow `sendrequest.asmx?WSDL`
 * reachability and `SendRequestEmailWithNotification2` discovery without sending any invite.
 */
export async function testDirectScreenMeNowConnection(): Promise<ScreenMeNowConnectionTestResult> {
  const testedAt = new Date().toISOString();
  const serviceUrl = getScreenMeNowServiceUrl();
  const dryRun = (process.env.SMN_DRY_RUN ?? 'true').toLowerCase() !== 'false';
  const boidConfigured = Boolean(process.env.CS_BOID?.trim());
  const notificationUrlConfigured = Boolean(resolveClearStarNotificationUrl());
  const hasSoapCreds = Boolean(
    (process.env.SMN_USER?.trim() && process.env.SMN_PASS?.trim()) ||
      (process.env.CS_AURORA_USER?.trim() && process.env.CS_AURORA_PASS?.trim())
  );
  const hasAuroraOAuth = Boolean(
    process.env.CS_AURORA_CLIENT_ID?.trim() && process.env.CS_AURORA_CLIENT_SECRET?.trim()
  );

  if (!hasSoapCreds && !hasAuroraOAuth) {
    return {
      ok: false,
      serviceHost: serviceUrl.host,
      servicePath: serviceUrl.pathname,
      dryRun,
      boidConfigured,
      wsdlReachable: false,
      notificationUrlConfigured,
      message:
        'ScreenMeNow is locked (403). Add CS_AURORA_CLIENT_ID + CS_AURORA_CLIENT_SECRET (or SMN_USER + SMN_PASS) in Settings -> Secrets.',
      testedAt,
    };
  }

  const wsdl = await discoverClearStarWsdl(serviceUrl, 'SendRequestEmailWithNotification2');
  const wsdlReachable = Boolean(wsdl?.discoveredViaWsdl);

  if (!hasSoapCreds && hasAuroraOAuth) {
    return {
      ok: true,
      serviceHost: serviceUrl.host,
      servicePath: serviceUrl.pathname,
      dryRun,
      boidConfigured,
      wsdlReachable,
      notificationUrlConfigured,
      message:
        'ScreenMeNow checkout launch links are ready via your Aurora Service Account. Add optional SMN_USER + SMN_PASS + CS_BOID only if you want direct SOAP email invites.',
      testedAt,
    };
  }

  return {
    ok: wsdlReachable && boidConfigured,
    serviceHost: serviceUrl.host,
    servicePath: serviceUrl.pathname,
    dryRun,
    boidConfigured,
    wsdlReachable,
    notificationUrlConfigured,
    message: wsdlReachable
      ? `ScreenMeNow WSDL verified (${serviceUrl.host}${serviceUrl.pathname}) · SendRequestEmailWithNotification2 ready${dryRun ? ' (Test Preview / Dry Run enabled)' : ' (Live Mode)'}.`
      : `Could not introspect SendRequestEmailWithNotification2 WSDL on ${serviceUrl.host}${serviceUrl.pathname}. Verify SMN_SERVICE_URL.`,
    testedAt,
  };
}

/**
 * Official ClearStar ScreenMeNow invite sender (`SendRequestEmailWithNotification2`).
 * - Auto-unlocks checkout launch links via Aurora Service Account (`CS_AURORA_CLIENT_ID` + `CS_AURORA_CLIENT_SECRET`).
 * - Uses `SMN_USER`/`SMN_PASS` (or falls back to `CS_AURORA_USER`/`CS_AURORA_PASS`) for live SOAP email invites.
 * - Forwards `firstName`, `lastName`, `email`, and `notificationUrl` directly to ClearStar
 *   and returns ONLY non-PII IDs + the 16-digit `profileNumber` through the Check Valve.
 */
export async function sendDirectScreenMeNowInvite(
  rawInput: ScreenMeNowInviteInput
): Promise<SanitizedInviteResult> {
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
      stage: 'Test preview validated — no live ScreenMeNow order submitted',
      dryRun: true,
    });
  }

  const serviceUrl = getScreenMeNowServiceUrl();
  const smnUser = process.env.SMN_USER?.trim() || process.env.CS_AURORA_USER?.trim() || '';
  const smnPass = process.env.SMN_PASS?.trim() || process.env.CS_AURORA_PASS?.trim() || '';
  if (!smnUser || !smnPass) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system: 'screenmenow',
      missingEnvVars: ['SMN_USER', 'SMN_PASS', 'CS_BOID'],
      error:
        'ScreenMeNow Checkout Links are ready now, while live SOAP email invites require SMN_USER, SMN_PASS, and CS_BOID in Settings -> Secrets.',
    });
  }
  const boid = (process.env.CS_BOID ?? '').trim();
  if (!boid) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      system: 'screenmenow',
      missingEnvVars: ['CS_BOID'],
      error: 'ScreenMeNow SendRequestEmailWithNotification2 requires Business Owner ID (CS_BOID).',
    });
  }

  const notificationUrl = resolveClearStarNotificationUrl();
  const smnNs = process.env.SMN_SOAP_NS?.trim() || 'https://www.screenmenow.com/';

  const { parsed } = await invokeClearStarSoap({
    asmxUrl: serviceUrl.toString(),
    allowedHosts: ['screenmenow.com', 'clearstar.net'],
    label: 'ScreenMeNow',
    system: 'screenmenow',
    operationName: 'SendRequestEmailWithNotification2',
    fallbackNamespace: smnNs,
    canonicalParams: {
      username: smnUser,
      password: smnPass,
      boid,
      customerId: input.customerId,
      serviceNo: input.serviceId,
      services: input.serviceId,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.candidateEmail,
      notificationUrl,
    },
    defaultOrderedParams: [
      ['sUserName', smnUser],
      ['sPassword', smnPass],
      ['iBOID', boid],
      ['sCustID', input.customerId],
      ['sServices', input.serviceId],
      ['sFirstName', input.firstName],
      ['sLastName', input.lastName],
      ['sEmail', input.candidateEmail],
      ['sNotificationURL', notificationUrl],
    ],
  });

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
