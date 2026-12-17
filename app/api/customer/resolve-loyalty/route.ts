import { timingSafeEqual } from "node:crypto";
import { readJson } from "@/lib/api";
import { creditOrderPoints } from "@/lib/db";

const ELIGIBLE_CUSTOMER_ID = "carol_foster";
const ELIGIBLE_ORDER = "54321";
const BONUS_POINTS = 100;

function withoutCredit(status: string, reason: string, httpStatus: number, orderNumber: string | null = null) {
  return Response.json({
    status,
    order_number: orderNumber,
    points_added: 0,
    previous_balance: null,
    balance: null,
    reason,
  }, { status: httpStatus });
}

export async function POST(request: Request) {
  const token = process.env.LOYALTY_RESOLUTION_TOKEN?.trim();
  if (!token) return withoutCredit("unavailable", "Order credit is unavailable.", 503);

  const received = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
  const expected = Buffer.from(token);
  const supplied = Buffer.from(received);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return withoutCredit("unauthorized", "The action connection is unauthorized.", 401);
  }

  const body = await readJson(request);
  const rawOrder = body?.order_number;
  const orderNumber = typeof rawOrder === "string"
    ? rawOrder.trim()
    : Number.isSafeInteger(rawOrder) ? String(rawOrder) : "";
  if (!/^\d{1,20}$/.test(orderNumber) || typeof body?.customer_id !== "string" || !body.customer_id.trim()) {
    return withoutCredit("invalid_request", "Provide the authenticated customer ID and order number.", 400);
  }
  if (body.customer_id !== ELIGIBLE_CUSTOMER_ID) {
    return withoutCredit("needs_review", "This customer’s order needs manual review.", 200, orderNumber);
  }
  if (orderNumber !== ELIGIBLE_ORDER) {
    return withoutCredit("needs_review", "This order needs manual review.", 200, orderNumber);
  }

  try {
    const result = await creditOrderPoints(body.customer_id, orderNumber, BONUS_POINTS);
    if (!result) return withoutCredit("needs_review", "The customer record needs manual review.", 200, orderNumber);

    const credited = result.status === "credited";
    return Response.json({
      status: result.status,
      order_number: orderNumber,
      points_added: credited ? BONUS_POINTS : 0,
      previous_balance: result.previousBalance,
      balance: result.balance,
      reason: credited ? "The missing bonus points were added." : "The bonus points for this order were already added.",
    });
  } catch (error) {
    console.error("[loyalty] Could not confirm order credit:", error);
    return withoutCredit("unavailable", "The system could not confirm the credit. Please retry.", 503, orderNumber);
  }
}
