"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Customer, CustomerSummary, UpdateAction } from "@/lib/types";
import { notifySupportOpened } from "@/lib/support-bus";
import { formatMoney, formatPoints } from "@/lib/utils";

export interface Toast {
  id: number;
  title: string;
  detail?: string;
  variant: "points" | "wallet" | "info" | "error";
}

interface RewardsContextValue {
  customer: Customer;
  customers: CustomerSummary[];
  activeId: string;
  goals: { points: number; vipSpend: number };
  /** True while a mutation the user triggered is in flight. */
  pending: boolean;
  /** Set when the last poll or mutation failed, so the UI can show a banner. */
  error: string | null;
  toasts: Toast[];
  selectCustomer: (id: string) => void;
  addPoints: (points: number, label?: string) => Promise<void>;
  addWallet: (amount: number, label?: string) => Promise<void>;
  simulateWebhook: () => Promise<void>;
  resetDemo: () => Promise<void>;
  isLoyaltyRun: boolean;
  startLoyaltyRun: () => void;
  endLoyaltyRun: () => void;
  setSupportCustomer: (id: string | null) => void;
  dismissToast: (id: number) => void;
}

const RewardsContext = createContext<RewardsContextValue | null>(null);

/** How often we re-read the profile to pick up out-of-band agent writes. */
const POLL_MS = 2500;
const LOYALTY_CUSTOMER = "carol_foster";
const LOYALTY_RUN_STORAGE = "zen-ecommerce:loyalty-run";
const LOYALTY_START_STORAGE = "zen-ecommerce:start-loyalty-run";

export function RewardsProvider({
  initialCustomer,
  initialCustomers,
  goals,
  children,
}: {
  initialCustomer: Customer;
  initialCustomers: CustomerSummary[];
  goals: { points: number; vipSpend: number };
  children: React.ReactNode;
}) {
  const [customer, setCustomer] = useState(initialCustomer);
  const [customers] = useState(initialCustomers);
  const [activeId, setActiveId] = useState(initialCustomer.id);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [isLoyaltyRun, setIsLoyaltyRun] = useState(false);
  const loyaltyRunRef = useRef<string | null>(null);
  const supportCustomerRef = useRef<string | null>(null);
  const startingLoyaltyRun = useRef(false);

  const toastSeq = useRef(0);
  /**
   * Balances the UI has already reflected. Compared against poll results to
   * detect changes that originated outside this tab (e.g. an AI agent).
   */
  const known = useRef({ points: initialCustomer.points, wallet: initialCustomer.wallet });
  /** Guards against a switch mid-flight applying the previous customer's data. */
  const activeIdRef = useRef(initialCustomer.id);
  /**
   * Set when switching profiles: the next applied payload belongs to a different
   * person, so diffing it against the previous balances would toast nonsense.
   */
  const skipNextAnnounce = useRef(false);

  const pushToast = useCallback((toast: Omit<Toast, "id">) => {
    toastSeq.current += 1;
    const id = toastSeq.current;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
    return id;
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  /** Applies a fresh profile, announcing any balance drift we didn't initiate. */
  const applyCustomer = useCallback(
    (next: Customer, { announce }: { announce: boolean }) => {
      if (next.id !== activeIdRef.current) return;

      // First payload after a profile switch establishes a baseline silently.
      if (skipNextAnnounce.current) {
        skipNextAnnounce.current = false;
        known.current = { points: next.points, wallet: next.wallet };
        setCustomer(next);
        return;
      }

      if (announce) {
        const dPoints = next.points - known.current.points;
        const dWallet = Math.round((next.wallet - known.current.wallet) * 100) / 100;

        if (dPoints !== 0) {
          pushToast({
            variant: "points",
            title: `${dPoints > 0 ? "+" : "−"}${formatPoints(Math.abs(dPoints))} points`,
            detail: `Balance is now ${formatPoints(next.points)} · updated via API`,
          });
        }
        if (dWallet !== 0) {
          pushToast({
            variant: "wallet",
            title: `${dWallet > 0 ? "+" : "−"}${formatMoney(Math.abs(dWallet))} wallet`,
            detail: `Balance is now ${formatMoney(next.wallet)} · updated via API`,
          });
        }
      }

      known.current = { points: next.points, wallet: next.wallet };
      setCustomer(next);
    },
    [pushToast],
  );

  // Poll for out-of-band updates so agent writes land without a refresh.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    if (activeId === LOYALTY_CUSTOMER) {
      loyaltyRunRef.current = sessionStorage.getItem(LOYALTY_RUN_STORAGE);
      if (loyaltyRunRef.current) skipNextAnnounce.current = true;
    }

    async function poll() {
      const runId = loyaltyRunRef.current;
      try {
        const query = new URLSearchParams({ id: activeId });
        if (runId) query.set("loyalty_run_id", runId);
        const res = await fetch(`/api/customer?${query}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const data = await res.json();
        if (cancelled || runId !== loyaltyRunRef.current || !data?.customer) return;
        applyCustomer(data.customer, { announce: true });
        setIsLoyaltyRun(Boolean(runId));
        setError(null);
      } catch (err) {
        if (cancelled || controller.signal.aborted || runId !== loyaltyRunRef.current) return;
        setError(err instanceof Error ? err.message : "Could not reach the rewards API.");
      }
    }

    const timer = setInterval(poll, POLL_MS);
    void poll();

    return () => {
      cancelled = true;
      controller.abort();
      clearInterval(timer);
    };
  }, [activeId, applyCustomer]);

  const endLoyaltyRun = useCallback(() => {
    if (!loyaltyRunRef.current) return;
    loyaltyRunRef.current = null;
    sessionStorage.removeItem(LOYALTY_RUN_STORAGE);
    skipNextAnnounce.current = true;
    setIsLoyaltyRun(false);
  }, []);

  const selectCustomer = useCallback((id: string) => {
    if (id === activeIdRef.current) return;
    endLoyaltyRun();
    supportCustomerRef.current = null;
    activeIdRef.current = id;
    skipNextAnnounce.current = true;
    setActiveId(id);
  }, [endLoyaltyRun]);

  const prepareLoyaltyConversation = useCallback(async () => {
    if (startingLoyaltyRun.current) return;
    const zE = window.zE;
    if (activeIdRef.current !== LOYALTY_CUSTOMER || supportCustomerRef.current !== LOYALTY_CUSTOMER || !zE) {
      throw new Error("Wait for Carol’s support chat to connect, then try again.");
    }
    startingLoyaltyRun.current = true;
    setPending(true);
    try {
      const conversationId = await new Promise<string>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error("Chat took too long to start. Try again.")), 12000);
        zE("messenger:get", "config", (config: { canUserCreateMoreConversations: boolean }) => {
          if (!config.canUserCreateMoreConversations) {
            window.clearTimeout(timeout);
            reject(new Error("The support chat cannot create another conversation right now."));
            return;
          }
          zE("messenger", "newConversation", {}, (error: { message?: string } | null, conversation?: { id: string }) => {
            window.clearTimeout(timeout);
            if (error || !conversation?.id) {
              reject(new Error(error?.message || "Could not start a fresh support chat."));
              return;
            }
            resolve(conversation.id);
          });
        });
      });
      const response = await fetch("/api/customer/loyalty-run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversation_id: conversationId }),
      });
      const data = await response.json();
      if (!response.ok || data?.loyalty_run_id !== conversationId || !data?.customer) {
        throw new Error(data?.error || "Could not prepare Carol’s points history.");
      }
      if (activeIdRef.current !== LOYALTY_CUSTOMER || supportCustomerRef.current !== LOYALTY_CUSTOMER) {
        throw new Error("Select Carol and start a new loyalty run.");
      }

      loyaltyRunRef.current = conversationId;
      sessionStorage.setItem(LOYALTY_RUN_STORAGE, conversationId);
      applyCustomer(data.customer, { announce: false });
      setIsLoyaltyRun(true);
      setError(null);
      zE("messenger", "open");
      zE("messenger:ui", "navigation", { screen: "Conversation", options: { conversationId } });
      notifySupportOpened();
    } finally {
      startingLoyaltyRun.current = false;
      setPending(false);
    }
  }, [applyCustomer]);

  const setSupportCustomer = useCallback((id: string | null) => {
    supportCustomerRef.current = id;
    if (sessionStorage.getItem(LOYALTY_START_STORAGE) !== "1") return;

    sessionStorage.removeItem(LOYALTY_START_STORAGE);
    void prepareLoyaltyConversation().catch((error: unknown) => {
      pushToast({
        variant: "error",
        title: "Could not start the loyalty run",
        detail: error instanceof Error ? error.message : "Try starting the run again.",
      });
    });
  }, [prepareLoyaltyConversation, pushToast]);

  const startLoyaltyRun = useCallback(() => {
    if (activeIdRef.current !== LOYALTY_CUSTOMER || startingLoyaltyRun.current) return;
    // Reinitialize the widget before opening a new chat. Reusing its client
    // after a previous conversation can attach the new chat to an anonymous user.
    startingLoyaltyRun.current = true;
    setPending(true);
    sessionStorage.setItem(LOYALTY_START_STORAGE, "1");
    window.location.reload();
  }, []);

  /** Shared POST helper: mutates, applies the response, and toasts the delta. */
  const mutate = useCallback(
    async (
      endpoint: "update-points" | "update-wallet",
      body: Record<string, unknown>,
      describe: (delta: number, next: Customer) => Omit<Toast, "id"> | null,
    ) => {
      if (startingLoyaltyRun.current || loyaltyRunRef.current) {
        setError("End the loyalty run before making a manual balance update.");
        return;
      }
      setPending(true);
      try {
        const res = await fetch(`/api/customer/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: activeIdRef.current, ...body }),
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);

        // Apply without announcing, then emit our own richer toast.
        if (loyaltyRunRef.current) return;
        applyCustomer(data.customer, { announce: false });
        const toast = describe(data.delta, data.customer);
        if (toast) pushToast(toast);
        setError(null);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Update failed.";
        setError(message);
        pushToast({ variant: "error", title: "Update failed", detail: message });
      } finally {
        setPending(false);
      }
    },
    [applyCustomer, pushToast],
  );

  const addPoints = useCallback(
    (points: number, label?: string) =>
      mutate(
        "update-points",
        { action: "add" satisfies UpdateAction, points, label },
        (delta, next) => ({
          variant: "points",
          title: `${delta >= 0 ? "+" : "−"}${formatPoints(Math.abs(delta))} points`,
          detail: `${label ?? "Points added"} · balance ${formatPoints(next.points)}`,
        }),
      ),
    [mutate],
  );

  const addWallet = useCallback(
    (amount: number, label?: string) =>
      mutate(
        "update-wallet",
        { action: "add" satisfies UpdateAction, amount, label },
        (delta, next) => ({
          variant: "wallet",
          title: `${delta >= 0 ? "+" : "−"}${formatMoney(Math.abs(delta))} wallet`,
          detail: `${label ?? "Wallet credited"} · balance ${formatMoney(next.wallet)}`,
        }),
      ),
    [mutate],
  );

  /** Mimics an agent resolving a ticket: goodwill points plus a wallet credit. */
  const simulateWebhook = useCallback(async () => {
    await mutate(
      "update-points",
      {
        action: "add" satisfies UpdateAction,
        points: 250,
        label: "AI agent: goodwill for delayed order",
        source: "webhook",
      },
      (delta, next) => ({
        variant: "points",
        title: "AI agent webhook received",
        detail: `+${formatPoints(Math.abs(delta))} points · balance ${formatPoints(next.points)}`,
      }),
    );
    await mutate(
      "update-wallet",
      {
        action: "add" satisfies UpdateAction,
        amount: 10,
        label: "AI agent: shipping refund",
        source: "webhook",
      },
      (delta, next) => ({
        variant: "wallet",
        title: "AI agent issued a refund",
        detail: `+${formatMoney(Math.abs(delta))} · balance ${formatMoney(next.wallet)}`,
      }),
    );
  }, [mutate]);

  const resetDemo = useCallback(async () => {
    if (startingLoyaltyRun.current || loyaltyRunRef.current) return;
    setPending(true);
    try {
      const res = await fetch("/api/reset", { method: "POST", cache: "no-store" });
      if (!res.ok) throw new Error(`Reset failed (${res.status})`);

      const profile = await fetch(`/api/customer?id=${encodeURIComponent(activeIdRef.current)}`, {
        cache: "no-store",
      }).then((r) => r.json());

      if (profile?.customer) applyCustomer(profile.customer, { announce: false });
      pushToast({ variant: "info", title: "Demo reset", detail: "All profiles back to seed values." });
      setError(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Reset failed.";
      setError(message);
      pushToast({ variant: "error", title: "Reset failed", detail: message });
    } finally {
      setPending(false);
    }
  }, [applyCustomer, pushToast]);

  const value = useMemo<RewardsContextValue>(
    () => ({
      customer,
      customers,
      activeId,
      goals,
      pending,
      error,
      toasts,
      selectCustomer,
      addPoints,
      addWallet,
      simulateWebhook,
      resetDemo,
      isLoyaltyRun,
      startLoyaltyRun,
      endLoyaltyRun,
      setSupportCustomer,
      dismissToast,
    }),
    [
      customer,
      customers,
      activeId,
      goals,
      pending,
      error,
      toasts,
      selectCustomer,
      addPoints,
      addWallet,
      simulateWebhook,
      resetDemo,
      isLoyaltyRun,
      startLoyaltyRun,
      endLoyaltyRun,
      setSupportCustomer,
      dismissToast,
    ],
  );

  return <RewardsContext.Provider value={value}>{children}</RewardsContext.Provider>;
}

export function useRewards() {
  const ctx = useContext(RewardsContext);
  if (!ctx) throw new Error("useRewards must be used inside <RewardsProvider>.");
  return ctx;
}
