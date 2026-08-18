import { runDailyStorageCheck } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * Daily Vercel Cron target. This deliberately does not modify a customer's
 * balance: it reads Carol and performs an isolated Redis write/read/delete
 * round trip, which exercises the production stack without changing demo data.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");
  const isVercelCron = request.headers.get("user-agent") === "vercel-cron/1.0";

  if (secret && authorization !== `Bearer ${secret}`) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // Without CRON_SECRET, only accept Vercel's scheduler. The operation is
  // harmless, but this avoids turning it into a public arbitrary ping route.
  if (!secret && !isVercelCron) {
    return Response.json(
      { ok: false, error: "Set CRON_SECRET or invoke through Vercel Cron." },
      { status: 401 },
    );
  }

  try {
    const check = await runDailyStorageCheck();
    return Response.json({ ok: true, check });
  } catch (error) {
    console.error("[cron] daily demo check failed:", error);
    return Response.json(
      { ok: false, error: error instanceof Error ? error.message : "Daily check failed." },
      { status: 500 },
    );
  }
}
