import { fail, ok, preflight } from "@/lib/api";
import {
  DEFAULT_CUSTOMER_ID,
  POINTS_GOAL,
  VIP_SPEND_GOAL,
  getCustomer,
  getLoyaltyRunCustomer,
  isLoyaltyRunId,
  listCustomers,
} from "@/lib/db";

export const dynamic = "force-dynamic";

/** GET /api/customer?id=carol_foster — omit `id` to get the default profile. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const id = params.get("id") ?? DEFAULT_CUSTOMER_ID;
  const runId = params.get("loyalty_run_id");
  if (runId !== null) {
    if (!isLoyaltyRunId(runId)) return fail("Invalid loyalty run.", 400);
    if (id !== DEFAULT_CUSTOMER_ID) return fail("Loyalty run not found.", 404);

    try {
      const customer = await getLoyaltyRunCustomer(runId);
      if (!customer) return fail("Loyalty run not found.", 404);
      return Response.json({
        ok: true,
        customer,
        goals: { points: POINTS_GOAL, vipSpend: VIP_SPEND_GOAL },
      }, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return fail("Rewards are temporarily unavailable.", 503);
    }
  }

  const customer = await getCustomer(id);

  if (!customer) {
    return fail(`Unknown customer id: ${id}`, 404, {
      available: (await listCustomers()).map((c) => c.id),
    });
  }

  return ok({
    ok: true,
    customer,
    goals: { points: POINTS_GOAL, vipSpend: VIP_SPEND_GOAL },
  });
}

export async function OPTIONS() {
  return preflight();
}
