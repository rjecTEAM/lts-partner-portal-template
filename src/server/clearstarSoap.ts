import type { McpId } from '../shared/types.ts';
import { FailClosedError } from '../mcp/errors.ts';
import {
  escapeXml,
  parseSafeXml,
  parseSafeXmlWithAttributes,
  validateAllowlistedHttpsUrl,
} from './xmlSafe.ts';

export interface ClearStarWsdlOperationInfo {
  targetNamespace: string;
  soapAction: string;
  parameterNames: string[];
  discoveredViaWsdl: boolean;
}

const WSDL_CACHE_TTL_MS = 30 * 60 * 1000;
const wsdlCache = new Map<
  string,
  { expiresAtMs: number; operations: Map<string, ClearStarWsdlOperationInfo>; targetNamespace: string }
>();

/**
 * Strips XML namespace prefixes (e.g. `soap:Body` -> `Body`, `s:element` -> `element`).
 */
export function localXmlName(key: string): string {
  const idx = key.indexOf(':');
  return idx >= 0 ? key.slice(idx + 1) : key;
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function findChildrenByLocalName(
  node: unknown,
  localName: string
): Array<Record<string, unknown>> {
  const target = localName.toLowerCase();
  const results: Array<Record<string, unknown>> = [];

  const visit = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    const rec = cur as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (k.startsWith('@_')) continue;
      if (localXmlName(k).toLowerCase() === target) {
        for (const item of asArray(v)) {
          if (item && typeof item === 'object') {
            results.push(item as Record<string, unknown>);
          }
        }
      }
      visit(v);
    }
  };

  visit(node);
  return results;
}

function getAttr(node: Record<string, unknown>, attrName: string): string {
  const target = `@_${attrName.toLowerCase()}`;
  for (const [k, v] of Object.entries(node)) {
    if (k.toLowerCase() === target && (typeof v === 'string' || typeof v === 'number')) {
      return String(v).trim();
    }
  }
  return '';
}

function getDirectChildText(node: Record<string, unknown>, candidates: string[]): string {
  const lowers = candidates.map((c) => c.toLowerCase());
  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('@_')) continue;
    if (lowers.includes(localXmlName(k).toLowerCase())) {
      if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
    }
  }
  return '';
}

/**
 * Mandatory ClearStar Error Handling (ClearStar API Integration Guide, p. 1):
 * Checks `<ErrorStatus><Code>...</Code><Type>...</Type><Message>...</Message></ErrorStatus>`
 * BEFORE extracting any payload data. Code "0" = success; any non-zero Code fails closed.
 */
export function assertClearStarErrorStatus(
  parsed: Record<string, unknown>,
  system: McpId
): void {
  // Check SOAP Faults first
  const faults = findChildrenByLocalName(parsed, 'Fault');
  for (const fault of faults) {
    const faultMsg =
      getDirectChildText(fault, ['faultstring', 'Reason', 'Text', 'detail']) ||
      'ClearStar SOAP service returned a Fault.';
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system,
      error: `ClearStar SOAP Fault: ${faultMsg.replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 200)}`,
    });
  }

  // Check ClearStar <ErrorStatus> nodes
  const errorStatuses = findChildrenByLocalName(parsed, 'ErrorStatus');
  for (const statusNode of errorStatuses) {
    const code = getDirectChildText(statusNode, ['Code', 'ErrorCode']);
    if (code && code !== '0') {
      const errType = getDirectChildText(statusNode, ['Type']);
      const errMsg =
        getDirectChildText(statusNode, ['Message', 'Description']) ||
        'ClearStar rejected the request.';
      const cleanMsg = errMsg.replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 200);
      const isAuthCode =
        cleanMsg.toLowerCase().includes('login') ||
        cleanMsg.toLowerCase().includes('password') ||
        cleanMsg.toLowerCase().includes('auth') ||
        cleanMsg.toLowerCase().includes('credential');

      throw new FailClosedError({
        status: isAuthCode ? 403 : 502,
        code: 'UPSTREAM_ERROR',
        system,
        error: `ClearStar ${errType || 'Error'} (Code ${code}): ${cleanMsg}`,
      });
    }
  }
}

/**
 * Parses ClearStar `GetServiceDetail` `sDefaultValue` dropdown specifications.
 * Example from official ClearStar docs: `DD:Yes|No` -> `['Yes', 'No']`.
 */
export function parseClearStarDropdownOptions(rawDefaultValue: unknown): string[] {
  if (typeof rawDefaultValue !== 'string') return [];
  const trimmed = rawDefaultValue.trim();
  if (!trimmed.toUpperCase().startsWith('DD:')) return [];
  return trimmed
    .slice(3)
    .split('|')
    .map((item) => item.replace(/[\u0000-\u001F\u007F]/g, '').trim())
    .filter(Boolean)
    .slice(0, 50);
}

/**
 * Builds ClearStar's official XML-Only `sOrderFieldsXML` payload (ClearStar API Integration Guide, pp. 8–12).
 * Using `sOrderFieldsXML` avoids brittle `sState`/`sCounty`/`sCity`/`sZip` semantics.
 */
export function buildClearStarOrderFieldsXml(
  fields: Array<{ fieldId: string | number; value: string; newOrderId?: string | number }>
): string {
  const nodes = fields
    .filter((f) => String(f.fieldId).trim().length > 0)
    .map((f) => {
      const orderId = escapeXml(String(f.newOrderId ?? '1'));
      const fieldId = escapeXml(String(f.fieldId).trim());
      const val = escapeXml(String(f.value ?? ''));
      return `  <OrderField NewOrderID="${orderId}" FieldID="${fieldId}" Value="${val}" />`;
    });
  return `<OrderFields>\n${nodes.join('\n')}\n</OrderFields>`;
}

/**
 * Introspects a live ClearStar `.asmx?WSDL` document (cached in memory for 30 min)
 * so SOAP `targetNamespace`, `SOAPAction`, and exact element parameter names match the live
 * ClearStar ASP.NET service with zero guesswork.
 */
export async function discoverClearStarWsdl(
  asmxUrl: URL,
  operationName: string
): Promise<ClearStarWsdlOperationInfo | null> {
  if ((process.env.CS_SOAP_AUTO_WSDL ?? 'true').trim().toLowerCase() === 'false') {
    return null;
  }

  const cacheKey = asmxUrl.origin + asmxUrl.pathname;
  const cached = wsdlCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAtMs) {
    return cached.operations.get(operationName.toLowerCase()) ?? null;
  }

  try {
    const wsdlUrl = new URL(asmxUrl.toString());
    wsdlUrl.search = 'WSDL';
    const resp = await fetch(wsdlUrl.toString(), {
      method: 'GET',
      headers: { Accept: 'text/xml, application/xml' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return null;

    const xml = await resp.text();
    const parsed = parseSafeXmlWithAttributes(xml, 2_000_000);

    const defsList = findChildrenByLocalName(parsed, 'definitions');
    const targetNamespace =
      defsList.map((d) => getAttr(d, 'targetNamespace')).find(Boolean) || '';

    const soapActions = new Map<string, string>();
    const bindings = findChildrenByLocalName(parsed, 'binding');
    for (const binding of bindings) {
      const ops = findChildrenByLocalName(binding, 'operation');
      for (const op of ops) {
        const opName = getAttr(op, 'name');
        if (!opName) continue;
        const soapOps = findChildrenByLocalName(op, 'operation');
        for (const sOp of soapOps) {
          const action = getAttr(sOp, 'soapAction');
          if (action && !soapActions.has(opName.toLowerCase())) {
            soapActions.set(opName.toLowerCase(), action);
          }
        }
      }
    }

    const opParams = new Map<string, string[]>();
    const schemas = findChildrenByLocalName(parsed, 'schema');
    for (const schema of schemas) {
      const topElements = findChildrenByLocalName(schema, 'element');
      for (const el of topElements) {
        const elName = getAttr(el, 'name');
        if (!elName) continue;
        const sequences = findChildrenByLocalName(el, 'sequence');
        if (sequences.length === 0) continue;
        const paramElements = findChildrenByLocalName(sequences[0], 'element');
        const names = paramElements
          .map((p) => getAttr(p, 'name'))
          .filter(Boolean);
        if (names.length > 0 && !opParams.has(elName.toLowerCase())) {
          opParams.set(elName.toLowerCase(), names);
        }
      }
    }

    const operations = new Map<string, ClearStarWsdlOperationInfo>();
    const allNames = new Set<string>([...soapActions.keys(), ...opParams.keys()]);
    for (const lowerName of allNames) {
      const ns = targetNamespace || 'http://clearstar.net/';
      const normalizedNs = ns.endsWith('/') ? ns : `${ns}/`;
      operations.set(lowerName, {
        targetNamespace: ns,
        soapAction: soapActions.get(lowerName) ?? `${normalizedNs}${operationName}`,
        parameterNames: opParams.get(lowerName) ?? [],
        discoveredViaWsdl: true,
      });
    }

    wsdlCache.set(cacheKey, {
      expiresAtMs: Date.now() + WSDL_CACHE_TTL_MS,
      operations,
      targetNamespace,
    });

    return operations.get(operationName.toLowerCase()) ?? null;
  } catch {
    return null;
  }
}

export interface CanonicalClearStarParams {
  username?: string;
  password?: string;
  boid?: string;
  customerId?: string;
  serviceNo?: string;
  profileNumber?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  notificationUrl?: string;
  services?: string;
  extra?: Record<string, string>;
}

const PARAM_ALIASES: Array<{
  canonicalKey: keyof Omit<CanonicalClearStarParams, 'extra'>;
  patterns: string[];
}> = [
  { canonicalKey: 'username', patterns: ['susername', 'username', 'login', 'slogin', 'user'] },
  { canonicalKey: 'password', patterns: ['spassword', 'password', 'spass', 'pass'] },
  { canonicalKey: 'boid', patterns: ['iboid', 'sboid', 'boid', 'businessownerid', 'ibusinessownerid'] },
  { canonicalKey: 'customerId', patterns: ['scustid', 'custid', 'customerid', 'scustomerid'] },
  { canonicalKey: 'serviceNo', patterns: ['sserviceno', 'serviceno', 'sserviceid', 'serviceid', 'iserviceid'] },
  { canonicalKey: 'profileNumber', patterns: ['sprofno', 'profno', 'sprofileno', 'profileno', 'profilenumber', 'sprofilenumber', 'profileid'] },
  { canonicalKey: 'firstName', patterns: ['sfirstname', 'firstname', 'sfname', 'fname', 'sapplicantfirstname'] },
  { canonicalKey: 'lastName', patterns: ['slastname', 'lastname', 'slname', 'lname', 'sapplicantlastname'] },
  { canonicalKey: 'email', patterns: ['semail', 'email', 'sapplicantemail', 'applicantemail', 'semailaddress', 'emailaddress'] },
  { canonicalKey: 'notificationUrl', patterns: ['snotificationurl', 'notificationurl', 'snotifyurl', 'notifyurl', 'snotificationvalue', 'notificationvalue'] },
  { canonicalKey: 'services', patterns: ['sservices', 'services', 'sservicelist', 'servicelist', 'sservicenos', 'spackage', 'sserviceno', 'sserviceid'] },
];

function resolveCanonicalValueForWsdlParam(
  wsdlParamName: string,
  canonical: CanonicalClearStarParams
): string | undefined {
  const lower = wsdlParamName.toLowerCase();
  if (canonical.extra) {
    for (const [k, v] of Object.entries(canonical.extra)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  if (lower === 'snotificationtype' || lower === 'notificationtype') {
    return canonical.notificationUrl ? 'URL' : '';
  }
  for (const entry of PARAM_ALIASES) {
    if (entry.patterns.includes(lower)) {
      const val = canonical[entry.canonicalKey];
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

export function buildClearStarSoapEnvelope(options: {
  operationName: string;
  namespace: string;
  orderedParams: Array<[string, string]>;
}): string {
  const bodyLines = options.orderedParams
    .map(([key, val]) => `      <${key}>${escapeXml(val)}</${key}>`)
    .join('\n');

  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:xsd="http://www.w3.org/2001/XMLSchema"
  xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <${options.operationName} xmlns="${escapeXml(options.namespace)}">
${bodyLines}
    </${options.operationName}>
  </soap:Body>
</soap:Envelope>`;
}

export interface InvokeClearStarSoapOptions {
  asmxUrl: string;
  allowedHosts: string[];
  label: string;
  system: McpId;
  operationName: string;
  fallbackNamespace: string;
  fallbackSoapAction?: string;
  canonicalParams: CanonicalClearStarParams;
  defaultOrderedParams: Array<[string, string]>;
  extraHeaders?: Record<string, string>;
}

export async function invokeClearStarSoap(options: InvokeClearStarSoapOptions): Promise<{
  parsed: Record<string, unknown>;
  namespaceUsed: string;
  soapActionUsed: string;
  discoveredViaWsdl: boolean;
  isTestGateway: boolean;
}> {
  const validatedUrl = validateAllowlistedHttpsUrl(
    options.asmxUrl,
    options.allowedHosts,
    options.label
  );

  const wsdlInfo = await discoverClearStarWsdl(validatedUrl, options.operationName);
  const namespaceUsed = wsdlInfo?.targetNamespace || options.fallbackNamespace;
  const normalizedNs = namespaceUsed.endsWith('/') ? namespaceUsed : `${namespaceUsed}/`;
  const soapActionUsed =
    wsdlInfo?.soapAction ||
    options.fallbackSoapAction ||
    `${normalizedNs}${options.operationName}`;

  let orderedParams: Array<[string, string]>;
  if (wsdlInfo && wsdlInfo.parameterNames.length > 0) {
    const mapped: Array<[string, string]> = [];
    for (const paramName of wsdlInfo.parameterNames) {
      const resolved = resolveCanonicalValueForWsdlParam(paramName, options.canonicalParams);
      if (resolved !== undefined) {
        mapped.push([paramName, resolved]);
      }
    }
    orderedParams = mapped.length > 0 ? mapped : options.defaultOrderedParams;
  } else {
    orderedParams = options.defaultOrderedParams;
  }

  const soapEnvelope = buildClearStarSoapEnvelope({
    operationName: options.operationName,
    namespace: namespaceUsed,
    orderedParams,
  });

  const response = await fetch(validatedUrl.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: `"${soapActionUsed}"`,
      Accept: 'text/xml, application/xml',
      ...(options.extraHeaders ?? {}),
    },
    body: soapEnvelope,
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 401 || response.status === 403) {
    throw new FailClosedError({
      status: 403,
      code: 'UPSTREAM_ERROR',
      system: options.system,
      error: `${options.label} rejected the configured credentials (HTTP ${response.status}).`,
    });
  }

  if (!response.ok) {
    throw new FailClosedError({
      status: 502,
      code: 'UPSTREAM_ERROR',
      system: options.system,
      error: `${options.label} (${options.operationName}) returned HTTP ${response.status}.`,
    });
  }

  const xmlText = await response.text();
  const parsed = parseSafeXml(xmlText, 1_000_000);

  // Mandatory ClearStar ErrorStatus validation before extracting any data
  assertClearStarErrorStatus(parsed, options.system);

  return {
    parsed,
    namespaceUsed,
    soapActionUsed,
    discoveredViaWsdl: Boolean(wsdlInfo?.discoveredViaWsdl),
    isTestGateway:
      validatedUrl.hostname.includes('testgateway') ||
      validatedUrl.hostname.includes('testbgc'),
  };
}
