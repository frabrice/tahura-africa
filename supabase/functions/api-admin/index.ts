import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, clientIp, safeEqual, underLimit } from "../_shared/security.ts";
import { dispatchWebhooks, signPayload } from "../_shared/webhooks.ts";
import { settlementCsv, settlementStatement } from "../_shared/settlements.ts";

// ===========================================================================
// Partner API administration. Called only by Kivu Daily's server (its
// developer-portal edge function), never by a browser. Deploy --no-verify-jwt.
//   X-Admin-Secret: <TAHURA_API_ADMIN_SECRET>      (same value set in both projects)
//   X-Admin-Actor:  <who in Kivu Daily did it>     (kept on keys for the record)
// Body: { "action": "...", ...fields }
// ===========================================================================

const ADMIN_SECRET = Deno.env.get("TAHURA_API_ADMIN_SECRET") || "";
// The every-minute pg_cron job uses its own secret, which can only run "dispatch".
// That keeps the master secret (which can make live keys) out of the database.
const DISPATCH_SECRET = Deno.env.get("TAHURA_API_DISPATCH_SECRET") || "";
const EVENTS = ["booking.created", "booking.paid", "booking.updated", "booking.cancelled", "booking.expired"];

const out = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const bad = (message: string, status = 400) => out(status, { error: message });

function randomToken(n: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n * 2));
  let s = "";
  for (const b of bytes) {
    if (b < 248) s += alphabet[b % 62]; // no modulo bias
    if (s.length === n) break;
  }
  return s.length === n ? s : randomToken(n);
}
async function sha256Hex(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const isUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);
const isMode = (v: unknown): v is "test" | "live" => v === "test" || v === "live";

function safeWebhookUrl(raw: unknown): string | null {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== "https:" || u.username || u.password) return null;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^[\d.]+$/.test(h) || h.includes(":")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return bad("Method not allowed", 405);
  // X-Forwarded-For can be made up by the caller, so there is also one limit for everyone,
  // and both fail closed: this endpoint guards the master secret.
  if (!(await underLimit("api-admin:all", 300, 60, true))) return bad("Too many requests", 429);
  if (!(await underLimit(`api-admin:${clientIp(req)}`, 60, 60, true))) return bad("Too many requests", 429);
  const given = req.headers.get("X-Admin-Secret") || "";
  const isAdmin = !!ADMIN_SECRET && safeEqual(given, ADMIN_SECRET);
  const isDispatcher = !isAdmin && !!DISPATCH_SECRET && safeEqual(given, DISPATCH_SECRET);
  if (!isAdmin && !isDispatcher) return bad("Not allowed", 403);
  const actor = (req.headers.get("X-Admin-Actor") || "kivu-daily").slice(0, 120);

  // deno-lint-ignore no-explicit-any
  let b: any;
  try {
    b = await req.json();
  } catch {
    return bad("Body must be JSON");
  }
  if (isDispatcher && b?.action !== "dispatch") return bad("Not allowed", 403);

  try {
    switch (b.action) {
      case "overview": {
        const [partners, keys, hooks, deliveries, calls, policies] = await Promise.all([
          admin.from("api_partners").select("id, name, slug, contact_email, active, notify_traveler, created_at").order("created_at"),
          admin.from("api_keys").select("id, partner_id, mode, prefix, label, created_by, created_at, last_used_at, revoked_at").order("created_at", { ascending: false }),
          admin.from("api_webhooks").select("id, partner_id, mode, url, events, active, created_at").order("created_at"),
          admin.from("api_webhook_deliveries").select("id, webhook_id, event, status, attempts, last_status_code, last_error, created_at, delivered_at")
            .order("id", { ascending: false }).limit(50),
          admin.from("api_request_log").select("partner_id, mode, method, path, status, ms, error_code, created_at")
            .order("id", { ascending: false }).limit(100),
          admin.from("api_cancellation_policies").select("partner_id, min_hours_before, visit_refund_pct").order("min_hours_before", { ascending: false }),
        ]);
        return out(200, {
          partners: partners.data || [], keys: keys.data || [], webhooks: hooks.data || [],
          deliveries: deliveries.data || [], calls: calls.data || [], events: EVENTS,
          cancellation_policies: policies.data || [],
        });
      }

      case "create_partner": {
        const name = String(b.name || "").trim().slice(0, 80);
        const slug = String(b.slug || name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
        if (!name || slug.length < 2) return bad("A partner needs a name");
        const { data, error } = await admin.from("api_partners")
          .insert({ name, slug, contact_email: String(b.contact_email || "").slice(0, 200) || null }).select().single();
        if (error) return bad(error.code === "23505" ? "A partner with this name already exists" : "Could not create the partner");
        return out(200, { partner: data });
      }

      case "set_partner_active": {
        if (!isUuid(b.partner_id)) return bad("partner_id is required");
        await admin.from("api_partners").update({ active: !!b.active }).eq("id", b.partner_id);
        return out(200, { ok: true });
      }

      case "create_key": {
        if (!isUuid(b.partner_id) || !isMode(b.mode)) return bad("partner_id and mode (test or live) are required");
        const key = `tah_${b.mode}_${randomToken(32)}`;
        const { data, error } = await admin.from("api_keys").insert({
          partner_id: b.partner_id, mode: b.mode, prefix: key.slice(0, 13), key_hash: await sha256Hex(key),
          label: String(b.label || "").slice(0, 80), created_by: actor,
        }).select("id, partner_id, mode, prefix, label, created_by, created_at").single();
        if (error) return bad("Could not create the key");
        // The only time the full key is ever shown.
        return out(200, { key: data, secret: key });
      }

      case "revoke_key": {
        if (!isUuid(b.key_id)) return bad("key_id is required");
        await admin.from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("id", b.key_id).is("revoked_at", null);
        return out(200, { ok: true });
      }

      case "add_webhook": {
        const url = safeWebhookUrl(b.url);
        if (!isUuid(b.partner_id) || !isMode(b.mode) || !url) return bad("partner_id, mode and a public https url are required");
        const events = Array.isArray(b.events) && b.events.length ? b.events.filter((e: string) => EVENTS.includes(e)) : EVENTS;
        const secret = `whsec_${randomToken(40)}`;
        const { data, error } = await admin.from("api_webhooks")
          .insert({ partner_id: b.partner_id, mode: b.mode, url, secret, events }).select("id, partner_id, mode, url, events, active, created_at").single();
        if (error) return bad("Could not add the webhook");
        return out(200, { webhook: data, signing_secret: secret });
      }

      case "rotate_webhook_secret": {
        if (!isUuid(b.webhook_id)) return bad("webhook_id is required");
        const secret = `whsec_${randomToken(40)}`;
        await admin.from("api_webhooks").update({ secret }).eq("id", b.webhook_id);
        return out(200, { signing_secret: secret });
      }

      case "set_webhook_active": {
        if (!isUuid(b.webhook_id)) return bad("webhook_id is required");
        await admin.from("api_webhooks").update({ active: !!b.active }).eq("id", b.webhook_id);
        return out(200, { ok: true });
      }

      case "delete_webhook": {
        if (!isUuid(b.webhook_id)) return bad("webhook_id is required");
        await admin.from("api_webhooks").delete().eq("id", b.webhook_id);
        return out(200, { ok: true });
      }

      case "test_webhook": {
        if (!isUuid(b.webhook_id)) return bad("webhook_id is required");
        const { data: hook } = await admin.from("api_webhooks").select("id, url, secret").eq("id", b.webhook_id).maybeSingle();
        if (!hook) return bad("No such webhook", 404);
        const body = JSON.stringify({ id: crypto.randomUUID(), type: "ping", created_at: new Date().toISOString(), data: { message: "Hello from Tahura" } });
        try {
          const res = await fetch(hook.url, {
            method: "POST", redirect: "manual", signal: AbortSignal.timeout(8000),
            headers: { "Content-Type": "application/json", "Tahura-Event": "ping", "Tahura-Signature": await signPayload(hook.secret, body) },
            body,
          });
          await res.body?.cancel();
          return out(200, { delivered: res.ok, status_code: res.status });
        } catch (e) {
          return out(200, { delivered: false, error: e instanceof Error ? e.message.slice(0, 200) : "network error" });
        }
      }

      case "set_partner_options": {
        // notify_traveler: false (default) = the partner tells its travelers; Tahura emails only hosts.
        if (!isUuid(b.partner_id) || typeof b.notify_traveler !== "boolean") return bad("partner_id and notify_traveler (true or false) are required");
        await admin.from("api_partners").update({ notify_traveler: b.notify_traveler }).eq("id", b.partner_id);
        return out(200, { ok: true });
      }

      case "set_cancellation_policy": {
        // rows: [{ min_hours_before, visit_refund_pct }]; an empty list means 100 % back (the v1 behaviour).
        if (!isUuid(b.partner_id) || !Array.isArray(b.rows) || b.rows.length > 10) return bad("partner_id and rows (up to 10) are required");
        const rows = b.rows.map((r: { min_hours_before: unknown; visit_refund_pct: unknown }) => ({
          partner_id: b.partner_id, min_hours_before: Number(r.min_hours_before), visit_refund_pct: Number(r.visit_refund_pct),
        }));
        if (rows.some((r: { min_hours_before: number; visit_refund_pct: number }) =>
          !Number.isInteger(r.min_hours_before) || Math.abs(r.min_hours_before) > 24 * 365 ||
          !(r.visit_refund_pct >= 0 && r.visit_refund_pct <= 100))) {
          return bad("Each row needs min_hours_before (whole hours) and visit_refund_pct (0–100)");
        }
        if (new Set(rows.map((r: { min_hours_before: number }) => r.min_hours_before)).size !== rows.length) return bad("Each min_hours_before may appear once");
        await admin.from("api_cancellation_policies").delete().eq("partner_id", b.partner_id);
        if (rows.length) {
          const { error } = await admin.from("api_cancellation_policies").insert(rows);
          if (error) return bad("Could not save the policy");
        }
        return out(200, { ok: true });
      }

      case "settlements": {
        // The partner's settlement statement, as JSON and CSV, for the portal's export.
        const from = String(b.from || ""), to = String(b.to || "");
        const okDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d));
        if (!isUuid(b.partner_id) || !isMode(b.mode) || !okDate(from) || !okDate(to) || to < from) {
          return bad("partner_id, mode, from and to (YYYY-MM-DD) are required");
        }
        if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 92) return bad("Ask for at most 93 days at a time");
        const statement = await settlementStatement({ partnerId: b.partner_id, mode: b.mode, from, to });
        return out(200, { statement, csv: settlementCsv(statement) });
      }

      case "dispatch": {
        // Sends queued webhooks (bookings changed by Operations or payments outside the API).
        await admin.rpc("fn_api_expire_holds");
        const sent = await dispatchWebhooks(50);
        await admin.rpc("fn_api_housekeeping");
        return out(200, { sent });
      }

      default:
        return bad("Unknown action");
    }
  } catch (e) {
    console.error("api-admin", b?.action, e instanceof Error ? e.message : e);
    return bad("Server error", 500);
  }
});
