import { XMLParser } from 'fast-xml-parser';
import { FailClosedError } from '../mcp/errors.ts';

const safeXmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
  processEntities: false,
});

const safeXmlWithAttrsParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  trimValues: true,
  processEntities: false,
});

export function parseSafeXml(xmlText: string, maxBytes = 512_000): Record<string, unknown> {
  if (!xmlText || xmlText.length > maxBytes) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      error: 'Upstream XML payload was empty or exceeded safe size limit.',
    });
  }
  const parsed = safeXmlParser.parse(xmlText);
  return typeof parsed === 'object' && parsed !== null
    ? (parsed as Record<string, unknown>)
    : {};
}

export function parseSafeXmlWithAttributes(
  xmlText: string,
  maxBytes = 2_000_000
): Record<string, unknown> {
  if (!xmlText || xmlText.length > maxBytes) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      error: 'Upstream WSDL/XML payload was empty or exceeded safe size limit.',
    });
  }
  const parsed = safeXmlWithAttrsParser.parse(xmlText);
  return typeof parsed === 'object' && parsed !== null
    ? (parsed as Record<string, unknown>)
    : {};
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function validateAllowlistedHttpsUrl(
  rawUrl: string,
  allowedHostSuffixes: string[],
  label = 'integration'
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new FailClosedError({
      status: 400,
      code: 'VALIDATION_FAILED',
      error: `Configured ${label} URL is invalid.`,
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new FailClosedError({
      status: 400,
      code: 'VALIDATION_FAILED',
      error: `Upstream ${label} URL must use HTTPS.`,
    });
  }

  const host = parsed.hostname.toLowerCase();
  const isBlockedLocal =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);

  if (isBlockedLocal) {
    throw new FailClosedError({
      status: 400,
      code: 'VALIDATION_FAILED',
      error: 'Upstream host is not permitted.',
    });
  }

  const allowed = allowedHostSuffixes.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );

  if (!allowed) {
    throw new FailClosedError({
      status: 400,
      code: 'VALIDATION_FAILED',
      error: `Upstream host ${host} is outside the ${label} allowlist.`,
    });
  }

  return parsed;
}
