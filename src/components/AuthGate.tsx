import { useState } from 'react';
import { Lock, Settings, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

function mapAuthError(err: unknown): string {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  switch (code) {
    case 'auth/popup-closed-by-user':
      return 'Sign-in window was closed before completing.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the sign-in window. Please allow popups and try again.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a moment and try again.';
    default:
      return 'Sign-in could not be completed. Please try again.';
  }
}

export function AuthGate() {
  const { signInWithGoogle, firebaseReady, instanceConfig } = useAuth();
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const handleGoogle = async () => {
    setErrorMsg('');
    setBusy(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-canvas flex flex-col justify-center px-4 py-12">
      <div className="mx-auto w-full max-w-md">
        <div className="mb-8">
          <div className="flex items-center gap-2 text-accent mb-3">
            <ShieldCheck className="w-5 h-5" />
            <span className="text-sm font-semibold tracking-tight text-ink-primary">
              {instanceConfig.brandName}
            </span>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink-primary">
            {instanceConfig.tenantMode === 'customer'
              ? 'Customer Billing & Screening Portal'
              : 'White-Label Screening Partner Portal'}
          </h1>
          <p className="text-sm text-ink-secondary mt-2 leading-relaxed">
            {instanceConfig.brandTagline}. Sign in to manage billing statements, launch
            7-lane ScreenMeNow orders, check non-PII Aurora status, and retrieve WebCCF
            clinic barcodes.
          </p>
          {instanceConfig.lockedCustomerId && (
            <p className="mt-3 inline-flex items-center gap-1.5 text-xs font-mono text-accent bg-accent-soft border border-border-hairline px-2.5 py-1 rounded">
              Pinned Account: {instanceConfig.lockedCustomerId}
            </p>
          )}
        </div>

        {!firebaseReady ? (
          <div className="bg-surface border border-border-strong rounded-lg p-6 space-y-3">
            <div className="flex items-center gap-2 text-status-warn">
              <Settings className="w-4 h-4 shrink-0" />
              <h2 className="text-sm font-semibold text-ink-primary">
                Firebase Provisioning Required
              </h2>
            </div>
            <p className="text-xs text-ink-secondary leading-relaxed">
              This public template repository intentionally ships without live Firebase
              credentials. Connect Firebase in Google AI Studio (to populate{' '}
              <span className="font-mono text-ink-primary">firebase-applet-config.json</span>)
              or set <span className="font-mono text-ink-primary">VITE_FIREBASE_*</span>{' '}
              environment variables, then reload.
            </p>
            <p className="text-xs text-ink-muted leading-relaxed">
              See <span className="font-mono text-ink-primary">SETUP.md</span> for the
              step-by-step Google AI Studio import &amp; Azure MCP Gateway checklist.
            </p>
          </div>
        ) : (
          <div className="bg-surface border border-border-hairline rounded-lg p-6 space-y-4">
            <button
              type="button"
              disabled={busy}
              onClick={handleGoogle}
              className="w-full inline-flex items-center justify-center gap-2.5 px-4 py-2.5 text-sm font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
            >
              <svg
                className="w-4 h-4 shrink-0 bg-white rounded-full p-0.5"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  fill="#4285F4"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                />
                <path
                  fill="#34A853"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"
                />
                <path
                  fill="#EA4335"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                />
              </svg>
              {busy ? 'Signing in…' : 'Continue with Google'}
            </button>

            {errorMsg && (
              <div
                role="alert"
                className="text-xs text-status-danger bg-surface-muted border border-border-strong rounded-md px-3 py-2.5 leading-relaxed"
              >
                {errorMsg}
              </div>
            )}
          </div>
        )}

        <div className="mt-5 flex items-start gap-2 text-xs text-ink-muted leading-relaxed">
          <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <p>
            ScreenMeNow, Aurora, WebCCF, and Stripe Billing Portal endpoints are
            tenant-scoped, stripped of donor PII, and fail closed (403) until configured.
          </p>
        </div>

        <p className="mt-4 text-xs text-ink-muted">
          Support: {instanceConfig.supportPhone} · {instanceConfig.supportHours}
        </p>
      </div>
    </div>
  );
}
