import { Redis } from "@upstash/redis";
import type {
  ActivityEntry,
  ActivitySource,
  Customer,
  CustomerSummary,
  UpdateAction,
} from "./types";
import { DEFAULT_CUSTOMER_ID, POINTS_GOAL, VIP_SPEND_GOAL, seed } from "./seed";

export { DEFAULT_CUSTOMER_ID, POINTS_GOAL, VIP_SPEND_GOAL };

/**
 * Storage has two backends:
 *
 * - **Redis** (when `KV_REST_API_URL`/`KV_REST_API_TOKEN` or the `UPSTASH_*`
 *   equivalents are set). Required in serverless, where each request may hit a
 *   different instance and instances are recycled when idle — in-memory writes
 *   silently vanish there.
 * - **In-memory**, kept on `globalThis` so it survives dev hot reloads. Fine for
 *   local development and resets whenever the process restarts.
 *
 * Mutations compare the current Redis value before replacing the customer
 * snapshot. Each loyalty run keeps its balance, history, and order receipts
 * together in one separate Redis value.
 */

const REDIS_KEY = "zen:customers:v1";
const LAST_DAILY_CHECK_KEY = "zen:cron:last-daily-check";

function redisClient(automaticDeserialization = true): Redis | null {
  const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return new Redis({ url, token, automaticDeserialization });
}

/** Which backend is active, for the /api/health readout. */
export function storageMode(): "redis" | "memory" {
  return redisClient() ? "redis" : "memory";
}

export interface DailyStorageCheck {
  at: string;
  storage: "redis" | "memory";
  customerId: string;
  points: number;
  wallet: number;
  readWriteProbe: "passed" | "skipped";
}

/**
 * Exercises Redis without touching demo balances. The temporary key proves a
 * complete write/read/delete round trip, while reading Carol proves the real
 * customer dataset is still available. The last successful result is retained
 * so /api/health can show when the scheduled check last ran.
 */
export async function runDailyStorageCheck(): Promise<DailyStorageCheck> {
  const customer = await getCustomer(DEFAULT_CUSTOMER_ID);
  if (!customer) throw new Error(`Customer ${DEFAULT_CUSTOMER_ID} is missing.`);

  const redis = redisClient();
  const result: DailyStorageCheck = {
    at: new Date().toISOString(),
    storage: redis ? "redis" : "memory",
    customerId: customer.id,
    points: customer.points,
    wallet: customer.wallet,
    readWriteProbe: redis ? "passed" : "skipped",
  };

  if (!redis) return result;

  const probeKey = `zen:cron:probe:${crypto.randomUUID()}`;
  const marker = crypto.randomUUID();

  try {
    await redis.set(probeKey, marker, { ex: 60 });
    const stored = await redis.get<string>(probeKey);
    if (stored !== marker) throw new Error("Redis probe returned a different value.");
    await redis.del(probeKey);
    await redis.set(LAST_DAILY_CHECK_KEY, result);
    return result;
  } finally {
    // Best-effort cleanup if the read or retained-result write failed.
    await redis.del(probeKey).catch(() => undefined);
  }
}

export async function getLastDailyStorageCheck(): Promise<DailyStorageCheck | null> {
  const redis = redisClient();
  if (!redis) return null;
  return redis.get<DailyStorageCheck>(LAST_DAILY_CHECK_KEY);
}

const globalStore = globalThis as typeof globalThis & {
  __zenEcommerceStore?: Customer[];
};

function memoryRead(): Customer[] {
  if (!globalStore.__zenEcommerceStore) globalStore.__zenEcommerceStore = seed();
  return globalStore.__zenEcommerceStore;
}

async function readAll(): Promise<Customer[]> {
  const redis = redisClient();
  if (!redis) return memoryRead();

  try {
    // The REST client returns parsed JSON, so this is already an object.
    const stored = await redis.get<Customer[]>(REDIS_KEY);
    if (Array.isArray(stored) && stored.length > 0) return stored;

    const fresh = seed();
    if (stored === null) await redis.set(REDIS_KEY, fresh, { nx: true });
    return fresh;
  } catch (error) {
    // Never take the demo down over a storage hiccup; degrade to memory.
    console.error("[db] Redis read failed, falling back to memory:", error);
    return memoryRead();
  }
}

async function writeAll(customers: Customer[]): Promise<void> {
  const redis = redisClient();
  if (!redis) {
    globalStore.__zenEcommerceStore = customers;
    return;
  }

  try {
    await redis.set(REDIS_KEY, customers);
  } catch (error) {
    console.error("[db] Redis write failed, falling back to memory:", error);
    globalStore.__zenEcommerceStore = customers;
  }
}

function clone(customer: Customer): Customer {
  return { ...customer, activity: customer.activity.map((a) => ({ ...a })) };
}

/** Money is rounded to cents to keep float drift out of the UI. */
function toCents(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function listCustomers(): Promise<CustomerSummary[]> {
  const customers = await readAll();
  return customers.map(({ id, name, initials, tier }) => ({ id, name, initials, tier }));
}

export async function getCustomer(id?: string | null): Promise<Customer | undefined> {
  const wanted = id?.trim() || DEFAULT_CUSTOMER_ID;
  const customer = (await readAll()).find((c) => c.id === wanted);
  return customer ? clone(customer) : undefined;
}

function record(customer: Customer, entry: Omit<ActivityEntry, "id" | "at">) {
  customer.activity.unshift({
    ...entry,
    // Random suffix keeps ids unique without a shared counter across instances.
    id: `${customer.id}-act-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
  });
  // Keep the demo timeline short enough to read at a glance.
  customer.activity = customer.activity.slice(0, 12);
}

export interface UpdateResult {
  customer: Customer;
  /** Signed delta actually applied, useful for toast copy. */
  delta: number;
  previous: number;
}

type BalanceMutation = (customer: Customer) => { previous: number; delta: number };

function updateCustomer(
  customers: Customer[],
  id: string,
  mutate: BalanceMutation,
): UpdateResult | undefined {
  const customer = customers.find((record) => record.id === id);
  if (!customer) return undefined;

  return { ...mutate(customer), customer: clone(customer) };
}

const MAX_WRITE_ATTEMPTS = 16;

const COMMIT_SNAPSHOT = `
  if (redis.call("GET", KEYS[1]) or "") ~= ARGV[1] then
    return 0
  end
  redis.call("SET", KEYS[1], ARGV[2], "KEEPTTL")
  return 1
`;

function customerSnapshot(stored: string | null): Customer[] {
  if (stored === null) return seed();

  const customers = JSON.parse(stored);
  if (!Array.isArray(customers) || customers.length === 0) throw new Error("Invalid customer snapshot");
  return customers;
}

async function commitSnapshot(
  redis: Redis,
  key: string,
  stored: string | null,
  snapshot: Customer[] | LoyaltyRun,
): Promise<boolean> {
  const args = [stored ?? "", JSON.stringify(snapshot)];
  return (await redis.eval<string[], number>(COMMIT_SNAPSHOT, [key], args)) === 1;
}

async function applyUpdate(
  id: string,
  mutate: BalanceMutation,
): Promise<UpdateResult | undefined> {
  const wanted = id?.trim() || DEFAULT_CUSTOMER_ID;
  const redis = redisClient(false);

  if (redis) {
    try {
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        const stored = await redis.get<string>(REDIS_KEY);
        const customers = customerSnapshot(stored);
        const result = updateCustomer(customers, wanted, mutate);
        if (!result || await commitSnapshot(redis, REDIS_KEY, stored, customers)) return result;
      }
      console.error("[db] Redis update conflicted repeatedly, falling back to memory");
    } catch (error) {
      console.error("[db] Redis update failed, falling back to memory:", error);
    }
  }

  return updateCustomer(memoryRead(), wanted, mutate);
}

export const LOYALTY_ELIGIBLE_ORDER = "54321";
export const LOYALTY_CREDITED_ORDER = "65432";
export const LOYALTY_BONUS_POINTS = 100;

const LOYALTY_STARTING_POINTS = 5028;
const LOYALTY_RUN_PREFIX = "zen:loyalty-run:v1:";

interface LoyaltyRun {
  customer: Customer;
  creditedOrders: Record<string, number>;
}

export function isLoyaltyRunId(value: unknown): value is string {
  if (typeof value !== "string") return false;

  return /^[a-f0-9]{24}$/.test(value)
    || /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

function requireLoyaltyRedis(): Redis {
  const redis = redisClient(false);
  if (!redis) throw new Error("Durable loyalty storage is not configured");
  return redis;
}

function loyaltySnapshot(stored: string): LoyaltyRun {
  const run: LoyaltyRun = JSON.parse(stored);
  if (run.customer?.id !== DEFAULT_CUSTOMER_ID
    || !Number.isSafeInteger(run.customer.points)
    || !Array.isArray(run.customer.activity)
    || !Number.isSafeInteger(run.creditedOrders?.[LOYALTY_CREDITED_ORDER])) {
    throw new Error("Invalid loyalty run");
  }
  return run;
}

export async function createLoyaltyRun(runId: string): Promise<Customer> {
  const redis = requireLoyaltyRedis();
  const customer = seed().find(({ id }) => id === DEFAULT_CUSTOMER_ID);
  if (!customer) throw new Error("Default customer profile is missing");

  customer.points = LOYALTY_STARTING_POINTS;
  customer.activity.unshift({
    id: `${customer.id}-order-${LOYALTY_CREDITED_ORDER}`,
    label: `Order ${LOYALTY_CREDITED_ORDER} bonus points`,
    points: LOYALTY_BONUS_POINTS,
    at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    source: "webhook",
  });

  const run: LoyaltyRun = {
    customer,
    creditedOrders: { [LOYALTY_CREDITED_ORDER]: LOYALTY_STARTING_POINTS - LOYALTY_BONUS_POINTS },
  };
  const key = LOYALTY_RUN_PREFIX + runId;
  if (await redis.set(key, JSON.stringify(run), { nx: true }) === "OK") return customer;

  const existing = await redis.get<string>(key);
  if (existing === null) throw new Error("Could not read the existing loyalty run");
  return loyaltySnapshot(existing).customer;
}

export async function getLoyaltyRunCustomer(runId: string): Promise<Customer | undefined> {
  const redis = requireLoyaltyRedis();
  const stored = await redis.get<string>(LOYALTY_RUN_PREFIX + runId);
  return stored === null ? undefined : loyaltySnapshot(stored).customer;
}

export interface OrderCredit {
  status: "credited" | "already_credited";
  previousBalance: number;
  balance: number;
}

export async function creditLoyaltyRunOrder(runId: string, orderNumber: string): Promise<OrderCredit | undefined> {
  const redis = requireLoyaltyRedis();
  const key = LOYALTY_RUN_PREFIX + runId;
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const stored = await redis.get<string>(key);
    if (stored === null) return undefined;

    const run = loyaltySnapshot(stored);
    const { customer, creditedOrders } = run;
    const receipt = creditedOrders[orderNumber];
    if (receipt !== undefined) {
      if (!Number.isSafeInteger(receipt)) throw new Error("Invalid order receipt");
      return { status: "already_credited", previousBalance: receipt, balance: customer.points };
    }
    if (orderNumber !== LOYALTY_ELIGIBLE_ORDER) throw new Error("This order cannot be credited");

    const previousBalance = customer.points;
    customer.points += LOYALTY_BONUS_POINTS;
    if (!Number.isSafeInteger(customer.points)) throw new Error("Invalid resulting points balance");
    creditedOrders[orderNumber] = previousBalance;
    record(customer, {
      label: `Order ${orderNumber} bonus points`,
      points: LOYALTY_BONUS_POINTS,
      source: "webhook",
    });

    if (await commitSnapshot(redis, key, stored, run)) {
      return { status: "credited", previousBalance, balance: customer.points };
    }
  }

  throw new Error("Concurrent updates prevented the order credit");
}

export function updatePoints(
  id: string,
  action: UpdateAction,
  points: number,
  options: { label?: string; source?: ActivitySource } = {},
): Promise<UpdateResult | undefined> {
  const { label, source = "api" } = options;

  return applyUpdate(id, (customer) => {
    const previous = customer.points;
    // Balances never go negative, even if an agent sends an oversized deduction.
    const next = Math.max(0, Math.round(action === "add" ? previous + points : points));
    customer.points = next;

    const delta = next - previous;
    record(customer, {
      label: label ?? (action === "set" ? "Points balance set" : "Points adjusted"),
      points: delta,
      source,
    });
    return { previous, delta };
  });
}

export function updateWallet(
  id: string,
  action: UpdateAction,
  amount: number,
  options: { label?: string; source?: ActivitySource } = {},
): Promise<UpdateResult | undefined> {
  const { label, source = "api" } = options;

  return applyUpdate(id, (customer) => {
    const previous = customer.wallet;
    const next = Math.max(0, toCents(action === "add" ? previous + amount : amount));
    customer.wallet = next;

    const delta = toCents(next - previous);
    record(customer, {
      label: label ?? (action === "set" ? "Wallet balance set" : "Wallet adjusted"),
      amount: delta,
      source,
    });
    return { previous, delta };
  });
}

/** Restores every profile to its seed values. Used by the demo drawer. */
export async function resetStore(): Promise<void> {
  await writeAll(seed());
}
