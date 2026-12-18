import { readJson } from "@/lib/api";
import { createLoyaltyRun, isLoyaltyRunId } from "@/lib/db";

export async function POST(request: Request) {
  const body = await readJson(request);
  const runId = body?.conversation_id;
  if (!isLoyaltyRunId(runId)) {
    return Response.json({ ok: false, error: "Provide a valid conversation ID." }, { status: 400 });
  }

  try {
    const customer = await createLoyaltyRun(runId);
    return Response.json(
      { ok: true, loyalty_run_id: runId, customer },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return Response.json(
      { ok: false, error: "Rewards are temporarily unavailable." },
      { status: 503 },
    );
  }
}
