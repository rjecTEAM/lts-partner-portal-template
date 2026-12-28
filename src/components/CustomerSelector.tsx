import { Building2, ChevronDown, Lock } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useCustomer } from '../context/CustomerContext';

export function CustomerSelector() {
  const { isPartnerAdmin } = useAuth();
  const {
    customers,
    activeCustomerId,
    activeCustomer,
    isPinnedCustomerInstance,
    loadingCustomers,
    setActiveCustomerId,
  } = useCustomer();

  if (isPinnedCustomerInstance) {
    return (
      <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-mono font-medium text-ink-primary bg-accent-soft border border-border-hairline rounded-md min-w-0">
        <Lock className="w-3 h-3 text-accent shrink-0" />
        <span className="truncate max-w-[200px] sm:max-w-[260px]">
          {activeCustomer && activeCustomer.name !== activeCustomer.customerId
            ? `${activeCustomer.name} · ${activeCustomerId}`
            : activeCustomerId}
        </span>
      </div>
    );
  }

  const hasOptions = customers.length > 0;
  const lockedToSingleCustomer = !isPartnerAdmin || customers.length <= 1;

  return (
    <div className="flex items-center gap-2 min-w-0">
      <Building2 className="w-4 h-4 text-ink-muted shrink-0 hidden sm:block" />
      <label htmlFor="global-customer-selector" className="sr-only">
        Active customer context
      </label>
      <div className="relative min-w-0">
        <select
          id="global-customer-selector"
          value={activeCustomerId}
          disabled={!hasOptions || loadingCustomers || lockedToSingleCustomer}
          onChange={(e) => setActiveCustomerId(e.target.value)}
          title={
            isPartnerAdmin
              ? 'Select a customer to hydrate billing, orders, and status as that customer view'
              : 'Locked to your assigned customer account'
          }
          className="appearance-none max-w-[200px] sm:max-w-[260px] truncate pl-2.5 pr-7 py-1.5 text-xs font-medium text-ink-primary bg-surface-muted border border-border-hairline hover:border-border-strong rounded-md focus:outline-none focus:ring-2 focus:ring-accent/25 focus:border-accent disabled:opacity-80 disabled:cursor-default font-mono"
        >
          {loadingCustomers ? (
            <option value="">Loading customers…</option>
          ) : !hasOptions ? (
            <option value="">
              {isPartnerAdmin ? 'No customers yet' : 'Unassigned customer'}
            </option>
          ) : (
            customers.map((c) => (
              <option key={c.customerId} value={c.customerId}>
                {c.name === c.customerId ? c.customerId : `${c.name} · ${c.customerId}`}
              </option>
            ))
          )}
        </select>
        <ChevronDown className="w-3.5 h-3.5 text-ink-muted pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" />
      </div>
    </div>
  );
}
