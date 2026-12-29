import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  ALLOWED_BILLING_MODES,
  ALLOWED_MCPS,
  ALLOWED_ROLES,
  type BillingMode,
  type McpId,
  type TenantProfile,
  type UserRole,
} from '../shared/types.ts';
import { FailClosedError } from '../mcp/errors.ts';
import {
  getBootstrapAdminEmail,
  getDistributorId,
  getLockedCustomerId,
  getTenantMode,
} from './instanceConfig.ts';
import {
  assertServiceAccountPermission,
  verifyServiceAccountToken,
  type McpToolName,
  type VerifiedServiceAccount,
} from './serviceAccounts.ts';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Partial<FirebaseAppletConfig>;
      return {
        projectId:
          process.env.FIREBASE_PROJECT_ID ||
          process.env.VITE_FIREBASE_PROJECT_ID ||
          raw.projectId ||
          '',
        firestoreDatabaseId:
          process.env.VITE_FIREBASE_DATABASE_ID || raw.firestoreDatabaseId || '(default)',
      };
    } catch {
      // fall through to env vars
    }
  }
  return {
    projectId: process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '',
    firestoreDatabaseId: process.env.VITE_FIREBASE_DATABASE_ID || '(default)',
  };
}

const fbConfig = loadFirebaseAppletConfig();

function getAdminAuthApp() {
  if (!fbConfig.projectId) {
    throw new FailClosedError({
      status: 403,
      code: 'SYSTEM_UNCONFIGURED',
      error:
        'Firebase project is not configured yet. Connect Firebase in AI Studio or set FIREBASE_PROJECT_ID.',
    });
  }
  const existing = getApps().find((a) => a.name === 'token-verifier');
  if (existing) return existing;
  return initializeApp({ projectId: fbConfig.projectId }, 'token-verifier');
}

function getOptionalServiceAccountApp() {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (!rawJson || !fbConfig.projectId) return null;
  const existing = getApps().find((a) => a.name === 'service-admin');
  if (existing) return existing;
  try {
    const parsed = JSON.parse(rawJson);
    return initializeApp(
      { credential: cert(parsed), projectId: fbConfig.projectId },
      'service-admin'
    );
  } catch {
    return null;
  }
}

export interface AuthenticatedContext {
  uid: string;
  email: string;
  emailVerified: boolean;
  idToken: string;
  profile: TenantProfile | null;
  isAdmin: boolean;
  isPartnerAdmin: boolean;
  effectiveDistributorId: string;
}

declare global {
  namespace Express {
    interface Request {
      authContext?: AuthenticatedContext;
      serviceAccount?: VerifiedServiceAccount;
    }
  }
}

function parseFirestoreString(field: unknown): string {
  if (field && typeof field === 'object' && 'stringValue' in field) {
    const v = (field as { stringValue?: unknown }).stringValue;
    return typeof v === 'string' ? v : '';
  }
  return '';
}

function parseFirestoreStringArray(field: unknown): string[] {
  if (field && typeof field === 'object' && 'arrayValue' in field) {
    const arr = (field as { arrayValue?: { values?: Array<{ stringValue?: string }> } }).arrayValue;
    if (Array.isArray(arr?.values)) {
      return arr.values
        .map((item) => (typeof item.stringValue === 'string' ? item.stringValue : ''))
        .filter(Boolean);
    }
  }
  return [];
}

function normalizeTenantProfile(uid: string, raw: Record<string, unknown>): TenantProfile {
  const roleCandidate = String(raw.role ?? 'customer');
  const role: UserRole = (ALLOWED_ROLES as readonly string[]).includes(roleCandidate)
    ? (roleCandidate as UserRole)
    : 'customer';

  const billingCandidate = String(raw.billingMode ?? 'pay_per_profile');
  const billingMode: BillingMode = (ALLOWED_BILLING_MODES as readonly string[]).includes(
    billingCandidate
  )
    ? (billingCandidate as BillingMode)
    : 'pay_per_profile';

  const rawMcps = Array.isArray(raw.allowedMcps) ? raw.allowedMcps : [];
  const allowedMcps = rawMcps
    .map(String)
    .filter((m): m is McpId => (ALLOWED_MCPS as readonly string[]).includes(m));

  return {
    uid,
    email: typeof raw.email === 'string' ? raw.email : '',
    displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
    customerId: typeof raw.customerId === 'string' ? raw.customerId : '',
    distributorId: typeof raw.distributorId === 'string' ? raw.distributorId : '',
    role,
    billingMode,
    allowedMcps,
    defaultServiceId:
      typeof raw.defaultServiceId === 'string' ? raw.defaultServiceId : undefined,
  };
}

/**
 * Loads the caller's authoritative tenant profile from Firestore.
 * Uses optional FIREBASE_SERVICE_ACCOUNT_JSON when provided (Cloud Run / Azure),
 * otherwise calls Firestore REST API with the caller's own verified ID token
 * so firestore.rules authoritatively enforces read-own/admin-only-write with zero IAM setup.
 */
async function loadAuthoritativeTenantProfile(
  uid: string,
  idToken: string
): Promise<TenantProfile | null> {
  if (!fbConfig.projectId) return null;

  const saApp = getOptionalServiceAccountApp();
  if (saApp) {
    try {
      const db =
        fbConfig.firestoreDatabaseId && fbConfig.firestoreDatabaseId !== '(default)'
          ? getFirestore(saApp, fbConfig.firestoreDatabaseId)
          : getFirestore(saApp);
      const snap = await db.collection('users').doc(uid).get();
      if (!snap.exists) return null;
      return normalizeTenantProfile(uid, (snap.data() ?? {}) as Record<string, unknown>);
    } catch {
      return null;
    }
  }

  const encodedProject = encodeURIComponent(fbConfig.projectId);
  const encodedDb = encodeURIComponent(fbConfig.firestoreDatabaseId || '(default)');
  const encodedUid = encodeURIComponent(uid);
  const url = `https://firestore.googleapis.com/v1/projects/${encodedProject}/databases/${encodedDb}/documents/users/${encodedUid}`;

  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8_000),
    });

    if (resp.status === 404 || !resp.ok) return null;
    const docJson = (await resp.json()) as { fields?: Record<string, unknown> };
    const f = docJson.fields ?? {};

    return normalizeTenantProfile(uid, {
      email: parseFirestoreString(f.email),
      displayName: parseFirestoreString(f.displayName),
      customerId: parseFirestoreString(f.customerId),
      distributorId: parseFirestoreString(f.distributorId),
      role: parseFirestoreString(f.role),
      billingMode: parseFirestoreString(f.billingMode),
      allowedMcps: parseFirestoreStringArray(f.allowedMcps),
      defaultServiceId: parseFirestoreString(f.defaultServiceId),
    });
  } catch {
    return null;
  }
}

export async function requireFirebaseAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      status: 401,
      code: 'UNAUTHENTICATED',
      error: 'Missing Firebase ID token. Please sign in to continue.',
    });
    return;
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    res.status(401).json({
      status: 401,
      code: 'UNAUTHENTICATED',
      error: 'Empty authentication token.',
    });
    return;
  }

  try {
    const decoded = await getAuth(getAdminAuthApp()).verifyIdToken(idToken);
    const email = decoded.email ?? '';
    const emailVerified = Boolean(decoded.email_verified);
    const profile = await loadAuthoritativeTenantProfile(decoded.uid, idToken);

    const bootstrapEmail = getBootstrapAdminEmail();
    const isBootstrapAdmin = Boolean(
      bootstrapEmail && emailVerified && email.toLowerCase() === bootstrapEmail
    );
    const isAdmin = isBootstrapAdmin || profile?.role === 'admin';
    const isPartnerAdmin = isAdmin || profile?.role === 'partner_admin';

    const effectiveDistributorId = getDistributorId() || profile?.distributorId || '';

    req.authContext = {
      uid: decoded.uid,
      email,
      emailVerified,
      idToken,
      profile,
      isAdmin,
      isPartnerAdmin,
      effectiveDistributorId,
    };
    next();
  } catch (err) {
    if (err instanceof FailClosedError) {
      res.status(err.payload.status).json(err.payload);
      return;
    }
    res.status(401).json({
      status: 401,
      code: 'UNAUTHENTICATED',
      error: 'Invalid or expired Firebase ID token.',
    });
  }
}

/**
 * Resolves and enforces the authoritative customerId for every MCP and billing request.
 *
 * Security invariants:
 * 1. If TENANT_MODE=customer and LOCKED_CUSTOMER_ID is configured on the server,
 *    EVERY request is hard-pinned to LOCKED_CUSTOMER_ID (rejecting cross-tenant IDs).
 * 2. Non-admin / non-partner users are locked strictly to their Firestore profile.customerId
 *    and must hold the requested system in profile.allowedMcps.
 * 3. Partner admins may operate across customers scoped to their distributor instance.
 */
export function assertMcpPermission(
  ctx: AuthenticatedContext,
  system: McpId,
  requestedCustomerId?: string
): { customerId: string; distributorId: string } {
  const lockedCustomer = getTenantMode() === 'customer' ? getLockedCustomerId() : '';

  if (lockedCustomer) {
    if (requestedCustomerId && requestedCustomerId !== lockedCustomer) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_MISMATCH',
        system,
        error: `This dedicated customer portal instance is pinned to ${lockedCustomer}.`,
      });
    }
    if (!ctx.isPartnerAdmin) {
      if (!ctx.profile || ctx.profile.customerId !== lockedCustomer) {
        throw new FailClosedError({
          status: 403,
          code: 'TENANT_UNASSIGNED',
          system,
          error: `Your account must be assigned to ${lockedCustomer} before accessing ${system}.`,
        });
      }
      if (!ctx.profile.allowedMcps.includes(system)) {
        throw new FailClosedError({
          status: 403,
          code: 'MCP_PERMISSION_DENIED',
          system,
          error: `Your account does not have permission to access ${system}.`,
        });
      }
    }
    return {
      customerId: lockedCustomer,
      distributorId: ctx.effectiveDistributorId,
    };
  }

  if (!ctx.isPartnerAdmin) {
    if (!ctx.profile || !ctx.profile.customerId) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_UNASSIGNED',
        system,
        error: 'Your account has not been assigned a ClearStar Customer ID yet. Contact your portal admin.',
      });
    }

    if (!ctx.profile.allowedMcps.includes(system)) {
      throw new FailClosedError({
        status: 403,
        code: 'MCP_PERMISSION_DENIED',
        system,
        error: `Your account does not have permission to access ${system}.`,
      });
    }

    if (requestedCustomerId && requestedCustomerId !== ctx.profile.customerId) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_MISMATCH',
        system,
        error: `Cross-tenant request blocked. Your account is locked to ${ctx.profile.customerId}.`,
      });
    }

    return {
      customerId: ctx.profile.customerId,
      distributorId: ctx.effectiveDistributorId,
    };
  }

  const targetCustomerId = requestedCustomerId || ctx.profile?.customerId || '';
  if (!targetCustomerId) {
    throw new FailClosedError({
      status: 403,
      code: 'TENANT_UNASSIGNED',
      system,
      error: 'Select or specify a valid ClearStar Customer ID for this request.',
    });
  }

  return {
    customerId: targetCustomerId,
    distributorId: ctx.effectiveDistributorId,
  };
}

export function assertCustomerScope(
  ctx: AuthenticatedContext,
  requestedCustomerId?: string
): { customerId: string; distributorId: string } {
  const lockedCustomer = getTenantMode() === 'customer' ? getLockedCustomerId() : '';
  if (lockedCustomer) {
    if (requestedCustomerId && requestedCustomerId !== lockedCustomer) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_MISMATCH',
        system: 'billing',
        error: `This billing portal instance is pinned to ${lockedCustomer}.`,
      });
    }
    if (!ctx.isPartnerAdmin && ctx.profile?.customerId !== lockedCustomer) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_UNASSIGNED',
        system: 'billing',
        error: `Your account must be assigned to ${lockedCustomer} to access billing.`,
      });
    }
    return {
      customerId: lockedCustomer,
      distributorId: ctx.effectiveDistributorId,
    };
  }

  if (!ctx.isPartnerAdmin) {
    const ownId = ctx.profile?.customerId ?? '';
    if (!ownId) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_UNASSIGNED',
        system: 'billing',
        error: 'Your account has not been assigned a Customer ID yet.',
      });
    }
    if (requestedCustomerId && requestedCustomerId !== ownId) {
      throw new FailClosedError({
        status: 403,
        code: 'TENANT_MISMATCH',
        system: 'billing',
        error: `Cross-tenant billing request blocked. Your account is locked to ${ownId}.`,
      });
    }
    return {
      customerId: ownId,
      distributorId: ctx.effectiveDistributorId,
    };
  }

  const targetCustomerId = requestedCustomerId || ctx.profile?.customerId || '';
  return {
    customerId: targetCustomerId,
    distributorId: ctx.effectiveDistributorId,
  };
}

/**
 * Allows an MCP endpoint to be invoked either by:
 * 1. A scoped Service Account token (via X-LTS-Service-Token or Authorization: Bearer <sa-token>), OR
 * 2. A Firebase-authenticated human user (via Authorization: Bearer <firebase-id-token>).
 */
export async function requireHumanOrServiceAccountAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const serviceHeader = req.headers['x-lts-service-token'];
  if (typeof serviceHeader === 'string' && serviceHeader.trim()) {
    const verified = verifyServiceAccountToken(serviceHeader);
    if (!verified) {
      res.status(403).json({
        status: 403,
        code: 'MCP_PERMISSION_DENIED',
        error: 'Invalid, inactive, or expired Service Account token (403).',
      });
      return;
    }
    req.serviceAccount = verified;
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const presented = authHeader.slice('Bearer '.length).trim();
    const verifiedSa = verifyServiceAccountToken(presented);
    if (verifiedSa) {
      req.serviceAccount = verifiedSa;
      next();
      return;
    }
  }

  await requireFirebaseAuth(req, res, next);
}

/**
 * Unified permission check enforcing identical tenant & tool locking for both
 * Firebase human sessions and scoped Service Account tokens.
 */
export function assertUnifiedMcpPermission(params: {
  req: Request;
  system: McpId;
  tool: McpToolName;
  requestedCustomerId?: string;
  requestedDistributorId?: string;
  requireCustomerId?: boolean;
}): { customerId: string; distributorId: string; pinnedCustomerId?: string } {
  const { req, system, tool, requestedCustomerId, requestedDistributorId, requireCustomerId } = params;

  if (req.serviceAccount) {
    const scope = assertServiceAccountPermission({
      account: req.serviceAccount,
      system,
      tool,
      requestedCustomerId,
      requestedDistributorId,
      requireCustomerId,
    });
    const pinned =
      req.serviceAccount.scopeType === 'customer' || req.serviceAccount.scopeType === 'user'
        ? scope.customerId
        : getTenantMode() === 'customer'
          ? getLockedCustomerId() || undefined
          : undefined;
    return { ...scope, pinnedCustomerId: pinned };
  }

  if (!req.authContext) {
    throw new FailClosedError({
      status: 401,
      code: 'UNAUTHENTICATED',
      system,
      error: 'Authentication required.',
    });
  }

  const ctx = req.authContext;
  if (!requireCustomerId && ctx.isPartnerAdmin && !(getTenantMode() === 'customer' && getLockedCustomerId())) {
    return {
      customerId: requestedCustomerId || ctx.profile?.customerId || '',
      distributorId: ctx.effectiveDistributorId || requestedDistributorId || '',
      pinnedCustomerId: undefined,
    };
  }

  const scope = assertMcpPermission(ctx, system, requestedCustomerId);
  const pinnedCustomerId =
    !ctx.isPartnerAdmin || (getTenantMode() === 'customer' && Boolean(getLockedCustomerId()))
      ? scope.customerId
      : undefined;
  return { ...scope, pinnedCustomerId };
}

export function getOptionalAdminFirestore() {
  const saApp = getOptionalServiceAccountApp();
  if (!saApp) return null;
  return fbConfig.firestoreDatabaseId && fbConfig.firestoreDatabaseId !== '(default)'
    ? getFirestore(saApp, fbConfig.firestoreDatabaseId)
    : getFirestore(saApp);
}

export function getFirebaseProjectInfo() {
  return {
    hasProjectId: Boolean(fbConfig.projectId),
    hasServiceAccount: Boolean(
      getOptionalServiceAccountApp() ?? getApps().find((a) => a.name === 'service-admin')
    ),
  };
}
