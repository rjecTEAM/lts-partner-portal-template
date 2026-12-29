import { useState } from 'react';
import {
  ClipboardList,
  CreditCard,
  ExternalLink,
  LogOut,
  Menu,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { CustomerProvider } from './context/CustomerContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AuthGate } from './components/AuthGate';
import { CustomerSelector } from './components/CustomerSelector';
import { BillingLedgerView } from './components/BillingLedgerView';
import { OrdersLauncherView } from './components/OrdersLauncherView';
import { OrderStatusView } from './components/OrderStatusView';
import { AdminTenantsView } from './components/AdminTenantsView';
import { SelfOnboardingCard } from './components/SelfOnboardingCard';
import { formatRole } from './shared/types';

type WorkspaceView = 'billing' | 'orders' | 'status' | 'admin';

function WorkspaceShell() {
  const { user, authReady, profile, isAdmin, isPartnerAdmin, instanceConfig, logout } = useAuth();
  const [activeView, setActiveView] = useState<WorkspaceView>('billing');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center p-6">
        <p className="text-sm text-ink-secondary">Loading your portal…</p>
      </div>
    );
  }

  if (!user) {
    return <AuthGate />;
  }

  const effectiveView: WorkspaceView =
    activeView === 'admin' && !isPartnerAdmin ? 'billing' : activeView;

  const navItems: Array<{
    id: WorkspaceView;
    label: string;
    icon: typeof Send;
    partnerOnly?: boolean;
  }> = [
    {
      id: 'billing',
      label: isPartnerAdmin ? 'Billing & Profit Share' : 'Billing & Receipts',
      icon: CreditCard,
    },
    {
      id: 'orders',
      label: isPartnerAdmin ? '7-Lane Orders' : 'Order a Test',
      icon: Send,
    },
    {
      id: 'status',
      label: isPartnerAdmin ? 'Profiles & Barcodes' : 'Results & Barcodes',
      icon: ClipboardList,
    },
    {
      id: 'admin',
      label: 'Admin & Connections',
      icon: SlidersHorizontal,
      partnerOnly: true,
    },
  ];

  const visibleNavItems = navItems.filter((item) => !item.partnerOnly || isPartnerAdmin);
  const currentTitle =
    visibleNavItems.find((item) => item.id === effectiveView)?.label ??
    (isPartnerAdmin ? 'Billing & Profit Share' : 'Billing & Receipts');

  const handleNav = (view: WorkspaceView) => {
    setActiveView(view);
    setMobileNavOpen(false);
  };

  return (
    <CustomerProvider>
      <div className="min-h-screen bg-canvas text-ink-primary flex">
        {mobileNavOpen && (
          <div
            className="fixed inset-0 bg-ink-primary/25 z-30 lg:hidden"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
        )}

        <aside
          className={`fixed inset-y-0 left-0 z-40 w-64 bg-surface border-r border-border-hairline flex flex-col transition-transform duration-150 ease-out lg:static lg:translate-x-0 ${
            mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <div className="h-15 px-5 flex items-center justify-between border-b border-border-hairline shrink-0">
            <button
              type="button"
              onClick={() => handleNav('billing')}
              className="flex items-center gap-2.5 text-ink-primary min-w-0 text-left"
            >
              <span className="w-7 h-7 rounded-md bg-accent-soft border border-accent/15 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-4 h-4 text-accent" />
              </span>
              <div className="min-w-0">
                <span className="block font-display text-sm font-semibold tracking-tight truncate">
                  {instanceConfig.brandName}
                </span>
                <span className="block text-[11px] text-ink-muted truncate">
                  {isPartnerAdmin ? 'Partner & Admin Console' : 'Client Portal'}
                </span>
              </div>
            </button>
            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              aria-label="Close navigation"
              className="lg:hidden p-1 text-ink-secondary hover:text-ink-primary"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <nav aria-label="Primary navigation" className="flex-1 px-3 py-4 space-y-1">
            {visibleNavItems.map((item) => {
              const Icon = item.icon;
              const active = effectiveView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNav(item.id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-accent-soft text-accent border border-accent/15'
                      : 'text-ink-secondary hover:text-ink-primary hover:bg-surface-muted/70 border border-transparent'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  {item.label}
                </button>
              );
            })}

            {/* Side External Portal Shortcut: WebCCF / Medical Review Office (Separate Username) */}
            <div className="pt-4 mt-4 border-t border-border-hairline/80 space-y-1">
              <p className="px-3 text-[10px] font-mono uppercase tracking-wider text-ink-muted">
                Separate Login Portal
              </p>
              <a
                href={instanceConfig.webccfPortalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-ink-secondary hover:text-accent hover:bg-surface-muted/70 rounded-lg transition-colors"
              >
                <span className="truncate">WebCCF / MRO Portal</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </a>
            </div>
          </nav>

          <div className="p-4 border-t border-border-hairline bg-surface-muted/35 text-xs space-y-1">
            <p className="font-medium text-ink-primary truncate">
              {profile?.displayName || user.displayName || user.email}
            </p>
            <p className="text-ink-muted truncate">{user.email}</p>
            <p className="text-ink-secondary pt-1 font-medium">
              {isAdmin ? 'Platform Admin' : profile ? formatRole(profile.role) : 'Customer'}
            </p>
            <p className="text-[11px] text-ink-muted pt-2 border-t border-border-hairline/70">
              {instanceConfig.supportPhone} · {instanceConfig.supportHours}
            </p>
          </div>
        </aside>

        <div className="flex-1 min-w-0 flex flex-col">
          <header className="h-15 bg-surface/95 backdrop-blur-sm border-b border-border-hairline px-4 sm:px-6 flex items-center justify-between gap-4 sticky top-0 z-20 shrink-0">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                aria-label="Open navigation"
                className="lg:hidden p-1.5 -ml-1.5 text-ink-secondary hover:text-ink-primary shrink-0"
              >
                <Menu className="w-5 h-5" />
              </button>
              <span className="font-display font-semibold text-sm text-ink-primary truncate whitespace-nowrap hidden md:inline">
                {currentTitle}
              </span>
              <span className="text-ink-muted hidden md:inline" aria-hidden="true">
                ·
              </span>
              <CustomerSelector />
            </div>

            <button
              type="button"
              onClick={() => void logout()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-ink-secondary hover:text-ink-primary bg-surface border border-border-hairline hover:bg-surface-muted rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5 shrink-0" />
              Sign Out
            </button>
          </header>

          <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-6xl w-full mx-auto space-y-6">
            <SelfOnboardingCard onCompleted={() => handleNav('orders')} />

            {effectiveView === 'billing' && (
              <BillingLedgerView onNavigateToOrders={() => handleNav('orders')} />
            )}
            {effectiveView === 'orders' && (
              <OrdersLauncherView
                onNavigateToStatus={() => handleNav('status')}
                onNavigateToBilling={() => handleNav('billing')}
              />
            )}
            {effectiveView === 'status' && (
              <OrderStatusView onNavigateToOrders={() => handleNav('orders')} />
            )}
            {effectiveView === 'admin' && isPartnerAdmin && (
              <AdminTenantsView onSwitchToCustomerView={() => handleNav('billing')} />
            )}
          </main>
        </div>
      </div>
    </CustomerProvider>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <WorkspaceShell />
      </AuthProvider>
    </ErrorBoundary>
  );
}
