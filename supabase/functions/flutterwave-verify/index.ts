import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, clientIp, json, preflight, safeEqual, serverError, tooMany, underLimit } from "../_shared/security.ts";

// Flutterwave webhook (with the verif-hash header) and the "check my payment"
// call from the payment page. Deploy with --no-verify-jwt. Either way the
// result is asked from Flutterwave itself and the amount must match. Safe to
// call many times.
const FLUTTERWAVE_SECRET_KEY = Deno.env.get("FLUTTERWAVE_SECRET_KEY") || "";
const FLUTTERWAVE_WEBHOOK_SECRET_HASH = Deno.env.get("FLUTTERWAVE_WEBHOOK_SECRET_HASH") || "";
const FLUTTERWAVE_BASE_URL = "https://api.flutterwave.com/v3";

async function verifyAndApply(txRef: string): Promise<string> {
  const { data: payment } = await admin.from("payments")
    .select("id, status").eq("flutterwave_tx_ref", txRef).maybeSingle();
  if (!payment) return "unknown";
  if (payment.status !== "pending") return payment.status;

  const res = await fetch(
    `${FLUTTERWAVE_BASE_URL}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`,
    { headers: { "Authorization": `Bearer ${FLUTTERWAVE_SECRET_KEY}` } },
  );
  if (!res.ok) throw new Error(`Flutterwave status check failed: ${res.status}`);
  const tx = (await res.json())?.data;

  if (tx?.status === "successful") {
    const { data } = await admin.rpc("fn_settle_payment", {
      p_payment_id: payment.id,
      p_provider_tx: tx.id ? String(tx.id) : null,
      p_paid_amount: Number(tx.amount),
      p_paid_currency: tx.currency,
    });
    return data || "completed";
  }
  if (tx?.status === "failed" || tx?.status === "cancelled") {
    const { data } = await admin.rpc("fn_fail_payment", { p_payment_id: payment.id, p_status: "failed" });
    return data || "failed";
  }
  return "pending";
}

Deno.serve(async (req: Request) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    if (!(await underLimit(`flutterwave-verify:${clientIp(req)}`, 60, 60))) return tooMany(req);
    if (!FLUTTERWAVE_SECRET_KEY) return json(req, { error: "Not configured", code: "not_configured" }, 503);

    const verifHash = req.headers.get("verif-hash");
    let txRef: string | null = null;

    if (req.method === "POST" && verifHash) {
      if (!FLUTTERWAVE_WEBHOOK_SECRET_HASH || !safeEqual(verifHash, FLUTTERWAVE_WEBHOOK_SECRET_HASH)) {
        return json(req, { error: "Invalid signature" }, 401);
      }
      const body = await req.json().catch(() => ({}));
      txRef = body?.data?.tx_ref || null;
    } else if (req.method === "GET") {
      txRef = new URL(req.url).searchParams.get("tx_ref");
    } else if (req.method === "POST") {
      txRef = (await req.json().catch(() => ({})))?.tx_ref || null;
    }
    if (!txRef || !/^[A-Za-z0-9-]{6,80}$/.test(txRef)) return json(req, { error: "Missing tx_ref" }, 400);

    return json(req, { status: await verifyAndApply(txRef) });
  } catch (err) {
    return serverError(req, "flutterwave-verify", err);
  }
});
