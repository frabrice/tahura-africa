import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  admin, clientIp, getCaller, json, loadPayableBooking, preflight, serverError, tooMany, underLimit, usdToRwf,
} from "../_shared/security.ts";
import { originFromRequest } from "../_shared/origins.ts";

// Opens a Flutterwave checkout (card or Rwanda mobile money) for a booking.
// The amount is the booking's own total on the server, charged in RWF.
const FLUTTERWAVE_SECRET_KEY = Deno.env.get("FLUTTERWAVE_SECRET_KEY") || "";
const FLUTTERWAVE_BASE_URL = "https://api.flutterwave.com/v3";
const APP_URL = Deno.env.get("APP_URL") || "https://tahuraafrica.com";

Deno.serve(async (req: Request) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== "POST") return json(req, { error: "Use POST" }, 405);

  try {
    if (!(await underLimit(`flutterwave-create:${clientIp(req)}`, 10, 60))) return tooMany(req);
    if (!FLUTTERWAVE_SECRET_KEY) return json(req, { error: "This payment method is not available right now.", code: "not_configured" }, 503);

    const { booking_id, traveler_phone, payment_option } = await req.json().catch(() => ({}));
    const paymentOptions = payment_option === "card" ? "card"
      : payment_option === "mobilemoneyrwanda" ? "mobilemoneyrwanda"
      : "card,mobilemoneyrwanda";

    const caller = await getCaller(req);
    const { booking, error, status } = await loadPayableBooking(booking_id, caller);
    if (!booking) return json(req, { error, code: "booking_not_payable" }, status);

    const amountRwf = Math.round(booking.total_amount * (await usdToRwf()));

    const { data: existing } = await admin.from("payments")
      .select("flutterwave_tx_ref, checkout_url")
      .eq("booking_id", booking.id).eq("provider", "flutterwave").eq("status", "pending")
      .eq("amount", amountRwf).eq("payment_method", paymentOptions)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (existing?.flutterwave_tx_ref && existing.checkout_url) {
      return json(req, { link: existing.checkout_url, tx_ref: existing.flutterwave_tx_ref, cached: true });
    }

    const txRef = `${booking.booking_ref}-${crypto.randomUUID().slice(0, 8)}`;
    const res = await fetch(`${FLUTTERWAVE_BASE_URL}/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${FLUTTERWAVE_SECRET_KEY}` },
      body: JSON.stringify({
        tx_ref: txRef,
        amount: amountRwf,
        currency: "RWF",
        redirect_url: `${originFromRequest(req, APP_URL)}/payment/callback`,
        payment_options: paymentOptions,
        customer: {
          email: booking.traveler_email || "",
          phonenumber: String(traveler_phone || "").slice(0, 20),
          name: booking.traveler_name || "Guest",
        },
        customizations: { title: "Tahura Africa", description: `Booking ${booking.booking_ref}` },
      }),
    });
    const data = await res.json().catch(() => ({}));
    const link = data?.data?.link;
    if (!res.ok || !link) {
      console.error("flutterwave /payments", res.status, data?.message);
      return json(req, { error: "Payment could not be started. Please try again.", code: "provider_error" }, 502);
    }

    const { error: insErr } = await admin.from("payments").insert({
      booking_id: booking.id,
      booking_ref: booking.booking_ref,
      provider: "flutterwave",
      flutterwave_tx_ref: txRef,
      amount: amountRwf,
      currency: "RWF",
      description: `Tahura Africa booking ${booking.booking_ref}`,
      checkout_url: link,
      status: "pending",
      payment_method: paymentOptions,
    });
    if (insErr) return serverError(req, "flutterwave-create insert", insErr);

    return json(req, { link, tx_ref: txRef });
  } catch (err) {
    return serverError(req, "flutterwave-create-payment", err);
  }
});
