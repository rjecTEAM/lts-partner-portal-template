import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  auth,
  db,
  handleFirestoreError,
  isFirebaseConfigured,
  OperationType,
} from '../lib/firebase';
import { fetchDiagnostics, fetchInstanceConfig } from '../lib/api';
import {
  ALLOWED_BILLING_MODES,
  ALLOWED_MCPS,
  ALLOWED_ROLES,
  AZURE_GATEWAY_CONTRACT_VERSION,
  type BillingMode,
  type DiagnosticsSnapshot,
  type InstanceConfigSnapshot,
  type McpId,
  type TenantProfile,
  type UserRole,
} from '../shared/types';

const DEFAULT_INSTANCE_CONFIG: InstanceConfigSnapshot = {
  brandName: 'Screening Partner Portal',
  brandTagline: 'Drug Testing, Background Screening & Billing Workspace',
  supportPhone: '(866) 777-8667',
  supportEmail: 'support@example.com',
  supportHours: 'Mon-Fri · 8:00 AM - 6:00 PM CT',
  tenantMode: 'partner',
  lockedCustomerId: '',
  distributorId: '',
  customerIdPrefix: 'SLLT_',
  applicantPortalUrl: 'https://www.screenmenow.com/',
  auroraB2bPortalUrl: 'https://gateway.clearstar.net/',
  webccfPortalUrl: 'https://www.medicalreviewoffice.com/',
  stripeCustomerPortalConfigured: false,
  stripeConnectConfigured: false,
  upstreamTransport: 'unconfigured',
  allowSandboxSampleData: false,
  contractVersion: AZURE_GATEWAY_CONTRACT_VERSION,
};

interface AuthContextValue {
  user: User | null;
  authReady: boolean;
  firebaseReady: boolean;
  profile: TenantProfile | null;
  profileLoading: boolean;
  isAdmin: boolean;
  isPartnerAdmin: boolean;
  instanceConfig: InstanceConfigSnapshot;
  diagnostics: DiagnosticsSnapshot | null;
  diagnosticsLoading: boolean;
  signInWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  refreshDiagnostics: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function normalizeProfileDoc(uid: string, raw: Record<string, unknown>): TenantProfile {
  const roleVal = String(raw.role ?? 'customer');
  const billingVal = String(raw.billingMode ?? 'pay_per_profile');
  const mcpsVal = Array.isArray(raw.allowedMcps) ? raw.allowedMcps : [];

  return {
    uid,
    email: typeof raw.email === 'string' ? raw.email : '',
    displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
    customerId: typeof raw.customerId === 'string' ? raw.customerId : '',
    distributorId: typeof raw.distributorId === 'string' ? raw.distributorId : '',
    role: (ALLOWED_ROLES as readonly string[]).includes(roleVal)
      ? (roleVal as UserRole)
      : 'customer',
    billingMode: (ALLOWED_BILLING_MODES as readonly string[]).includes(billingVal)
      ? (billingVal as BillingMode)
      : 'pay_per_profile',
    allowedMcps: mcpsVal
      .map(String)
      .filter((m): m is McpId => (ALLOWED_MCPS as readonly string[]).includes(m)),
    defaultServiceId:
      typeof raw.defaultServiceId === 'string' ? raw.defaultServiceId : undefined,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(!isFirebaseConfigured);
  const [profile, setProfile] = useState<TenantProfile | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [instanceConfig, setInstanceConfig] =
    useState<InstanceConfigSnapshot>(DEFAULT_INSTANCE_CONFIG);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSnapshot | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);

  useEffect(() => {
    void fetchInstanceConfig().then((cfg) => {
      if (cfg) {
        setInstanceConfig(cfg);
        document.title = cfg.brandName;
      }
    });
  }, []);

  const loadOrBootstrapProfile = useCallback(async (firebaseUser: User) => {
    if (!isFirebaseConfigured) return;
    setProfileLoading(true);
    const userRef = doc(db, 'users', firebaseUser.uid);
    const path = `users/${firebaseUser.uid}`;

    try {
      const snap = await getDoc(userRef);
      if (snap.exists()) {
        setProfile(normalizeProfileDoc(firebaseUser.uid, snap.data() as Record<string, unknown>));
        return;
      }

      const email = (firebaseUser.email ?? '').slice(0, 254);
      const displayName = (firebaseUser.displayName || email.split('@')[0] || 'Portal User').slice(
        0,
        120
      );

      // Unprivileged default self-bootstrap matching firestore.rules
      const newProfilePayload = {
        uid: firebaseUser.uid,
        email,
        displayName,
        customerId: '',
        distributorId: '',
        role: 'customer',
        billingMode: 'pay_per_profile',
        allowedMcps: [] as McpId[],
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await setDoc(userRef, newProfilePayload);
      const refreshed = await getDoc(userRef);
      if (refreshed.exists()) {
        setProfile(
          normalizeProfileDoc(firebaseUser.uid, refreshed.data() as Record<string, unknown>)
        );
      } else {
        setProfile(normalizeProfileDoc(firebaseUser.uid, newProfilePayload));
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    } finally {
      setProfileLoading(false);
    }
  }, []);

  const refreshDiagnostics = useCallback(async () => {
    if (!isFirebaseConfigured || !auth?.currentUser) {
      setDiagnostics(null);
      return;
    }
    setDiagnosticsLoading(true);
    try {
      const result = await fetchDiagnostics();
      if (result.ok) {
        setDiagnostics(result.data);
      }
    } finally {
      setDiagnosticsLoading(false);
    }
  }, []);

  const refreshProfile = useCallback(async () => {
    if (!isFirebaseConfigured || !auth?.currentUser) return;
    await loadOrBootstrapProfile(auth.currentUser);
  }, [loadOrBootstrapProfile]);

  useEffect(() => {
    if (!isFirebaseConfigured || !auth) {
      setAuthReady(true);
      return;
    }

    const unsubscribe = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);

      if (nextUser) {
        try {
          await loadOrBootstrapProfile(nextUser);
        } catch (err) {
          console.error('Failed to load user profile:', err);
        }
        await refreshDiagnostics();
      } else {
        setProfile(null);
        setDiagnostics(null);
      }
    });
    return unsubscribe;
  }, [loadOrBootstrapProfile, refreshDiagnostics]);

  const signInWithGoogle = useCallback(async () => {
    if (!isFirebaseConfigured || !auth) {
      throw new Error('Firebase is not configured for this instance.');
    }
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    await signInWithPopup(auth, provider);
  }, []);

  const logout = useCallback(async () => {
    if (!isFirebaseConfigured || !auth) return;
    await signOut(auth);
  }, []);

  const isAdmin = profile?.role === 'admin';
  const isPartnerAdmin = isAdmin || profile?.role === 'partner_admin';

  return (
    <AuthContext.Provider
      value={{
        user,
        authReady,
        firebaseReady: isFirebaseConfigured,
        profile,
        profileLoading,
        isAdmin,
        isPartnerAdmin,
        instanceConfig,
        diagnostics,
        diagnosticsLoading,
        signInWithGoogle,
        logout,
        refreshProfile,
        refreshDiagnostics,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
