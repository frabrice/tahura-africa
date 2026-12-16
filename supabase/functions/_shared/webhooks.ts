// Sends pending partner webhooks. The database queues them (fn_api_booking_events);
// this posts them, signed, and retries with back-off.
//
// Signature header (like Stripe's):
//   Tahura-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the webhook secret>
// Partners should reject a signature older than 5 minutes.
import { admin } from "./security.ts";

const RETRY_MINUTES = [1, 5, 15, 60, 180, 720];  // then give up (7 attempts in about 16 hours)

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signPayload(secret: string, body: string, at = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${at},v1=${await hmacHex(secret, `${at}.${body}`)}`;
}

interface Delivery {
  id: number;
  event_id: string;
  event: string;
  payload: Record<string, unknown>;
  attempts: number;
  api_webhooks: { url: string; secret: string; active: boolean } | null;
}

/** Sends up to `limit` due deliveries (optionally only for one partner). Returns how many were tried. */
export async function dispatchWebhooks(limit = 20, partnerId?: string): Promise<number> {
  let q = admin.from("api_webhook_deliveries")
    .select("id, event_id, event, payload, attempts, api_webhooks!inner(url, secret, active, partner_id)")
    .eq("status", "pending").lte("next_attempt_at", new Date().toISOString())
    .order("id", { ascending: true }).limit(limit);
  if (partnerId) q = q.eq("api_webhooks.partner_id", partnerId);
  const { data, error } = await q;
  if (error) {
    console.error("dispatchWebhooks select", error.message);
    return 0;
  }
  const rows = (data || []) as unknown as Delivery[];
  await Promise.all(rows.map(async (d) => {
    const hook = d.api_webhooks;
    if (!hook || !hook.active) {
      await admin.from("api_webhook_deliveries").update({ status: "failed", last_error: "webhook switched off" }).eq("id", d.id);
      return;
    }
    const body = JSON.stringify({ id: d.event_id, ...d.payload });
    let code: number | null = null;
    let err: string | null = null;
    try {
      const res = await fetch(hook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "Tahura-Webhooks/1",
          "Tahura-Event": d.event,
          "Tahura-Event-Id": d.event_id,
          "Tahura-Signature": await signPayload(hook.secret, body),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
      code = res.status;
      await res.body?.cancel();
    } catch (e) {
      err = e instanceof Error ? e.message.slice(0, 200) : "network error";
    }
    const attempts = d.attempts + 1;
    if (code !== null && code >= 200 && code < 300) {
      await admin.from("api_webhook_deliveries").update({
        status: "delivered", attempts, last_status_code: code, last_error: null, delivered_at: new Date().toISOString(),
      }).eq("id", d.id);
    } else {
      const wait = RETRY_MINUTES[attempts - 1];
      await admin.from("api_webhook_deliveries").update({
        status: wait ? "pending" : "failed",
        attempts,
        last_status_code: code,
        last_error: err ?? `HTTP ${code}`,
        next_attempt_at: new Date(Date.now() + (wait ?? 0) * 60_000).toISOString(),
      }).eq("id", d.id);
    }
  }));
  return rows.length;
}
