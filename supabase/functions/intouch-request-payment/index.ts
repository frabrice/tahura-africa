import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  admin, clientIp, getCaller, json, loadPayableBooking, preflight, serverError, tooMany, underLimit, usdToRwf,
} from "../_shared/security.ts";
import { INTOUCH, intouchConfigured, intouchPassword, intouchTimestamp } from "../_shared/intouch.ts";

// Starts a MoMo / Airtel payment for a booking. The amount is always the
// booking's own total on the server (in RWF), never a number from the browser.

function normalisePhone(raw: string): string {
  const p = (raw || "").replace(/\D/g, "");
  if (p.startsWith("250")) return p;
  if (p.startsWith("0")) return "250" + p.slice(1);
  if (p.length === 9) return "250" + p;
  return p;
}

Deno.serve(async (req: Request) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== "POST") return json(req, { error: "Use POST" }, 405);

  try {
    if (!(await underLimit(`intouch-request:${clientIp(req)}`, 10, 60))) return tooMany(req);

    const { booking_id, mobile_phone, network } = await req.json().catch(() => ({}));
    const phone = normalisePhone(String(mobile_phone || ""));
    if (!/^2507[2389]\d{7}$/.test(phone)) {
      return json(req, { error: "Enter a Rwandan MTN or Airtel number, e.g. 0788 123 456", code: "bad_phone" }, 400);
    }
    if (!intouchConfigured()) {
      return json(req, { error: "Mobile money is not available right now.", code: "not_configured" }, 503);
    }

    const caller = await getCaller(req);
    const { booking, error, status } = await loadPayableBooking(booking_id, caller);
    if (!booking) return json(req, { error, code: "booking_not_payable" }, status);

    const amountRwf = Math.round(booking.total_amount * (await usdToRwf()));
    const timestamp = intouchTimestamp();
    const requestTransactionId = `${booking.booking_ref}-${crypto.randomUUID().slice(0, 8)}`.replace(/[^A-Za-z0-9-]/g, "");

    // Record the payment first, so the callback always finds it.
    const { data: payment, error: insErr } = await admin.from("payments").insert({
      booking_id: booking.id,
      booking_ref: booking.booking_ref,
      provider: "intouch",
      intouch_request_id: requestTransactionId,
      amount: amountRwf,
      currency: "RWF",
      status: "pending",
      mobile_phone: phone,
      requested_payment_method: network || "mobile_money",
      description: `InTouch ${network || "mobile money"} for ${booking.booking_ref}`,
    }).select("id").single();
    if (insErr || !payment) return serverError(req, "intouch-request insert", insErr);

    const res = await fetch(`${INTOUCH.baseUrl}/requestpayment/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        username: INTOUCH.username,
        timestamp,
        amount: amountRwf,
        password: await intouchPassword(timestamp),
        mobilephone: phone,
        requesttransactionid: requestTransactionId,
        accountno: INTOUCH.accountNo,
        callbackurl: `${Deno.env.get("SUPABASE_URL")}/functions/v1/intouch-callback`,
      }),
    });
    const data = await res.json().catch(() => ({}));
    const pending = data?.success === true || String(data?.responsecode) === "1000";

    if (!res.ok || !pending) {
      console.error("intouch requestpayment declined", res.status, data?.responsecode, data?.message);
      await admin.rpc("fn_fail_payment", { p_payment_id: payment.id, p_status: "failed" });
      return json(req, {
        error: "Mobile money request was declined. Please check the number and try again.",
        code: "provider_declined",
      }, 502);
    }

    if (data?.transactionid) {
      await admin.from("payments").update({ intouch_transaction_id: String(data.transactionid) }).eq("id", payment.id);
    }
    await admin.from("bookings").update({ payment_status: "pending" }).eq("id", booking.id).eq("payment_status", "failed");

    return json(req, {
      success: true,
      request_transaction_id: requestTransactionId,
      amount_rwf: amountRwf,
      status: "pending",
    });
  } catch (err) {
    return serverError(req, "intouch-request-payment", err);
  }
});
