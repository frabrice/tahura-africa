import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, clientIp, json, preflight, serverError, tooMany, underLimit } from "../_shared/security.ts";
import { intouchStatus } from "../_shared/intouch.ts";

// InTouch calls this when a mobile-money payment finishes. Deploy with
// --no-verify-jwt (InTouch has no Supabase login). The body is only a hint:
// the outcome is always asked from InTouch's own status API, and the amount
// was fixed by the server when the payment started. Safe to call many times.

async function parseBody(req: Request): Promise<Record<string, string>> {
  const text = await req.text();
  try {
    if (text.trim().startsWith("{")) return JSON.parse(text);
    const obj: Record<string, string> = {};
    new URLSearchParams(text).forEach((v, k) => (obj[k] = v));
    return obj;
  } catch {
    return {};
  }
}

const ack = (req: Request) => json(req, { message: "success", success: true, request_id: "" });

Deno.serve(async (req: Request) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== "POST") return json(req, { error: "Use POST" }, 405);

  try {
    if (!(await underLimit(`intouch-callback:${clientIp(req)}`, 120, 60))) return tooMany(req);

    const body = await parseBody(req);
    const requestId = String(body.requesttransactionid || body.requestTransactionId || "");
    if (!requestId) return json(req, { message: "missing requesttransactionid", success: false }, 400);

    const { data: payment } = await admin.from("payments")
      .select("id, amount, currency, status, intouch_transaction_id")
      .eq("intouch_request_id", requestId).maybeSingle();
    // Unknown or already settled: acknowledge and change nothing.
    if (!payment || payment.status !== "pending") return ack(req);

    const hintedTx = body.transactionid || body.transactionId || payment.intouch_transaction_id || null;
    const { outcome, transactionId } = await intouchStatus(requestId, hintedTx ? String(hintedTx) : null);

    if (outcome === "success") {
      // InTouch only ever charged the amount the server asked for.
      await admin.rpc("fn_settle_payment", {
        p_payment_id: payment.id,
        p_provider_tx: transactionId,
        p_paid_amount: Number(payment.amount),
        p_paid_currency: payment.currency,
      });
    } else if (outcome === "failed") {
      await admin.rpc("fn_fail_payment", { p_payment_id: payment.id, p_status: "failed" });
    }
    // pending / unknown: leave it; InTouch calls again or the traveler checks again.
    return ack(req);
  } catch (err) {
    return serverError(req, "intouch-callback", err);
  }
});
