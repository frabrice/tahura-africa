// Shared security helpers for every Tahura edge function.
// - CORS: only Tahura's own sites (plus EXTRA_ALLOWED_ORIGINS, comma-separated,
//   e.g. Kivu Explore's web address or http://localhost:5173 for development).
//   Server-to-server callers (InTouch, Pesapal, Flutterwave, Kivu Ride's servers)
//   send no Origin and are not affected by CORS.
// - Who is calling: the service role, a logged-in user, or nobody.
// - Request limits, backed by the fn_rate_hit database function.
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import { ALLOWED_ORIGINS } from "./origins.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

export const admin: SupabaseClient = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const EXTRA = (Deno.env.get("EXTRA_ALLOWED_ORIGINS") || "")
  .split(",").map((s) => s.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean);
const ORIGINS = new Set([...ALLOWED_ORIGINS, ...EXTRA]);

export function corsHeaders(req: Request): Record<string, string> {
  const origin = (req.headers.get("origin") || "").replace(/\/+$/, "").toLowerCase();
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, Idempotency-Key",
    "Vary": "Origin",
  };
  if (ORIGINS.has(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

export function preflight(req: Request): Response | null {
  return req.method === "OPTIONS" ? new Response(null, { status: 204, headers: corsHeaders(req) }) : null;
}

export function json(req: Request, body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json", ...extra },
  });
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

function bearer(req: Request): string {
  return (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
}

/** True only when the caller sent the service-role key (other functions, never a browser). */
export function isServiceRole(req: Request): boolean {
  const token = bearer(req);
  return !!SERVICE_KEY && !!token && safeEqual(token, SERVICE_KEY);
}

export interface Caller {
  userId: string | null;
  email: string | null;
  isOps: boolean;
  isService: boolean;
}

/** Works out who is calling. A missing or anon key gives userId null. */
export async function getCaller(req: Request): Promise<Caller> {
  if (isServiceRole(req)) return { userId: null, email: null, isOps: true, isService: true };
  const token = bearer(req);
  if (!token) return { userId: null, email: null, isOps: false, isService: false };
  const { data } = await admin.auth.getUser(token);
  const user = data?.user;
  if (!user) return { userId: null, email: null, isOps: false, isService: false };
  const { data: ops } = await admin.from("portal_users").select("id")
    .eq("auth_user_id", user.id).eq("portal_type", "operations").eq("is_active", true).maybeSingle();
  return { userId: user.id, email: user.email ?? null, isOps: !!ops, isService: false };
}

export function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}

/**
 * Counts a hit; false once the bucket is over `max` hits in `windowSeconds`.
 * Fails open if the database is down, unless `failClosed` (for endpoints that guard a secret).
 */
export async function underLimit(bucket: string, max: number, windowSeconds: number, failClosed = false): Promise<boolean> {
  const { data, error } = await admin.rpc("fn_rate_hit", { p_bucket: bucket, p_max: max, p_window_seconds: windowSeconds });
  if (error) {
    console.error("rate limit check failed", error.message);
    return !failClosed;
  }
  return data === true;
}

export function tooMany(req: Request): Response {
  return json(req, { error: "Too many requests. Please wait a minute and try again.", code: "rate_limited" }, 429, { "Retry-After": "60" });
}

/** Logs the detail on the server and gives the caller a plain message. */
export function serverError(req: Request, where: string, err: unknown, status = 500): Response {
  console.error(where, err instanceof Error ? err.message : err);
  return json(req, { error: "Something went wrong. Please try again.", code: "server_error" }, status);
}

/**
 * USD → RWF: the RWF row of exchange_rates (kept equal to the "USD to RWF rate" rule),
 * else that rule, else the INTOUCH_USD_TO_RWF secret, else 1300.
 */
export async function usdToRwf(): Promise<number> {
  const { data: row } = await admin.from("exchange_rates").select("per_usd").eq("currency", "RWF").maybeSingle();
  const fromTable = Number(row?.per_usd);
  if (fromTable > 0) return fromTable;
  const { data } = await admin.from("system_rules").select("value").eq("name", "USD to RWF rate").maybeSingle();
  const fromRule = Number(data?.value);
  if (fromRule > 0) return fromRule;
  const fromEnv = Number(Deno.env.get("INTOUCH_USD_TO_RWF") || "");
  return fromEnv > 0 ? fromEnv : 1300;
}

export interface ExchangeRate {
  currency: string;
  per_usd: number;      // units of this currency for 1 USD
  minor_units: number;  // RWF 0, USD 2
  active: boolean;
}

/** One currency's rate. RWF falls back to usdToRwf() and USD is always 1, so they work before the table exists. */
export async function exchangeRate(currency: string): Promise<ExchangeRate | null> {
  const code = currency.toUpperCase();
  const { data } = await admin.from("exchange_rates").select("currency, per_usd, minor_units, active").eq("currency", code).maybeSingle();
  if (data && Number(data.per_usd) > 0) {
    return { currency: data.currency, per_usd: Number(data.per_usd), minor_units: Number(data.minor_units), active: !!data.active };
  }
  if (code === "USD") return { currency: "USD", per_usd: 1, minor_units: 2, active: true };
  if (code === "RWF") return { currency: "RWF", per_usd: await usdToRwf(), minor_units: 0, active: true };
  return null;
}

/** USD → the currency's minor units (integer), rounded half up. */
export function toMinor(usd: number, rate: Pick<ExchangeRate, "per_usd" | "minor_units">): number {
  return Math.round(Number((usd * rate.per_usd * 10 ** rate.minor_units).toFixed(6)));
}

/** Minor units → major units (e.g. 1250 cents → 12.5). */
export function fromMinor(minor: number, minorUnits: number): number {
  return Number((minor / 10 ** minorUnits).toFixed(minorUnits));
}

export interface PayableBooking {
  id: string;
  booking_ref: string;
  total_amount: number;
  traveler_id: string | null;
  traveler_name: string | null;
  traveler_email: string | null;
  item_title: string | null;
}

/**
 * Loads a booking that can be paid now, and checks it belongs to the caller when
 * it has a traveler. The amount always comes from here, never from the browser.
 */
export async function loadPayableBooking(bookingId: unknown, caller: Caller):
  Promise<{ booking?: PayableBooking; error?: string; status?: number }> {
  if (typeof bookingId !== "string" || !/^[0-9a-f-]{36}$/i.test(bookingId)) {
    return { error: "booking_id is missing or not valid", status: 400 };
  }
  const { data: b } = await admin.from("bookings")
    .select("id, booking_ref, total_amount, traveler_id, traveler_name, traveler_email, item_title, status, payment_status, api_partner_id")
    .eq("id", bookingId).maybeSingle();
  if (!b) return { error: "Booking not found", status: 404 };
  // A partner (Kivu Ride) collects the money for its own bookings; the website must never charge for them too.
  if (b.api_partner_id) return { error: "This booking is paid through the partner that made it", status: 409 };
  if (b.traveler_id && !caller.isService && caller.userId !== b.traveler_id) {
    return { error: "This booking belongs to another account", status: 403 };
  }
  if (b.payment_status === "paid") return { error: "This booking is already paid", status: 409 };
  if (b.status !== "pending") return { error: `This booking is ${b.status} and cannot be paid`, status: 409 };
  if (!(Number(b.total_amount) > 0)) return { error: "This booking has nothing to pay", status: 409 };
  return { booking: { ...b, total_amount: Number(b.total_amount) } as PayableBooking };
}

/** Wraps a handler so every response carries the allow-listed CORS headers (replaces any "*"). */
export function withCors(handler: (req: Request) => Promise<Response> | Response) {
  return async (req: Request): Promise<Response> => {
    const res = await handler(req);
    const headers = new Headers(res.headers);
    headers.delete("Access-Control-Allow-Origin");
    for (const [k, v] of Object.entries(corsHeaders(req))) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}
