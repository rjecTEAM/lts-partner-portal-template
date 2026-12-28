import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { useAuth } from './AuthContext';
import { db, handleFirestoreError, isFirebaseConfigured, OperationType } from '../lib/firebase';
import {
  ALLOWED_BILLING_MODES,
  ALLOWED_COMMISSION_MODELS,
  ALLOWED_SERVICE_LANES,
  CUSTOMER_ID_REGEX,
  DISTRIBUTOR_ID_REGEX,
  SERVICE_ID_REGEX,
  type BillingMode,
  type CommissionModel,
  type CustomerRecord,
  type MergedRateCardItem,
  type PartnerRateRule,
  type ServiceCatalogItem,
  type ServiceLaneId,
} from '../shared/types';
import {
  DEFAULT_PARTNER_RULES,
  DEFAULT_PUBLIC_CATALOG,
  mergeCatalogAndPartnerRules,
} from '../config/billingRateCard';

interface CustomerContextValue {
  customers: CustomerRecord[];
  activeCustomerId: string;
  activeCustomer: CustomerRecord | null;
  activeDistributorId: string;
  isPinnedCustomerInstance: boolean;
  loadingCustomers: boolean;
  serviceCatalog: ServiceCatalogItem[];
  partnerRateCard: MergedRateCardItem[];
  loadingRateCard: boolean;
  setActiveCustomerId: (customerId: string) => void;
  refreshCustomers: () => Promise<void>;
  refreshRateCard: () => Promise<void>;
  saveCustomer: (input: {
    customerId: string;
    distributorId: string;
    name: string;
    billingMode: BillingMode;
    defaultServiceId: string;
    stripeCustomerId?: string;
    isNew?: boolean;
  }) => Promise<void>;
  saveRateCardItems: (items: MergedRateCardItem[]) => Promise<void>;
}

const CustomerContext = createContext<CustomerContextValue | null>(null);

function normalizeBilling(raw: unknown): BillingMode {
  const val = String(raw ?? 'pay_per_profile');
  return (ALLOWED_BILLING_MODES as readonly string[]).includes(val)
    ? (val as BillingMode)
    : 'pay_per_profile';
}

function normalizeLane(raw: unknown): ServiceLaneId {
  const val = String(raw ?? 'workplace');
  return (ALLOWED_SERVICE_LANES as readonly string[]).includes(val)
    ? (val as ServiceLaneId)
    : 'workplace';
}

function normalizeCommissionModel(raw: unknown): CommissionModel {
  const val = String(raw ?? 'margin_split_pct');
  return (ALLOWED_COMMISSION_MODELS as readonly string[]).includes(val)
    ? (val as CommissionModel)
    : 'margin_split_pct';
}

export function CustomerProvider({ children }: { children: React.ReactNode }) {
  const { user, authReady, profile, isAdmin, isPartnerAdmin, instanceConfig } = useAuth();
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [selectedAdminCustomerId, setSelectedAdminCustomerId] = useState('');
  const [loadingCustomers, setLoadingCustomers] = useState(false);

  const [serviceCatalog, setServiceCatalog] = useState<ServiceCatalogItem[]>([
    ...DEFAULT_PUBLIC_CATALOG,
  ]);
  const [partnerRules, setPartnerRules] = useState<PartnerRateRule[]>([...DEFAULT_PARTNER_RULES]);
  const [loadingRateCard, setLoadingRateCard] = useState(false);

  const isPinnedCustomerInstance =
    instanceConfig.tenantMode === 'customer' && Boolean(instanceConfig.lockedCustomerId);

  const activeDistributorId = useMemo(
    () => instanceConfig.distributorId || profile?.distributorId || '',
    [instanceConfig.distributorId, profile?.distributorId]
  );

  const loadRateCard = useCallback(async () => {
    if (!authReady || !user || !isFirebaseConfigured) {
      setServiceCatalog([...DEFAULT_PUBLIC_CATALOG]);
      setPartnerRules([...DEFAULT_PARTNER_RULES]);
      return;
    }

    setLoadingRateCard(true);
    try {
      const catSnap = await getDocs(query(collection(db, 'service_catalog'), limit(100)));
      if (catSnap.docs.length > 0) {
        const items: ServiceCatalogItem[] = catSnap.docs.map((d) => {
          const raw = d.data();
          return {
            serviceId: String(raw.serviceId ?? d.id),
            laneId: normalizeLane(raw.laneId),
            displayName: String(raw.displayName ?? d.id),
            description: String(raw.description ?? ''),
            retailCents: Math.max(0, Math.round(Number(raw.retailCents ?? 0))),
            defaultBillingMode: normalizeBilling(raw.defaultBillingMode),
            active: raw.active !== false,
            isPlaceholder: Boolean(raw.isPlaceholder),
            updatedAt: raw.updatedAt,
          };
        });
        setServiceCatalog(items);
      } else {
        setServiceCatalog([...DEFAULT_PUBLIC_CATALOG]);
      }

      // Strictly only load wholesale / profit-share rules for admin or partner_admin
      if (isPartnerAdmin) {
        try {
          const ruleSnap = await getDocs(query(collection(db, 'partner_rate_cards'), limit(100)));
          if (ruleSnap.docs.length > 0) {
            const rules: PartnerRateRule[] = ruleSnap.docs.map((d) => {
              const raw = d.data();
              return {
                serviceId: String(raw.serviceId ?? d.id),
                wholesaleCents: Math.max(0, Math.round(Number(raw.wholesaleCents ?? 0))),
                commissionModel: normalizeCommissionModel(raw.commissionModel),
                partnerSharePct: Math.min(100, Math.max(0, Number(raw.partnerSharePct ?? 0))),
                flatCommissionCents: Math.max(0, Math.round(Number(raw.flatCommissionCents ?? 0))),
                isPlaceholder: Boolean(raw.isPlaceholder),
                updatedAt: raw.updatedAt,
              };
            });
            setPartnerRules(rules);
          } else {
            setPartnerRules([...DEFAULT_PARTNER_RULES]);
          }
        } catch {
          setPartnerRules([...DEFAULT_PARTNER_RULES]);
        }
      } else {
        setPartnerRules([]);
      }
    } catch {
      setServiceCatalog([...DEFAULT_PUBLIC_CATALOG]);
    } finally {
      setLoadingRateCard(false);
    }
  }, [authReady, user, isPartnerAdmin]);

  const loadCustomers = useCallback(async () => {
    if (!authReady || !user || !isFirebaseConfigured) {
      setCustomers([]);
      return;
    }

    setLoadingCustomers(true);
    try {
      // Dedicated single-customer AI Studio instance: hard-pin strictly to lockedCustomerId
      if (isPinnedCustomerInstance) {
        const pinnedId = instanceConfig.lockedCustomerId;
        try {
          const snap = await getDoc(doc(db, 'customers', pinnedId));
          if (snap.exists()) {
            const raw = snap.data();
            setCustomers([
              {
                customerId: pinnedId,
                distributorId: String(raw.distributorId ?? activeDistributorId),
                name: String(raw.name ?? instanceConfig.brandName),
                billingMode: normalizeBilling(raw.billingMode),
                defaultServiceId: String(raw.defaultServiceId ?? 'PANEL5'),
                stripeCustomerId:
                  typeof raw.stripeCustomerId === 'string' ? raw.stripeCustomerId : '',
                createdAt: raw.createdAt,
                updatedAt: raw.updatedAt,
              },
            ]);
          } else {
            setCustomers([
              {
                customerId: pinnedId,
                distributorId: activeDistributorId,
                name: instanceConfig.brandName,
                billingMode: profile?.billingMode ?? 'monthly_net30',
                defaultServiceId: profile?.defaultServiceId ?? 'PANEL5',
              },
            ]);
          }
          setSelectedAdminCustomerId(pinnedId);
        } catch {
          setCustomers([
            {
              customerId: pinnedId,
              distributorId: activeDistributorId,
              name: instanceConfig.brandName,
              billingMode: profile?.billingMode ?? 'monthly_net30',
              defaultServiceId: profile?.defaultServiceId ?? 'PANEL5',
            },
          ]);
          setSelectedAdminCustomerId(pinnedId);
        }
        return;
      }

      if (isPartnerAdmin) {
        const customerMap = new Map<string, CustomerRecord>();
        const colRef = collection(db, 'customers');
        const q =
          !isAdmin && activeDistributorId
            ? query(colRef, where('distributorId', '==', activeDistributorId), limit(100))
            : query(colRef, limit(100));

        const snap = await getDocs(q);
        for (const d of snap.docs) {
          const raw = d.data();
          const cid = String(raw.customerId ?? d.id);
          if (!CUSTOMER_ID_REGEX.test(cid)) continue;
          customerMap.set(cid, {
            customerId: cid,
            distributorId: String(raw.distributorId ?? ''),
            name: String(raw.name ?? cid),
            billingMode: normalizeBilling(raw.billingMode),
            defaultServiceId: String(raw.defaultServiceId ?? 'PANEL5'),
            stripeCustomerId:
              typeof raw.stripeCustomerId === 'string' ? raw.stripeCustomerId : '',
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
          });
        }

        const merged = Array.from(customerMap.values()).sort((a, b) =>
          a.customerId.localeCompare(b.customerId)
        );
        setCustomers(merged);
        setSelectedAdminCustomerId((prev) => {
          if (prev && merged.some((c) => c.customerId === prev)) return prev;
          if (profile?.customerId && merged.some((c) => c.customerId === profile.customerId)) {
            return profile.customerId;
          }
          return merged[0]?.customerId ?? '';
        });
      } else {
        const ownId = profile?.customerId?.trim() ?? '';
        if (!ownId) {
          setCustomers([]);
          return;
        }
        const path = `customers/${ownId}`;
        try {
          const snap = await getDoc(doc(db, 'customers', ownId));
          if (snap.exists()) {
            const raw = snap.data();
            setCustomers([
              {
                customerId: ownId,
                distributorId: String(raw.distributorId ?? activeDistributorId),
                name: String(raw.name ?? ownId),
                billingMode: normalizeBilling(raw.billingMode),
                defaultServiceId: String(
                  raw.defaultServiceId ?? profile?.defaultServiceId ?? 'PANEL5'
                ),
                stripeCustomerId:
                  typeof raw.stripeCustomerId === 'string' ? raw.stripeCustomerId : '',
                createdAt: raw.createdAt,
                updatedAt: raw.updatedAt,
              },
            ]);
          } else {
            setCustomers([
              {
                customerId: ownId,
                distributorId: activeDistributorId,
                name: profile?.displayName || ownId,
                billingMode: profile?.billingMode ?? 'pay_per_profile',
                defaultServiceId: profile?.defaultServiceId ?? 'PANEL5',
              },
            ]);
          }
        } catch (err) {
          handleFirestoreError(err, OperationType.GET, path);
        }
      }
    } catch (err) {
      if (isPartnerAdmin) {
        handleFirestoreError(err, OperationType.LIST, 'customers');
      }
    } finally {
      setLoadingCustomers(false);
    }
  }, [
    authReady,
    user,
    isAdmin,
    isPartnerAdmin,
    isPinnedCustomerInstance,
    instanceConfig.lockedCustomerId,
    instanceConfig.brandName,
    activeDistributorId,
    profile,
  ]);

  useEffect(() => {
    void loadCustomers();
    void loadRateCard();
  }, [loadCustomers, loadRateCard]);

  const activeCustomerId = useMemo(() => {
    if (isPinnedCustomerInstance) return instanceConfig.lockedCustomerId;
    if (isPartnerAdmin) return selectedAdminCustomerId;
    return profile?.customerId ?? '';
  }, [
    isPinnedCustomerInstance,
    instanceConfig.lockedCustomerId,
    isPartnerAdmin,
    selectedAdminCustomerId,
    profile?.customerId,
  ]);

  const activeCustomer = useMemo(
    () => customers.find((c) => c.customerId === activeCustomerId) ?? null,
    [customers, activeCustomerId]
  );

  const partnerRateCard = useMemo(
    () => (isPartnerAdmin ? mergeCatalogAndPartnerRules(serviceCatalog, partnerRules) : []),
    [isPartnerAdmin, serviceCatalog, partnerRules]
  );

  const setActiveCustomerId = useCallback(
    (nextId: string) => {
      if (isPinnedCustomerInstance || !isPartnerAdmin) return;
      setSelectedAdminCustomerId(nextId);
    },
    [isPinnedCustomerInstance, isPartnerAdmin]
  );

  const saveCustomer = useCallback(
    async (input: {
      customerId: string;
      distributorId: string;
      name: string;
      billingMode: BillingMode;
      defaultServiceId: string;
      stripeCustomerId?: string;
      isNew?: boolean;
    }) => {
      if (!isPartnerAdmin) throw new Error('Admin or Partner access required to modify customers.');
      const cid = input.customerId.trim();
      const distId = (input.distributorId || activeDistributorId).trim();
      const name = input.name.trim().slice(0, 120);
      const service = input.defaultServiceId.trim();
      const stripeCust = (input.stripeCustomerId ?? '').trim().slice(0, 64);

      if (!CUSTOMER_ID_REGEX.test(cid)) {
        throw new Error('Customer ID must match PREFIX_xxxxx format (for example SLLT_10001).');
      }
      if (distId && !DISTRIBUTOR_ID_REGEX.test(distId)) {
        throw new Error('Distributor ID may contain only letters, numbers, hyphens, and underscores.');
      }
      if (!name) {
        throw new Error('Enter a customer name.');
      }
      if (service && !SERVICE_ID_REGEX.test(service)) {
        throw new Error('Default Service ID contains invalid characters.');
      }

      const path = `customers/${cid}`;
      const ref = doc(db, 'customers', cid);
      try {
        const existing = await getDoc(ref);
        if (existing.exists()) {
          await updateDoc(ref, {
            distributorId: distId,
            name,
            billingMode: input.billingMode,
            defaultServiceId: service,
            stripeCustomerId: stripeCust,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(ref, {
            customerId: cid,
            distributorId: distId,
            name,
            billingMode: input.billingMode,
            defaultServiceId: service,
            stripeCustomerId: stripeCust,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await loadCustomers();
        setSelectedAdminCustomerId(cid);
      } catch (err) {
        handleFirestoreError(
          err,
          input.isNew ? OperationType.CREATE : OperationType.UPDATE,
          path
        );
      }
    },
    [isPartnerAdmin, activeDistributorId, loadCustomers]
  );

  const saveRateCardItems = useCallback(
    async (items: MergedRateCardItem[]) => {
      if (!isAdmin) {
        throw new Error('Platform Admin access is required to update the master rate card.');
      }
      for (const item of items) {
        const sid = item.serviceId.trim();
        await setDoc(doc(db, 'service_catalog', sid), {
          serviceId: sid,
          laneId: item.laneId,
          displayName: item.displayName.trim().slice(0, 120),
          description: item.description.trim().slice(0, 240),
          retailCents: Math.max(0, Math.round(item.retailCents)),
          defaultBillingMode: item.defaultBillingMode,
          active: Boolean(item.active),
          isPlaceholder: Boolean(item.isPlaceholder),
          updatedAt: serverTimestamp(),
        });
        await setDoc(doc(db, 'partner_rate_cards', sid), {
          serviceId: sid,
          wholesaleCents: Math.max(0, Math.round(item.wholesaleCents)),
          commissionModel: item.commissionModel,
          partnerSharePct: Math.min(100, Math.max(0, item.partnerSharePct)),
          flatCommissionCents: Math.max(0, Math.round(item.flatCommissionCents)),
          isPlaceholder: Boolean(item.isPlaceholder),
          updatedAt: serverTimestamp(),
        });
      }
      await loadRateCard();
    },
    [isAdmin, loadRateCard]
  );

  return (
    <CustomerContext.Provider
      value={{
        customers,
        activeCustomerId,
        activeCustomer,
        activeDistributorId,
        isPinnedCustomerInstance,
        loadingCustomers,
        serviceCatalog,
        partnerRateCard,
        loadingRateCard,
        setActiveCustomerId,
        refreshCustomers: loadCustomers,
        refreshRateCard: loadRateCard,
        saveCustomer,
        saveRateCardItems,
      }}
    >
      {children}
    </CustomerContext.Provider>
  );
}

export function useCustomer() {
  const ctx = useContext(CustomerContext);
  if (!ctx) throw new Error('useCustomer must be used inside CustomerProvider');
  return ctx;
}
