import { useEffect, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';
import { useCustomer } from '../context/CustomerContext';
import { db } from '../lib/firebase';
import {
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  type McpId,
} from '../shared/types';

/**
 * Compact 1-screen Self-Onboarding wizard for an Aurora user launching their own
 * Google AI Studio instance. Shown ONLY when `/workspace/owner` has not yet been claimed.
 * Eliminates manual Firebase Console `/admins` setup: the user pastes `CS_AURORA_CLIENT_ID`
 * and `CS_AURORA_CLIENT_SECRET` in AI Studio Settings -> Secrets, links their Aurora Customer ID
 * (and optional Distributor ID), and Aurora + ScreenMeNow options load immediately.
 */
export function SelfOnboardingCard({
  onCompleted,
}: {
  onCompleted: () => void;
}) {
  const {
    user,
    profile,
    isPartnerAdmin,
    instanceConfig,
    diagnostics,
    diagnosticsLoading,
    refreshProfile,
    refreshDiagnostics,
  } = useAuth();
  const { refreshCustomers } = useCustomer();

  const [checkingOwner, setCheckingOwner] = useState(true);
  const [unclaimed, setUnclaimed] = useState(false);

  const [accountType, setAccountType] = useState<'partner' | 'customer'>(
    instanceConfig.tenantMode === 'customer' ? 'customer' : 'partner'
  );
  const [orgName, setOrgName] = useState('');
  const [customerId, setCustomerId] = useState(instanceConfig.lockedCustomerId || '');
  const [distributorId, setDistributorId] = useState(instanceConfig.distributorId || '');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const auroraStatus = diagnostics?.systems.find((s) => s.id === 'aurora');
  const smnStatus = diagnostics?.systems.find((s) => s.id === 'screenmenow');

  useEffect(() => {
    let active = true;
    const checkOwner = async () => {
      if (!user || isPartnerAdmin || profile?.customerId) {
        if (active) {
          setUnclaimed(false);
          setCheckingOwner(false);
        }
        return;
      }
      try {
        const snap = await getDoc(doc(db, 'workspace', 'owner'));
        if (active) setUnclaimed(!snap.exists());
      } catch {
        if (active) setUnclaimed(false);
      } finally {
        if (active) setCheckingOwner(false);
      }
    };
    void checkOwner();
    return () => {
      active = false;
    };
  }, [user, isPartnerAdmin, profile?.customerId]);

  if (checkingOwner || !unclaimed || !user) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const cid = customerId.trim();
    const distId = accountType === 'partner' ? distributorId.trim() : instanceConfig.distributorId || '';
    const cleanOrg = orgName.trim() || cid;

    if (!user.emailVerified) {
      setErrorMsg('Please sign in with a verified Google email address to claim this workspace.');
      return;
    }
    if (!CUSTOMER_ID_REGEX.test(cid)) {
      setErrorMsg(
        `Enter your ClearStar Aurora Customer ID in ${instanceConfig.customerIdPrefix}xxxxx format.`
      );
      return;
    }
    if (distId && !DISTRIBUTOR_ID_REGEX.test(distId)) {
      setErrorMsg('Distributor ID may contain only letters, numbers, hyphens, and underscores.');
      return;
    }

    setBusy(true);
    try {
      // 1. Claim single-use workspace owner lock (prevents any future unauthorized takeover)
      await setDoc(doc(db, 'workspace', 'owner'), {
        ownerUid: user.uid,
        accountType,
        customerId: cid,
        distributorId: distId,
        brandName: cleanOrg.slice(0, 120),
        onboardedAt: serverTimestamp(),
      });

      // 2. Auto-bootstrap this owner's /admins/{uid} record (no Firebase Console edit needed)
      await setDoc(doc(db, 'admins', user.uid), {
        uid: user.uid,
        grantedAt: serverTimestamp(),
      });

      // 3. Assign role, Aurora Customer ID, Distributor ID, and unlock Aurora + ScreenMeNow
      const mcps: McpId[] = ['aurora', 'screenmenow', 'webccf'];
      await updateDoc(doc(db, 'users', user.uid), {
        displayName: (user.displayName || cleanOrg).slice(0, 120),
        customerId: cid,
        distributorId: distId,
        role: 'admin',
        billingMode: 'monthly_net30',
        allowedMcps: mcps,
        defaultServiceId: 'PANEL5',
        updatedAt: serverTimestamp(),
      });

      // 4. Register the first Aurora customer record in Firestore
      await setDoc(doc(db, 'customers', cid), {
        customerId: cid,
        distributorId: distId,
        name: cleanOrg.slice(0, 120),
        billingMode: 'monthly_net30',
        defaultServiceId: 'PANEL5',
        stripeCustomerId: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await Promise.all([refreshProfile(), refreshCustomers(), refreshDiagnostics()]);
      setUnclaimed(false);
      onCompleted();
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Could not complete onboarding. Verify Firestore rules are deployed.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="max-w-2xl mx-auto bg-surface border border-border-hairline rounded-xl p-6 sm:p-8 shadow-xs space-y-6">
      <div className="space-y-1.5">
        <div className="inline-flex items-center gap-2 text-xs font-medium text-accent">
          <ShieldCheck className="w-4 h-4" />
          <span>First-Time Aurora Self-Onboarding</span>
        </div>
        <h1 className="text-xl font-semibold tracking-tight text-ink-primary">
          Connect Your ClearStar Aurora Account
        </h1>
        <p className="text-sm text-ink-secondary leading-relaxed">
          Once your user and customer account are created in ClearStar Aurora, enter your{' '}
          <span className="font-mono text-xs text-ink-primary">CS_AURORA_CLIENT_ID</span> and{' '}
          <span className="font-mono text-xs text-ink-primary">CS_AURORA_CLIENT_SECRET</span> in
          Google AI Studio (<strong className="text-ink-primary">Settings &rarr; Secrets</strong>)
          and link your ID below. Aurora and ScreenMeNow unlock together automatically.
        </p>
      </div>

      {/* Live 2-Secret Detection Banner */}
      <div
        className={`rounded-lg border p-4 flex flex-wrap items-center justify-between gap-3 text-xs ${
          auroraStatus?.configured
            ? 'bg-status-ok-soft border-status-ok/25 text-ink-primary'
            : 'bg-status-warn-soft border-status-warn/25 text-ink-primary'
        }`}
      >
        <div className="flex items-start gap-2.5 min-w-0">
          {auroraStatus?.configured ? (
            <CheckCircle2 className="w-4 h-4 text-status-ok mt-0.5 shrink-0" />
          ) : (
            <KeyRound className="w-4 h-4 text-status-warn mt-0.5 shrink-0" />
          )}
          <div className="space-y-0.5">
            <p className="font-semibold">
              {auroraStatus?.configured
                ? `Aurora Connected · ${smnStatus?.configured ? 'ScreenMeNow Auto-Unlocked' : 'Ready'}`
                : 'Add 2 Secrets in AI Studio -> Settings -> Secrets'}
            </p>
            <p className="text-ink-secondary">
              {auroraStatus?.configured
                ? `Active host: ${auroraStatus.baseUrlHost} — complete the form below to load your portal.`
                : 'CS_AURORA_CLIENT_ID and CS_AURORA_CLIENT_SECRET (you can still finish linking your Customer ID now).'}
            </p>
          </div>
        </div>
        <button
          type="button"
          disabled={diagnosticsLoading}
          onClick={() => void refreshDiagnostics()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-surface border border-border-strong hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${diagnosticsLoading ? 'animate-spin' : ''}`} />
          Recheck Secrets
        </button>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => setAccountType('partner')}
            className={`p-3.5 rounded-lg border text-left transition-colors ${
              accountType === 'partner'
                ? 'bg-accent-soft border-accent text-ink-primary'
                : 'bg-surface border-border-hairline hover:border-border-strong text-ink-secondary'
            }`}
          >
            <p className="text-sm font-semibold text-ink-primary">Distributor / Partner</p>
            <p className="text-xs text-ink-secondary mt-0.5">
              Manage multiple customers, orders, and profit share.
            </p>
          </button>
          <button
            type="button"
            onClick={() => setAccountType('customer')}
            className={`p-3.5 rounded-lg border text-left transition-colors ${
              accountType === 'customer'
                ? 'bg-accent-soft border-accent text-ink-primary'
                : 'bg-surface border-border-hairline hover:border-border-strong text-ink-secondary'
            }`}
          >
            <p className="text-sm font-semibold text-ink-primary">Single Customer</p>
            <p className="text-xs text-ink-secondary mt-0.5">
              Dedicated screening, results, and billing portal.
            </p>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="onboard-org-name"
              className="block text-xs font-medium text-ink-secondary mb-1.5"
            >
              Company / Organization Name
            </label>
            <input
              id="onboard-org-name"
              type="text"
              required
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              placeholder="Acme Screening LLC"
              maxLength={120}
              className="w-full px-3 py-2 text-sm text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
          </div>

          <div>
            <label
              htmlFor="onboard-customer-id"
              className="block text-xs font-medium text-ink-secondary mb-1.5"
            >
              ClearStar Aurora Customer ID
            </label>
            <input
              id="onboard-customer-id"
              type="text"
              required
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value)}
              placeholder={`${instanceConfig.customerIdPrefix}10001`}
              maxLength={40}
              className="w-full px-3 py-2 text-sm font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
          </div>
        </div>

        {accountType === 'partner' && (
          <div>
            <label
              htmlFor="onboard-distributor-id"
              className="block text-xs font-medium text-ink-secondary mb-1.5"
            >
              Distributor / Innovator Tag (optional)
            </label>
            <input
              id="onboard-distributor-id"
              type="text"
              value={distributorId}
              onChange={(e) => setDistributorId(e.target.value)}
              placeholder="DIST_ACME01"
              maxLength={40}
              className="w-full px-3 py-2 text-sm font-mono text-ink-primary bg-surface border border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent"
            />
          </div>
        )}

        {errorMsg && (
          <p role="alert" className="text-xs text-status-danger">
            {errorMsg}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
          >
            <ShieldCheck className="w-4 h-4" />
            {busy ? 'Setting up workspace…' : 'Complete Onboarding & Load Options'}
          </button>

          <a
            href={instanceConfig.webccfPortalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-xs text-ink-secondary hover:text-accent"
          >
            Need WebCCF? Open Separate MRO Portal
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </form>
    </section>
  );
}
