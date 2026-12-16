import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, clientIp, json, preflight, serverError, tooMany, underLimit } from "../_shared/security.ts";
import { pesapalStatus } from "../_shared/pesapal.ts";

// Pesapal's payment notice (IPN), and the "check my payment" call from the
// payment page. Deploy with --no-verify-jwt. Nothing in the request is trusted:
// the status, amount and currency are asked from Pesapal, and the amount must
// match the payment we recorded. Safe to call many times.

Deno.serve(async (req: Request) => {
  const pre = preflight(req);
  if (pre) return pre;

  try {
    if (!(await underLimit(`pesapal-ipn:${clientIp(req)}`, 120, 60))) return tooMany(req);

    let trackingId: string | null = null;
    let notificationType = "IPNCHANGE";
    if (req.method === "GET") {
      const u = new URL(req.url);
      trackingId = u.searchParams.get("OrderTrackingId");
      notificationType = u.searchParams.get("OrderNotificationType") || notificationType;
    } else if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      trackingId = body.OrderTrackingId || body.order_tracking_id || null;
      notificationType = body.OrderNotificationType || notificationType;
    }
    if (!trackingId || !/^[A-Za-z0-9-]{8,64}$/.test(trackingId)) {
      return json(req, { error: "Missing OrderTrackingId" }, 400);
    }

    const { data: payment } = await admin.from("payments")
      .select("id, amount, currency, status, pesapal_merchant_reference")
      .eq("pesapal_order_tracking_id", trackingId).maybeSingle();

    const reply = (status: number) => json(req, {
      orderNotificationType: notificationType,
      orderTrackingId: trackingId,
      orderMerchantReference: payment?.pesapal_merchant_reference || "",
      status,
    });
    if (!payment) return reply(500);
    if (payment.status !== "pending") return json(req, { ...(await reply(200).json()), payment_status: payment.status });

    const s = await pesapalStatus(trackingId);
    await admin.from("payments").update({ payment_method: s.method, payment_account: s.account }).eq("id", payment.id);

    let result: string = "pending";
    if (s.status === "completed") {
      const { data } = await admin.rpc("fn_settle_payment", {
        p_payment_id: payment.id, p_provider_tx: null, p_paid_amount: s.amount, p_paid_currency: s.currency,
      });
      result = data || "completed";
    } else if (s.status === "failed" || s.status === "invalid") {
      const { data } = await admin.rpc("fn_fail_payment", { p_payment_id: payment.id, p_status: s.status });
      result = data || s.status;
    }
    return json(req, { ...(await reply(200).json()), payment_status: result });
  } catch (err) {
    return serverError(req, "pesapal-ipn", err);
  }
});
