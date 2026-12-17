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
 * snapshot. The same operation can persist an order receipt with the balance
 * and activity update.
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
// The hash tag keeps the receipt and the legacy customer key in the same Redis slot.
const ORDER_RECEIPT_PREFIX = `{${REDIS_KEY}}:loyalty-credit:`;

const COMMIT_CUSTOMERS = `
  if (redis.call("GET", KEYS[1]) or "") ~= ARGV[1] then
    return 0
  end
  if #KEYS == 1 then
    redis.call("SET", KEYS[1], ARGV[2])
  else
    if redis.call("EXISTS", KEYS[2]) == 1 then
      return 0
    end
    redis.call("MSET", KEYS[1], ARGV[2], KEYS[2], ARGV[3])
  end
  return 1
`;

function customerSnapshot(stored: string | null): Customer[] {
  if (stored === null) return seed();

  const customers = JSON.parse(stored);
  if (!Array.isArray(customers) || customers.length === 0) throw new Error("Invalid customer snapshot");
  return customers;
}

async function commitCustomers(
  redis: Redis,
  stored: string | null,
  customers: Customer[],
  receipt?: { key: string; previousBalance: number },
): Promise<boolean> {
  const keys = [REDIS_KEY];
  const args = [stored ?? "", JSON.stringify(customers)];
  if (receipt) {
    keys.push(receipt.key);
    args.push(String(receipt.previousBalance));
  }
  return (await redis.eval<string[], number>(COMMIT_CUSTOMERS, keys, args)) === 1;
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
        if (!result || await commitCustomers(redis, stored, customers)) return result;
      }
      console.error("[db] Redis update conflicted repeatedly, falling back to memory");
    } catch (error) {
      console.error("[db] Redis update failed, falling back to memory:", error);
    }
  }

  return updateCustomer(memoryRead(), wanted, mutate);
}

export interface OrderCredit {
  status: "credited" | "already_credited";
  previousBalance: number;
  balance: number;
}

export async function creditOrderPoints(
  customerId: string,
  orderNumber: string,
  points: number,
): Promise<OrderCredit | undefined> {
  const redis = redisClient(false);
  if (!redis) throw new Error("Durable storage is not configured");

  // Independent of the limited Activity history and any dashboard balance reset.
  const receiptKey = `${ORDER_RECEIPT_PREFIX}${customerId}:${orderNumber}`;
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const [stored, receipt] = await redis.mget<[string | null, string | null]>(REDIS_KEY, receiptKey);
    const customers = customerSnapshot(stored);
    const customer = customers.find((record) => record.id === customerId);
    if (!customer) return undefined;
    if (!Number.isSafeInteger(customer.points)) throw new Error("Invalid points balance");

    if (receipt !== null) {
      const previousBalance = Number(receipt);
      if (!Number.isSafeInteger(previousBalance)) throw new Error("Invalid order receipt");
      return { status: "already_credited", previousBalance, balance: customer.points };
    }

    const previousBalance = customer.points;
    customer.points += points;
    if (!Number.isSafeInteger(customer.points)) throw new Error("Invalid resulting points balance");
    record(customer, {
      label: `Order ${orderNumber} bonus points`,
      points,
      source: "webhook",
    });

    if (await commitCustomers(redis, stored, customers, { key: receiptKey, previousBalance })) {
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
