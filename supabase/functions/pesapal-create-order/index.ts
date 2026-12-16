import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  admin, clientIp, getCaller, json, loadPayableBooking, preflight, serverError, tooMany, underLimit,
} from "../_shared/security.ts";
import { PESAPAL_BASE, pesapalConfigured, pesapalIpnId, pesapalToken } from "../_shared/pesapal.ts";
import { originFromRequest } from "../_shared/origins.ts";

// Opens a Pesapal card checkout for a booking. The amount and currency are the
// booking's own (USD) on the server, never numbers from the browser.
const APP_URL = Deno.env.get("APP_URL") || "https://tahuraafrica.com";

Deno.serve(async (req: Request) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== "POST") return json(req, { error: "Use POST" }, 405);

  try {
    if (!(await underLimit(`pesapal-order:${clientIp(req)}`, 10, 60))) return tooMany(req);
    if (!pesapalConfigured()) return json(req, { error: "Card payments are not available right now.", code: "not_configured" }, 503);

    const { booking_id, traveler_phone, payment_method } = await req.json().catch(() => ({}));
    const caller = await getCaller(req);
    const { booking, error, status } = await loadPayableBooking(booking_id, caller);
    if (!booking) return json(req, { error, code: "booking_not_payable" }, status);

    const amount = Math.round(booking.total_amount * 100) / 100;
    const currency = "USD";

    // Reuse an open checkout for the same booking and amount.
    const { data: existing } = await admin.from("payments")
      .select("pesapal_order_tracking_id, pesapal_merchant_reference, checkout_url")
      .eq("booking_id", booking.id).eq("provider", "pesapal").eq("status", "pending")
      .eq("amount", amount).eq("currency", currency)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (existing?.pesapal_order_tracking_id && existing.checkout_url) {
      return json(req, {
        order_tracking_id: existing.pesapal_order_tracking_id,
        merchant_reference: existing.pesapal_merchant_reference,
        redirect_url: existing.checkout_url,
        cached: true,
      });
    }

    const token = await pesapalToken();
    const merchantRef = `${booking.booking_ref}-${crypto.randomUUID().slice(0, 8)}`;
    const name = (booking.traveler_name || "Guest").split(" ");

    const orderRes = await fetch(`${PESAPAL_BASE}/api/Transactions/SubmitOrderRequest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", "Authorization": `Bearer ${token}` },
      body: JSON.stringify({
        id: merchantRef,
        currency,
        amount,
        description: `Tahura Africa booking ${booking.booking_ref}`.slice(0, 100),
        callback_url: `${originFromRequest(req, APP_URL)}/payment/callback`,
        notification_id: await pesapalIpnId(),
        billing_address: {
          email_address: booking.traveler_email || "",
          phone_number: String(traveler_phone || "").slice(0, 20),
          first_name: name[0] || "Guest",
          last_name: name.slice(1).join(" ") || "Traveler",
        },
      }),
    });
    if (!orderRes.ok) {
      console.error("pesapal SubmitOrderRequest", orderRes.status, await orderRes.text());
      return json(req, { error: "Card payment could not be started. Please try again.", code: "provider_error" }, 502);
    }
    const { order_tracking_id, redirect_url } = await orderRes.json();
    if (!order_tracking_id) return json(req, { error: "Card payment could not be started.", code: "provider_error" }, 502);

    const { error: insErr } = await admin.from("payments").insert({
      booking_id: booking.id,
      booking_ref: booking.booking_ref,
      provider: "pesapal",
      pesapal_order_tracking_id: order_tracking_id,
      pesapal_merchant_reference: merchantRef,
      amount,
      currency,
      description: `Tahura Africa booking ${booking.booking_ref}`,
      checkout_url: redirect_url || null,
      status: "pending",
      requested_payment_method: payment_method || null,
    });
    if (insErr) return serverError(req, "pesapal-create-order insert", insErr);

    return json(req, { order_tracking_id, redirect_url, merchant_reference: merchantRef });
  } catch (err) {
    return serverError(req, "pesapal-create-order", err);
  }
});
