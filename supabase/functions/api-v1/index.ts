import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, clientIp, exchangeRate, type ExchangeRate, fromMinor, toMinor, underLimit, usdToRwf } from "../_shared/security.ts";
import { dispatchWebhooks } from "../_shared/webhooks.ts";
import { settlementStatement } from "../_shared/settlements.ts";

// ===========================================================================
// Tahura API v1 (v1.1 additions are all optional) — for partners (Kivu Ride first).
// Deploy with --no-verify-jwt: partners use their own API key, not a Supabase login.
//
//   Authorization: Bearer tah_live_…   (or tah_test_… for the sandbox)
//
// GET    /v1/ping
// GET    /v1/listings                    ?type=&q=&limit=&offset=
// GET    /v1/listings/{id}
// GET    /v1/listings/{id}/availability  ?from=YYYY-MM-DD&to=YYYY-MM-DD&guests=
// POST   /v1/quotes                      price only, nothing is held       (optional currency)
// POST   /v1/bookings                    holds the places for 10 minutes   (Idempotency-Key, optional currency)
// GET    /v1/bookings                    ?status=&limit=&offset=
// GET    /v1/bookings/{id}
// POST   /v1/bookings/{id}/mark-paid     Kivu Ride took the money            (Idempotency-Key)
// PATCH  /v1/bookings/{id}               move the date and/or change the number of guests
// POST   /v1/bookings/{id}/cancel        optional reason_code → refund split (Idempotency-Key)
// GET    /v1/settlements                 ?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Errors: { "error": { "code": "...", "message": "..." } } with an HTTP status.
// ===========================================================================

const HOLD_MINUTES = 10;
const START_HOUR_KIGALI = 8;   // a booking with no start_time: refunds count hours to 08:00 Kigali that day
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
// The website's session slots, and when each starts unless the listing sets session_times.
const SESSION_DEFAULTS: Record<string, string> = { morning: "08:00", midday: "12:00", evening: "16:00" };
const REASON_CODES = ["traveler", "host", "weather", "operations", "payment_failed"];
/** Reason codes that refund in full at the host's expense: on a PAID booking only Tahura Operations may use them, not the API. */
const OPS_ONLY_PAID_CODES = ["host", "weather", "operations", "payment_failed"];
/** Most unpaid live holds one partner may have open at once, so one key cannot block the calendar. */
const MAX_OPEN_LIVE_HOLDS = 25;
const E164 = /^\+[1-9]\d{7,14}$/;
const LISTING_TYPES = ["experience", "homestay", "itinerary"];
const ALL_TYPES = [...LISTING_TYPES, "attraction"];

type Mode = "test" | "live";
interface Ctx {
  req: Request;
  partnerId: string;
  partnerName: string;
  keyId: string;
  mode: Mode;
  started: number;
  errorCode?: string;
}

class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

const respond = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const isUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));
const today = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10); // Kigali (UTC+2)
const round2 = (n: number) => Math.round(n * 100) / 100;
const clip = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

// ---------------------------------------------------------------------------
// Money in the charge currency
// ---------------------------------------------------------------------------
interface ChargeLine { label: string; amount: number; amount_minor: number }
interface Charge { currency: string; rate: number; minor_units: number; total: number; total_minor: number; lines: ChargeLine[] }

/** The currency a partner wants to charge in: optional, default RWF, must be an active row of exchange_rates. */
async function readCurrency(v: unknown): Promise<ExchangeRate> {
  const code = v == null || v === "" ? "RWF" : String(v).trim().toUpperCase();
  const rate = /^[A-Z]{3}$/.test(code) ? await exchangeRate(code) : null;
  if (!rate || !rate.active) {
    const { data } = await admin.from("exchange_rates").select("currency").eq("active", true).order("currency");
    const codes = (data || []).map((r) => r.currency).join(", ") || "USD, RWF";
    throw new ApiError(400, "validation_error", "Some fields are missing or not valid", { currency: `one of: ${codes}` });
  }
  return rate;
}

/** USD lines → charge lines, each rounded in minor units; the total is the sum of the lines. */
function toCharge(lines: { label: string; amount: number }[], rate: Pick<ExchangeRate, "currency" | "per_usd" | "minor_units">): Charge {
  const out = lines.map((l) => {
    const m = toMinor(l.amount, rate);
    return { label: l.label, amount: fromMinor(m, rate.minor_units), amount_minor: m };
  });
  const totalMinor = out.reduce((s, l) => s + l.amount_minor, 0);
  return { currency: rate.currency, rate: rate.per_usd, minor_units: rate.minor_units, total: fromMinor(totalMinor, rate.minor_units), total_minor: totalMinor, lines: out };
}

/** The rate stored on a booking (fixed at hold time), with the currency's minor units. */
async function storedRate(b: { charge_currency?: string | null; charge_rate?: number | string | null }) {
  if (!b.charge_currency || !(Number(b.charge_rate) > 0)) return null;
  const row = await exchangeRate(b.charge_currency);
  return { currency: b.charge_currency, per_usd: Number(b.charge_rate), minor_units: row?.minor_units ?? 2 };
}

const minorOf = (amount: number, minorUnits: number) => Math.round(Number((amount * 10 ** minorUnits).toFixed(6)));
/** When the visit starts, Kigali time (UTC+2): the booking's start_time, else 08:00. */
const startOf = (date: string, time?: string | null) =>
  Date.parse(`${date}T${HHMM.test(time || "") ? time : `${String(START_HOUR_KIGALI).padStart(2, "0")}:00`}:00+02:00`);

// ---------------------------------------------------------------------------
// Authentication, limits, logging
// ---------------------------------------------------------------------------
async function authenticate(req: Request): Promise<Ctx> {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!/^tah_(live|test)_[A-Za-z0-9]{32}$/.test(token)) {
    throw new ApiError(401, "unauthorized", "Send your API key as: Authorization: Bearer tah_live_… (or tah_test_…)");
  }
  const { data: key } = await admin.from("api_keys")
    .select("id, mode, revoked_at, partner_id, api_partners!inner(name, active)")
    .eq("key_hash", await sha256Hex(token)).maybeSingle();
  // deno-lint-ignore no-explicit-any
  const partner = (key as any)?.api_partners;
  if (!key || key.revoked_at || !partner?.active) throw new ApiError(401, "unauthorized", "This API key is not valid or has been revoked");
  if (!token.startsWith(`tah_${key.mode}_`)) throw new ApiError(401, "unauthorized", "This API key is not valid or has been revoked");
  admin.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", key.id).then(() => {});
  return { req, partnerId: key.partner_id, partnerName: partner.name, keyId: key.id, mode: key.mode as Mode, started: Date.now() };
}

function logCall(ctx: Partial<Ctx> & { req: Request; started: number }, path: string, status: number) {
  admin.from("api_request_log").insert({
    partner_id: ctx.partnerId ?? null,
    key_id: ctx.keyId ?? null,
    mode: ctx.mode ?? null,
    method: ctx.req.method,
    path: path.slice(0, 200),
    status,
    ms: Date.now() - ctx.started,
    ip: clientIp(ctx.req),
    error_code: ctx.errorCode ?? null,
  }).then(() => {});
}

// ---------------------------------------------------------------------------
// Idempotency: the same key and body give back the first answer.
// ---------------------------------------------------------------------------
async function idempotent(ctx: Ctx, path: string, body: unknown, run: () => Promise<[number, unknown]>): Promise<Response> {
  const key = clip(ctx.req.headers.get("Idempotency-Key"), 100);
  if (!key || key.length < 8) {
    throw new ApiError(400, "idempotency_key_required", "Send an Idempotency-Key header (8–100 characters, e.g. a UUID) so a retry never does the work twice");
  }
  const hash = await sha256Hex(`${ctx.req.method} ${path} ${JSON.stringify(body)}`);
  const { data: inserted } = await admin.from("api_idempotency")
    .upsert({ partner_id: ctx.partnerId, mode: ctx.mode, idem_key: key, request_hash: hash },
      { onConflict: "partner_id,mode,idem_key", ignoreDuplicates: true })
    .select("idem_key");
  if (!inserted || inserted.length === 0) {
    const { data: prev } = await admin.from("api_idempotency").select("request_hash, response_status, response_body")
      .eq("partner_id", ctx.partnerId).eq("mode", ctx.mode).eq("idem_key", key).maybeSingle();
    if (prev && prev.request_hash !== hash) throw new ApiError(422, "idempotency_mismatch", "This Idempotency-Key was already used for a different request");
    if (prev?.response_status) return respond(prev.response_status, prev.response_body, { "Idempotent-Replay": "true" });
    throw new ApiError(409, "request_in_progress", "The first request with this Idempotency-Key is still running; retry in a few seconds");
  }
  try {
    const [status, out] = await run();
    await admin.from("api_idempotency").update({ response_status: status, response_body: out })
      .eq("partner_id", ctx.partnerId).eq("mode", ctx.mode).eq("idem_key", key);
    return respond(status, out);
  } catch (e) {
    // A failed attempt can be retried with the same key.
    if (e instanceof ApiError && e.status < 500) {
      const out = { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } };
      await admin.from("api_idempotency").update({ response_status: e.status, response_body: out })
        .eq("partner_id", ctx.partnerId).eq("mode", ctx.mode).eq("idem_key", key);
    } else {
      await admin.from("api_idempotency").delete().eq("partner_id", ctx.partnerId).eq("mode", ctx.mode).eq("idem_key", key);
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------
// deno-lint-ignore no-explicit-any
function listingOut(l: any) {
  return {
    id: l.id,
    object: "listing",
    type: l.listing_type,
    title: l.title,
    description: l.description,
    location: l.location ?? null,
    images: l.media ?? [],
    tags: l.tags ?? [],
    whats_included: l.whats_included ?? [],
    what_to_bring: l.what_to_bring ?? [],
    duration_days: l.duration_days ?? null,
    group_size: { min: l.group_size_min ?? 1, max: l.group_size_max ?? null },
    price: { currency: "USD", base_price: Number(l.pricing?.base_price || 0), per: "person" },
    host: l.partner_hosts ? { id: l.partner_hosts.id, name: l.partner_hosts.name, photo: l.partner_hosts.profile_picture || null } : null,
    image_credit: l.image_credit ?? null,
    // v1.2: where and when, for bundling a ride
    meeting_point: meetingPointOf(l),
    start_time: l.listing_type === "homestay" ? null : (startTimesOf(l)[0] ?? null),
    start_times: l.listing_type === "homestay" ? [] : startTimesOf(l),
    sessions: l.listing_type === "homestay" ? [] : sessionsOf(l),
    check_in_time: l.listing_type === "homestay" ? (l.check_in_time ?? null) : null,
    check_out_time: l.listing_type === "homestay" ? (l.check_out_time ?? null) : null,
    duration_hours: l.listing_type === "homestay" ? null : numOrNull(l.duration_hours),
    access: accessOut(l.access),
    return_same_place: l.return_same_place ?? true,
  };
}

// deno-lint-ignore no-explicit-any
const numOrNull = (v: any) => (v == null ? null : Number(v));
const hhmm = (v: unknown) => (typeof v === "string" && HHMM.test(v.slice(0, 5)) ? v.slice(0, 5) : null);

// deno-lint-ignore no-explicit-any
function accessOut(a: any) {
  if (!a || typeof a !== "object") return null;
  return { needs_4x4: typeof a.needs_4x4 === "boolean" ? a.needs_4x4 : null, vehicle_entry: a.vehicle_entry ?? null, notes: a.notes || null };
}

/** The set meeting point; else the listing's own pin, marked as such. */
// deno-lint-ignore no-explicit-any
function meetingPointOf(l: any) {
  const m = l.meeting_point;
  if (m && typeof m.lat === "number" && typeof m.lng === "number") {
    return { name: m.name || null, lat: m.lat, lng: m.lng, directions: m.directions || null, source: "meeting_point" };
  }
  const c = l.location?.coordinates;
  if (c && typeof c.lat === "number" && typeof c.lng === "number") {
    return { name: l.location?.name || null, lat: c.lat, lng: c.lng, directions: null, source: "listing_location" };
  }
  return null;
}

/** Experiences with several sessions a day (the website's morning / midday / evening). */
// deno-lint-ignore no-explicit-any
function sessionsOf(l: any): { session: string; start_time: string }[] {
  const f = l.details?.frequency_type;
  const slots = f === "three_daily" ? ["morning", "midday", "evening"] : f === "twice_daily" ? ["morning", "evening"] : [];
  return slots.map((s) => ({ session: s, start_time: hhmm(l.session_times?.[s]) ?? SESSION_DEFAULTS[s] }));
}

/** The start times a booking can pick, earliest first. Empty: the host has not set one. */
// deno-lint-ignore no-explicit-any
function startTimesOf(l: any): string[] {
  const sessions = sessionsOf(l);
  if (sessions.length) return [...new Set(sessions.map((s) => s.start_time))].sort();
  const t = hhmm(l.start_time);
  return t ? [t] : [];
}

// deno-lint-ignore no-explicit-any
function programOut(p: any) {
  return {
    id: p.id, title: p.title, description: p.description, duration_hours: p.duration_hours,
    max_participants: p.max_participants, price_per_person: Number(p.price_per_person || 0),
    start_time: hhmm(p.start_time),
    // null: the program meets at the attraction itself
    meeting_point: p.meeting_point && typeof p.meeting_point.lat === "number"
      ? { name: p.meeting_point.name || null, lat: p.meeting_point.lat, lng: p.meeting_point.lng, directions: p.meeting_point.directions || null, source: "meeting_point" }
      : null,
    access: accessOut(p.access),
    return_same_place: p.return_same_place ?? true,
  };
}

// deno-lint-ignore no-explicit-any
function attractionOut(a: any, programs: any[] = [], guides: any[] = []) {
  return {
    id: a.portal_user_id,
    object: "listing",
    type: "attraction",
    title: a.name,
    tagline: a.tagline,
    description: a.description,
    location: { name: a.location, lat: a.location_lat, lng: a.location_lng },
    images: [a.cover_image, ...(a.images || [])].filter(Boolean),
    opening: { opens: a.opening_time, closes: a.closing_time, closed_days: a.closed_days ?? [], visiting_hours: a.visiting_hours },
    price: { currency: "USD", entry_fee: a.entry_fee_is_free ? 0 : Number(a.entry_fee_amount || 0), per: "person" },
    daily_capacity: a.daily_capacity ?? null,
    programs: programs.map(programOut),
    guides: guides.map((g) => ({ id: g.id, name: g.name, photo: g.profile_picture || null, languages: g.languages ?? [] })),
    image_credit: a.image_credit ?? null,
    // v1.2: where and when, for bundling a ride
    meeting_point: a.location_lat != null && a.location_lng != null
      ? { name: a.location || null, lat: Number(a.location_lat), lng: Number(a.location_lng), directions: a.meeting_directions || null, source: "attraction" }
      : null,
    start_time: hhmm(a.opening_time),
    duration_hours: numOrNull(a.duration_hours),
    access: accessOut(a.access),
    return_same_place: a.return_same_place ?? true,
  };
}

const LISTING_COLS = "id, listing_type, title, description, location, media, tags, whats_included, what_to_bring, duration_days, group_size_min, group_size_max, pricing, image_credit, host_id, partner_id, status, is_flagged, details, meeting_point, start_time, session_times, check_in_time, check_out_time, duration_hours, access, return_same_place, partner_hosts!partner_listings_host_id_fkey(id, name, profile_picture)";
const ATTRACTION_COLS = "portal_user_id, name, tagline, description, location, location_lat, location_lng, cover_image, images, opening_time, closing_time, closed_days, visiting_hours, entry_fee_amount, entry_fee_is_free, daily_capacity, image_credit, published, is_flagged, meeting_directions, duration_hours, access, return_same_place";
const PROGRAM_COLS = "id, title, description, duration_hours, max_participants, price_per_person, start_time, meeting_point, access, return_same_place";

async function listListings(url: URL) {
  const type = url.searchParams.get("type") || "all";
  const q = clip(url.searchParams.get("q"), 80).replace(/[%,()]/g, " ");
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "20") || 20, 1), 100);
  const offset = Math.max(parseInt(url.searchParams.get("offset") || "0") || 0, 0);
  if (type !== "all" && !ALL_TYPES.includes(type)) throw new ApiError(400, "validation_error", `type must be one of: all, ${ALL_TYPES.join(", ")}`);

  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  let total = 0;
  if (type !== "attraction") {
    let lq = admin.from("partner_listings").select(LISTING_COLS, { count: "exact" })
      .eq("status", "active").eq("is_flagged", false)
      .in("listing_type", type === "all" ? LISTING_TYPES : [type]).order("created_at", { ascending: false });
    if (q) lq = lq.or(`title.ilike.%${q}%,description.ilike.%${q}%`);
    const { data, count, error } = await lq.range(offset, offset + limit - 1);
    if (error) throw error;
    out.push(...(data || []).map(listingOut));
    total += count || 0;
  }
  if (type === "attraction" || (type === "all" && out.length < limit)) {
    const aOffset = type === "attraction" ? offset : Math.max(0, offset - total);
    let aq = admin.from("institution_profiles").select(ATTRACTION_COLS, { count: "exact" })
      .eq("published", true).eq("is_flagged", false).order("name");
    if (q) aq = aq.or(`name.ilike.%${q}%,description.ilike.%${q}%`);
    const { data, count, error } = await aq.range(aOffset, aOffset + (limit - out.length) - 1);
    if (error) throw error;
    out.push(...(data || []).map((a) => attractionOut(a)));
    total += count || 0;
  }
  return { object: "list", data: out, total, limit, offset, has_more: offset + out.length < total };
}

async function loadListing(id: string) {
  if (!isUuid(id)) throw new ApiError(404, "not_found", "No listing with this id");
  const { data: l } = await admin.from("partner_listings").select(LISTING_COLS).eq("id", id).maybeSingle();
  if (l && l.status === "active" && !l.is_flagged) return { kind: "listing" as const, row: l, out: listingOut(l) };
  const { data: a } = await admin.from("institution_profiles").select(ATTRACTION_COLS).eq("portal_user_id", id).maybeSingle();
  if (a && a.published && !a.is_flagged) {
    const [{ data: programs }, { data: guides }] = await Promise.all([
      admin.from("programs").select(PROGRAM_COLS).eq("portal_user_id", id).eq("active", true),
      admin.from("guides").select("id, name, profile_picture, languages").eq("portal_user_id", id),
    ]);
    return { kind: "attraction" as const, row: a, out: attractionOut(a, programs || [], guides || []) };
  }
  throw new ApiError(404, "not_found", "No listing with this id");
}

// ---------------------------------------------------------------------------
// Prices and availability (same rules as the Tahura website)
// ---------------------------------------------------------------------------
interface QuoteInput {
  listing_id: string;
  date: string;
  guests: number;
  duration_days?: number | null;
  program_ids?: string[];
  guide_id?: string | null;
  /** v1.2: "HH:MM", Kigali time. Optional: the listing's first start time when left out. */
  start_time?: string | null;
}

function readQuoteInput(b: Record<string, unknown>): QuoteInput {
  const errors: Record<string, string> = {};
  if (!isUuid(b.listing_id)) errors.listing_id = "required, a listing id";
  if (!isDate(b.date)) errors.date = "required, YYYY-MM-DD";
  else if (String(b.date) < today()) errors.date = "must be today or later";
  if (!Number.isInteger(b.guests) || (b.guests as number) < 1 || (b.guests as number) > 50) errors.guests = "required, a whole number from 1 to 50";
  if (b.duration_days != null && (!Number.isInteger(b.duration_days) || (b.duration_days as number) < 1 || (b.duration_days as number) > 60)) errors.duration_days = "a whole number from 1 to 60";
  if (b.program_ids != null && (!Array.isArray(b.program_ids) || b.program_ids.length > 10 || !b.program_ids.every(isUuid))) errors.program_ids = "a list of up to 10 program ids";
  if (b.guide_id != null && !isUuid(b.guide_id)) errors.guide_id = "a guide id";
  if (b.start_time != null && (typeof b.start_time !== "string" || !HHMM.test(b.start_time))) errors.start_time = "HH:MM, 24-hour Kigali time, e.g. 09:00";
  if (Object.keys(errors).length) throw new ApiError(400, "validation_error", "Some fields are missing or not valid", errors);
  return {
    listing_id: b.listing_id as string, date: b.date as string, guests: b.guests as number,
    duration_days: (b.duration_days as number) ?? null, program_ids: (b.program_ids as string[]) ?? [], guide_id: (b.guide_id as string) ?? null,
    start_time: (b.start_time as string) ?? null,
  };
}

async function commissionRate(): Promise<number> {
  const { data } = await admin.from("system_rules").select("value").eq("category", "financial").eq("name", "Commission Rate").maybeSingle();
  return (Number(data?.value) || 0) / 100;
}

interface PriceOptions {
  /** Convert the lines to this currency (amount_charge). Default: RWF at today's rate. */
  rate?: Pick<ExchangeRate, "currency" | "per_usd" | "minor_units">;
  /** Guest change on an existing booking: check capacity for these extra guests only. */
  extraGuests?: number;
  /** Keep input.start_time as it is (an existing booking), without checking it against today's listing. */
  keepStartTime?: boolean;
}

async function price(input: QuoteInput, opts: PriceOptions = {}) {
  const listing = await loadListing(input.listing_id);
  const rate = await commissionRate();
  const lines: { label: string; amount: number }[] = [];
  // deno-lint-ignore no-explicit-any
  const draft: any = {
    booking_type: listing.kind === "attraction" ? "attraction" : listing.row.listing_type,
    item_id: input.listing_id,
    item_title: listing.out.title,
    booking_date: input.date,
    duration_days: input.duration_days,
    guests: input.guests,
    host_id: null, guide_id: null, institution_id: null, partner_id: null,
    program_rows: [] as { program_id: string; program_title: string; price_snapshot: number; is_free: boolean }[],
    package_name: null, guide_name: null, entry_fee_amount: 0, tip_amount: 0,
  };
  let subtotal = 0;
  let serviceFee = 0;

  if (listing.kind === "listing") {
    const l = listing.row;
    if (l.group_size_max && input.guests > l.group_size_max) throw new ApiError(422, "not_available", `This listing takes at most ${l.group_size_max} guests`);
    const base = Number(l.pricing?.base_price || 0);
    if (!(base > 0)) throw new ApiError(422, "not_available", "This listing has no price yet");
    subtotal = base * input.guests;
    lines.push({ label: `${l.title} × ${input.guests}`, amount: round2(subtotal) });
    serviceFee = round2(subtotal * rate);   // cents, the same rule for every listing type
    draft.host_id = l.host_id;
    draft.partner_id = l.partner_id;
    if (l.host_id) {
      const { data: h } = await admin.from("partner_hosts").select("partner_id").eq("id", l.host_id).maybeSingle();
      draft.partner_id = h?.partner_id ?? l.partner_id;
    }
  } else {
    const a = listing.row;
    draft.institution_id = a.portal_user_id;
    draft.entry_fee_amount = a.entry_fee_is_free ? 0 : Number(a.entry_fee_amount || 0);
    if (draft.entry_fee_amount) lines.push({ label: "Entry fee", amount: draft.entry_fee_amount });
    if (input.program_ids!.length) {
      const { data: programs } = await admin.from("programs").select("id, title, price_per_person")
        .in("id", input.program_ids!).eq("portal_user_id", a.portal_user_id).eq("active", true);
      if (!programs || programs.length !== new Set(input.program_ids).size) throw new ApiError(400, "validation_error", "One or more programs are not offered by this attraction");
      draft.program_rows = programs.map((p) => ({ program_id: p.id, program_title: p.title, price_snapshot: Number(p.price_per_person), is_free: Number(p.price_per_person) === 0 }));
      draft.package_name = programs.map((p) => p.title).join(", ");
      for (const p of draft.program_rows) lines.push({ label: `${p.program_title} × ${input.guests}`, amount: round2(p.price_snapshot * input.guests) });
    }
    if (input.guide_id) {
      const { data: g } = await admin.from("guides").select("id, name, tip, portal_user_id").eq("id", input.guide_id).maybeSingle();
      if (!g || g.portal_user_id !== a.portal_user_id) throw new ApiError(400, "validation_error", "This guide does not work at this attraction");
      draft.guide_id = g.id;
      draft.guide_name = g.name;
      draft.tip_amount = Number(g.tip || 0);
      if (draft.tip_amount) lines.push({ label: `Guide ${g.name}`, amount: draft.tip_amount });
    }
    // deno-lint-ignore no-explicit-any
    subtotal = draft.entry_fee_amount + draft.program_rows.reduce((s: number, p: any) => s + p.price_snapshot * input.guests, 0) + draft.tip_amount;
    serviceFee = round2(subtotal * rate);
  }
  if (serviceFee) lines.push({ label: "Service fee", amount: serviceFee });
  const startTime = opts.keepStartTime ? (input.start_time ?? null) : await resolveStartTime(listing, input, draft.program_rows);
  draft.start_time = startTime;
  draft.session = listing.kind === "listing" ? (sessionsOf(listing.row).find((s) => s.start_time === startTime)?.session ?? null) : null;
  const total = round2(subtotal + serviceFee);
  const rwfRate = await usdToRwf();
  const charge = toCharge(lines, opts.rate ?? { currency: "RWF", per_usd: rwfRate, minor_units: 0 });
  let availability: { available: boolean; reason?: string } = { available: true };
  if (opts.extraGuests == null) {
    availability = await checkAvailability(listing, input.date, input.guests, draft.guide_id);
  } else if (opts.extraGuests > 0 && listing.kind === "attraction") {
    // The booking already holds its own places: only the extra guests need room.
    availability = await checkAvailability(listing, input.date, opts.extraGuests, null);
  }
  return {
    charge,
    listing,
    draft: { ...draft, subtotal: round2(subtotal), service_fee: serviceFee, total_amount: total },
    quote: {
      object: "quote",
      listing_id: input.listing_id,
      type: draft.booking_type,
      date: input.date,
      start_time: startTime,
      guests: input.guests,
      duration_days: input.duration_days,
      available: availability.available,
      ...(availability.reason ? { unavailable_reason: availability.reason } : {}),
      amount: { currency: "USD", subtotal: round2(subtotal), service_fee: serviceFee, total, lines },
      amount_rwf: { currency: "RWF", rate: rwfRate, total: Math.round(total * rwfRate) },
      amount_charge: charge,
      ride: null, // rides are Kivu Ride bookings, priced by Kivu Ride
    },
  };
}

/**
 * The time the booking is for. Experiences: one of the listing's start times (the first by default; any
 * time if the host has set none). Homestays: the arrival time, check-in by default. Attractions: one of the
 * chosen programs' start times, or a time within opening hours (opening time by default).
 */
// deno-lint-ignore no-explicit-any
async function resolveStartTime(listing: { kind: "listing" | "attraction"; row: any }, input: QuoteInput, programRows: { program_id: string }[]) {
  const asked = input.start_time ?? null;
  const bad = (msg: string) => new ApiError(400, "validation_error", "Some fields are missing or not valid", { start_time: msg });
  if (listing.kind === "listing") {
    const l = listing.row;
    if (l.listing_type === "homestay") return asked ?? hhmm(l.check_in_time);
    const choices = startTimesOf(l);
    if (asked && choices.length && !choices.includes(asked)) throw bad(`one of: ${choices.join(", ")}`);
    return asked ?? choices[0] ?? null;
  }
  const a = listing.row;
  if (programRows.length) {
    const { data } = await admin.from("programs").select("start_time").in("id", programRows.map((p) => p.program_id));
    const choices = [...new Set((data || []).map((p) => hhmm(p.start_time)).filter((t): t is string => !!t))].sort();
    if (choices.length) {
      if (asked && !choices.includes(asked)) throw bad(`one of the programs' start times: ${choices.join(", ")}`);
      return asked ?? choices[0];
    }
  }
  const opens = hhmm(a.opening_time), closes = hhmm(a.closing_time);
  if (asked && opens && closes && (asked < opens || asked >= closes)) throw bad(`within opening hours, ${opens} to ${closes}`);
  return asked ?? opens;
}

// deno-lint-ignore no-explicit-any
async function checkAvailability(listing: { kind: "listing" | "attraction"; row: any }, date: string, guests: number, guideId?: string | null):
  Promise<{ available: boolean; reason?: string }> {
  const weekday = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
  if (listing.kind === "listing") {
    const hostId = listing.row.host_id;
    if (!hostId) return { available: true };
    const [{ data: blocked }, { data: sched }, { data: host }] = await Promise.all([
      admin.from("host_availability_overrides").select("id").eq("host_id", hostId).eq("override_date", date).eq("is_blocked", true).limit(1),
      admin.from("host_schedules").select("day_of_week, is_working").eq("host_id", hostId),
      admin.from("partner_hosts").select("bookings_per_day, status").eq("id", hostId).maybeSingle(),
    ]);
    if (host?.status !== "active") return { available: false, reason: "host_unavailable" };
    if (blocked?.length) return { available: false, reason: "host_day_off" };
    if (sched?.length) {
      const day = sched.find((s) => String(s.day_of_week).toLowerCase() === weekday);
      if (!day || !day.is_working) return { available: false, reason: "host_not_working_that_day" };
    }
    const { data: taken } = await admin.rpc("fn_api_places_taken", { p_kind: "host", p_id: hostId, p_date: date });
    if (Number(taken) >= Number(host?.bookings_per_day || 1)) return { available: false, reason: "fully_booked" };
    return { available: true };
  }
  const a = listing.row;
  if ((a.closed_days || []).map((d: string) => String(d).toLowerCase()).includes(weekday)) return { available: false, reason: "closed_that_day" };
  const { data: over } = await admin.from("schedule_overrides").select("is_available")
    .eq("entity_id", a.portal_user_id).eq("override_date", date).limit(1);
  if (over?.length && over[0].is_available === false) return { available: false, reason: "closed_that_day" };
  if (a.daily_capacity) {
    const { data: taken } = await admin.rpc("fn_api_places_taken", { p_kind: "institution", p_id: a.portal_user_id, p_date: date });
    if (Number(taken) + guests > Number(a.daily_capacity)) return { available: false, reason: "fully_booked" };
  }
  if (guideId) {
    const { data: g } = await admin.from("guide_schedules").select("day_of_week, is_working").eq("guide_id", guideId);
    if (g?.length) {
      const day = g.find((s) => String(s.day_of_week).toLowerCase() === weekday);
      if (!day || !day.is_working) return { available: false, reason: "guide_not_working_that_day" };
    }
  }
  return { available: true };
}

async function availabilityRange(id: string, url: URL) {
  const listing = await loadListing(id);
  const from = url.searchParams.get("from") || today();
  const guests = parseInt(url.searchParams.get("guests") || "1") || 1;
  const to = url.searchParams.get("to") || new Date(Date.parse(from) + 30 * 86400_000).toISOString().slice(0, 10);
  if (!isDate(from) || !isDate(to) || to < from) throw new ApiError(400, "validation_error", "from and to must be dates (YYYY-MM-DD), to after from");
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400_000) + 1;
  if (days > 62) throw new ApiError(400, "validation_error", "Ask for at most 62 days at a time");
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(Date.parse(from) + i * 86400_000).toISOString().slice(0, 10);
    if (date < today()) { out.push({ date, available: false, reason: "in_the_past" }); continue; }
    out.push({ date, ...(await checkAvailability(listing, date, guests)) });
  }
  return { object: "availability", listing_id: id, guests, dates: out };
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------
const table = (ctx: Ctx) => ctx.mode === "test" ? "api_sandbox_bookings" : "bookings";
const BOOKING_COLS = "id, booking_ref, external_reference, booking_type, item_id, item_title, booking_date, start_time, duration_days, guests, status, payment_status, hold_expires_at, subtotal, service_fee, total_amount, cancellation_reason, cancelled_at, created_at, updated_at, api_partner_id, guide_id, charge_currency, charge_rate, charge_total, charge_lines, refund_percent, refund_reason_code, refund_amount_usd, refund_amount_charge, refund_host_keeps_usd, host_id, institution_id, partner_id";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// deno-lint-ignore no-explicit-any
type Row = any;

/** The charge fixed when the booking was held (null for bookings made before v1.1). */
function chargeOut(b: Row) {
  if (!b.charge_currency) return null;
  const lines: ChargeLine[] = Array.isArray(b.charge_lines) ? b.charge_lines : [];
  return {
    currency: b.charge_currency,
    rate: Number(b.charge_rate),
    total: Number(b.charge_total),
    ...(lines.length ? { total_minor: lines.reduce((s, l) => s + Number(l.amount_minor || 0), 0) } : {}),
    lines,
  };
}

/** The refund split of a paid booking that was cancelled. Same shape as the webhook's data.refund. */
function refundOut(b: Row) {
  if (b.status !== "cancelled" || b.payment_status !== "paid") return null;
  return {
    percent: Number(b.refund_percent ?? 100),
    reason_code: b.refund_reason_code ?? "operations",
    amount_usd: Number(b.refund_amount_usd ?? b.total_amount),
    amount_charge: b.charge_currency ? { currency: b.charge_currency, total: Number(b.refund_amount_charge ?? b.charge_total) } : null,
    host_keeps_usd: Number(b.refund_host_keeps_usd ?? 0),
  };
}
const refundDue = (b: Row) => b.payment_status === "paid" && b.status === "cancelled" && Number(b.refund_percent ?? 100) > 0;

/**
 * v1.2: who the driver calls, {name, phone (E.164)}. Only on a confirmed or paid booking that is not
 * cancelled, else null. Never on listings. Kivu Ride shows it only to the assigned driver, during the trip.
 */
async function hostContact(b: Row): Promise<{ name: string | null; phone: string } | null> {
  const { data, error } = await admin.rpc("fn_api_host_contact", { p_row: b });
  if (error) { console.error("host_contact", error.message); return null; }
  return data ?? null;
}
async function bookingWithContact(b: Row, ctx: Ctx) {
  return { ...bookingOut(b, ctx), host_contact: await hostContact(b) };
}

function bookingOut(b: Row, ctx: Ctx) {
  return {
    id: b.id,
    object: "booking",
    mode: ctx.mode,
    reference: b.booking_ref,
    external_reference: b.external_reference ?? null,
    type: b.booking_type,
    listing_id: b.item_id,
    title: b.item_title,
    date: b.booking_date,
    start_time: b.start_time ?? null,
    duration_days: b.duration_days ?? null,
    guests: b.guests,
    status: b.status,
    payment_status: b.payment_status,
    hold_expires_at: b.payment_status === "paid" ? null : (b.hold_expires_at ?? null),
    amount: { currency: "USD", subtotal: Number(b.subtotal), service_fee: Number(b.service_fee), total: Number(b.total_amount) },
    amount_charge: chargeOut(b),
    refund: refundOut(b),
    cancellation_reason: b.cancellation_reason ?? null,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}

async function loadBooking(ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new ApiError(404, "not_found", "No booking with this id");
  const { data } = await admin.from(table(ctx)).select(BOOKING_COLS).eq("id", id).eq("api_partner_id", ctx.partnerId).maybeSingle();
  if (!data) throw new ApiError(404, "not_found", "No booking with this id");
  return data as Row;
}

async function createBooking(ctx: Ctx, b: Record<string, unknown>): Promise<[number, unknown]> {
  const input = readQuoteInput(b);
  const t = (b.traveler || {}) as Record<string, unknown>;
  const name = clip(t.name, 120);
  const email = clip(t.email, 200);
  const rawPhone = clip(t.phone, 30);
  const phone = rawPhone.replace(/[\s().-]/g, "").replace(/^00/, "+");
  const errors: Record<string, string> = {};
  if (!name) errors["traveler.name"] = "required";
  if (email && !EMAIL.test(email)) errors["traveler.email"] = "a valid email";
  if (!email && !rawPhone) errors["traveler"] = "an email or a phone is required";
  else if (!email && !E164.test(phone)) errors["traveler.phone"] = "an international number (E.164), e.g. +250788000000";
  if (b.external_reference != null && !/^[A-Za-z0-9._:-]{1,80}$/.test(String(b.external_reference))) errors.external_reference = "letters, numbers and . _ : - only, up to 80";
  if (Object.keys(errors).length) throw new ApiError(400, "validation_error", "Some fields are missing or not valid", errors);
  const rate = await readCurrency(b.currency);

  const { draft, quote, charge } = await price(input, { rate });
  if (!quote.available) throw new ApiError(409, "not_available", "This date is not available", { reason: quote.unavailable_reason });
  if (!(draft.total_amount > 0)) throw new ApiError(422, "not_available", "This listing cannot be booked through the API (no price)");

  if (ctx.mode === "live") {
    const { count } = await admin.from("bookings").select("id", { count: "exact", head: true })
      .eq("api_partner_id", ctx.partnerId).eq("status", "pending").eq("payment_status", "pending")
      .gt("hold_expires_at", new Date().toISOString());
    if ((count ?? 0) >= MAX_OPEN_LIVE_HOLDS) {
      throw new ApiError(429, "too_many_holds", `You have ${count} unpaid holds open; pay or cancel some before holding more`);
    }
  }

  const holdUntil = new Date(Date.now() + HOLD_MINUTES * 60_000).toISOString();
  const row = {
    api_partner_id: ctx.partnerId,
    external_reference: b.external_reference ?? null,
    booking_type: draft.booking_type,
    item_id: draft.item_id,
    item_title: draft.item_title,
    host_id: draft.host_id,
    guide_id: draft.guide_id,
    institution_id: draft.institution_id,
    partner_id: draft.partner_id,
    booking_date: draft.booking_date,
    start_time: draft.start_time,
    duration_days: draft.duration_days,
    guests: draft.guests,
    traveler_name: name,
    traveler_email: email,   // '' when the traveler has only a phone; never a made-up address
    traveler_phone: E164.test(phone) ? phone : (rawPhone || null),
    special_requests: clip(b.special_requests, 2000),
    subtotal: draft.subtotal,
    service_fee: draft.service_fee,
    total_amount: draft.total_amount,
    // The price in the charge currency is fixed now, for the life of the booking.
    charge_currency: charge.currency,
    charge_rate: charge.rate,
    charge_total: charge.total,
    charge_lines: charge.lines,
    status: "pending",
    payment_status: "pending",
    hold_expires_at: holdUntil,
  };
  let inserted: Row;
  if (ctx.mode === "test") {
    const { data, error } = await admin.from("api_sandbox_bookings")
      .insert({ ...row, program_ids: draft.program_rows.map((p: { program_id: string }) => p.program_id) }).select(BOOKING_COLS).single();
    if (error) throw conflictOr(error);
    inserted = data;
  } else {
    const { data, error } = await admin.from("bookings").insert({
      ...row,
      program_id: draft.program_rows[0]?.program_id ?? null,
      package_name: draft.package_name,
      guide_name: draft.guide_name,
      entry_fee_amount: draft.entry_fee_amount,
      tip_amount: draft.tip_amount,
      session: draft.session,
      traveler_profile_picture: "",
    }).select(BOOKING_COLS).single();
    if (error) throw conflictOr(error);
    inserted = data;
    if (draft.program_rows.length) {
      await admin.from("booking_programs").insert(draft.program_rows.map((p: Record<string, unknown>) => ({ booking_id: inserted.id, ...p })));
    }
  }
  return [201, bookingOut(inserted, ctx)];
}

function conflictOr(error: Row): Error {
  if (error?.code === "23505") return new ApiError(409, "duplicate_external_reference", "A booking with this external_reference already exists");
  return error;
}

// ---------------------------------------------------------------------------
// Payment
// ---------------------------------------------------------------------------
/** What must be paid in `currency`: USD, or the currency the booking was held in (at the stored rate). */
async function expectedAmount(b: Row, currency: string, usd: number, chargeAmount: number | null): Promise<{ expected: number; tolerance: number }> {
  if (currency === "USD") return { expected: usd, tolerance: 0.01 };
  if (b.charge_currency) {
    if (currency !== b.charge_currency) {
      throw new ApiError(400, "validation_error", "Some fields are missing or not valid", { currency: `USD or ${b.charge_currency}, the currency this booking was held in` });
    }
    const r = await storedRate(b);
    return { expected: Number(chargeAmount), tolerance: 1 / 10 ** (r?.minor_units ?? 0) };
  }
  // Bookings held before v1.1 have no stored rate: RWF at today's rate, as in v1.
  if (currency !== "RWF") throw new ApiError(400, "validation_error", "Some fields are missing or not valid", { currency: "USD or RWF" });
  return { expected: Math.round(usd * (await usdToRwf())), tolerance: 1 };
}

/** Live: one payments row per payment_reference, settled in one locked step. */
async function settleLivePayment(ctx: Ctx, b: Row, ref: string, expected: number, currency: string, amount: number, what: string): Promise<string> {
  const { data: existing } = await admin.from("payments").select("id, booking_id")
    .eq("provider", "kivuride").eq("external_reference", ref).maybeSingle();
  if (existing && existing.booking_id !== b.id) {
    throw new ApiError(409, "payment_reference_used", "This payment_reference was already used for another booking");
  }
  let paymentId = existing?.id;
  if (!paymentId) {
    const { data: pay, error } = await admin.from("payments").insert({
      booking_id: b.id,
      booking_ref: b.booking_ref,
      provider: "kivuride",
      external_reference: ref,
      amount: expected,
      currency,
      status: "pending",
      description: `${what} paid to ${ctx.partnerName}, ref ${ref}`,
    }).select("id").single();
    if (error) {
      if (error.code === "23505") throw new ApiError(409, "payment_reference_used", "This payment_reference was already used");
      throw error;
    }
    paymentId = pay.id;
  }
  const { data: result, error: settleErr } = await admin.rpc("fn_settle_payment", {
    p_payment_id: paymentId, p_provider_tx: ref, p_paid_amount: amount, p_paid_currency: currency,
  });
  if (settleErr) throw settleErr;
  if (result === "needs_refund") throw new ApiError(409, "booking_cancelled", "This booking was cancelled; refund the traveler");
  if (result === "invalid") throw new ApiError(422, "amount_mismatch", "The amount does not match");
  return String(result);
}

/** True when this payment_reference already paid this booking or one of its changes (a retry). */
async function alreadyUsedHere(ctx: Ctx, bookingId: string, ref: string): Promise<boolean> {
  const { data: ch } = await admin.from("booking_changes").select("id").eq("booking_id", bookingId).eq("payment_reference", ref).limit(1);
  if (ch?.length) return true;
  if (ctx.mode === "test") {
    const { data } = await admin.from("api_sandbox_bookings").select("payment_reference").eq("id", bookingId).maybeSingle();
    return data?.payment_reference === ref;
  }
  const { data } = await admin.from("payments").select("id").eq("booking_id", bookingId).eq("provider", "kivuride").eq("external_reference", ref).limit(1);
  return !!data?.length;
}

async function markPaid(ctx: Ctx, id: string, b: Record<string, unknown>): Promise<[number, unknown]> {
  const ref = clip(b.payment_reference, 100);
  const currency = clip(b.currency, 3).toUpperCase();
  const amount = Number(b.amount);
  const errors: Record<string, string> = {};
  if (!/^[A-Za-z0-9._:-]{3,100}$/.test(ref)) errors.payment_reference = "required, your payment reference";
  if (!/^[A-Z]{3}$/.test(currency)) errors.currency = "required: USD, or the currency the booking was held in";
  if (!(amount > 0)) errors.amount = "required, the amount you collected";
  if (Object.keys(errors).length) throw new ApiError(400, "validation_error", "Some fields are missing or not valid", errors);

  const booking = await loadBooking(ctx, id);
  if (booking.payment_status === "paid") {
    // A paid booking with a guest increase waiting: this pays the difference.
    const change = await pendingChange(ctx, id);
    if (!change || await alreadyUsedHere(ctx, id, ref)) return [200, await bookingWithContact(booking, ctx)];
    return await payChange(ctx, booking, change, ref, currency, amount);
  }
  if (booking.status === "cancelled") {
    throw new ApiError(409, "booking_cancelled", booking.cancellation_reason === "Not paid within the hold time"
      ? "The hold ended before payment; make a new booking" : "This booking is cancelled");
  }
  if (booking.hold_expires_at && Date.parse(booking.hold_expires_at) < Date.now()) {
    // The place may already have gone to someone else (expired holds stop counting at once).
    throw new ApiError(409, "hold_expired", "The hold ended before payment; make a new booking");
  }
  const { expected, tolerance } = await expectedAmount(booking, currency, Number(booking.total_amount), booking.charge_total == null ? null : Number(booking.charge_total));
  if (amount + tolerance < expected) {
    throw new ApiError(422, "amount_mismatch", `The booking costs ${expected} ${currency}; ${amount} ${currency} is not enough`, { expected, currency });
  }

  if (ctx.mode === "test") {
    const { data, error } = await admin.from("api_sandbox_bookings").update({
      payment_status: "paid", status: "confirmed", payment_reference: ref, updated_at: new Date().toISOString(),
    }).eq("id", id).eq("payment_status", "pending").select(BOOKING_COLS).maybeSingle();
    if (error) throw error;
    return [200, await bookingWithContact(data ?? (await loadBooking(ctx, id)), ctx)];
  }
  await settleLivePayment(ctx, booking, ref, expected, currency, amount, "Booking");
  return [200, await bookingWithContact(await loadBooking(ctx, id), ctx)];
}

// ---------------------------------------------------------------------------
// Cancel, with the refund split
// ---------------------------------------------------------------------------
/** What the host (or attraction and guide) keep of a paid booking when `keep` of it is not refunded. */
async function providersKeep(ctx: Ctx, b: Row, keep: number): Promise<number> {
  if (keep <= 0) return 0;
  if (ctx.mode === "live") {
    const { data: l } = await admin.from("payout_ledger").select("host_earning, partner_earning, guide_earning, institution_earning")
      .eq("booking_id", b.id).eq("status", "active").maybeSingle();
    if (l) {
      return round2([l.host_earning, l.partner_earning, l.guide_earning, l.institution_earning]
        .reduce((s: number, v: unknown) => s + round2(Number(v || 0) * keep), 0));
    }
  }
  const total = Number(b.total_amount);
  return round2((total - round2(total * (await commissionRate()))) * keep);
}

async function cancelBooking(ctx: Ctx, id: string, b: Record<string, unknown>): Promise<[number, unknown]> {
  const reasonCode = b.reason_code == null || b.reason_code === "" ? "traveler" : String(b.reason_code);
  if (!REASON_CODES.includes(reasonCode)) {
    throw new ApiError(400, "validation_error", "Some fields are missing or not valid", { reason_code: `one of: ${REASON_CODES.join(", ")}` });
  }
  const booking = await loadBooking(ctx, id);
  if (booking.status === "cancelled") return [200, { ...bookingOut(booking, ctx), refund_due: refundDue(booking) }];
  if (booking.status === "completed") throw new ApiError(409, "booking_completed", "A completed booking cannot be cancelled");
  if (booking.payment_status === "paid") {
    if (startOf(booking.booking_date, booking.start_time) <= Date.now()) {
      throw new ApiError(409, "booking_started", "A visit that has started cannot be cancelled through the API; contact Tahura Operations");
    }
    if (OPS_ONLY_PAID_CODES.includes(reasonCode)) {
      throw new ApiError(403, "reason_not_allowed",
        `Only Tahura Operations can cancel a paid booking for "${reasonCode}". Use "traveler", or ask Tahura Operations, who will cancel it and send you booking.cancelled.`);
    }
  }

  const now = new Date().toISOString();
  // deno-lint-ignore no-explicit-any
  const fields: Record<string, any> = {
    status: "cancelled",
    cancelled_at: now,
    cancelled_by: "partner_api",
    cancellation_reason: clip(b.reason, 500) || "Cancelled by the partner",
    updated_at: now,
  };
  if (booking.payment_status === "paid") {
    const hoursBefore = (startOf(booking.booking_date, booking.start_time) - Date.now()) / 3600_000;
    const { data: pctRaw, error } = await admin.rpc("fn_api_refund_percent", {
      p_partner_id: ctx.partnerId, p_hours_before: Math.round(hoursBefore * 100) / 100, p_reason_code: reasonCode,
    });
    if (error) throw error;
    const pct = Math.min(100, Math.max(0, Number(pctRaw ?? 100)));
    const total = Number(booking.total_amount);
    fields.refund_percent = pct;
    fields.refund_reason_code = reasonCode;
    fields.refund_amount_usd = round2(total * pct / 100);
    const r = await storedRate(booking);
    if (r) fields.refund_amount_charge = fromMinor(Math.round(minorOf(Number(booking.charge_total), r.minor_units) * pct / 100), r.minor_units);
    fields.refund_host_keeps_usd = await providersKeep(ctx, booking, 1 - pct / 100);
  }
  // The payout ledger reverses only the refunded share (trigger on bookings, live only).
  const { data, error } = await admin.from(table(ctx)).update(fields)
    .eq("id", id).eq("api_partner_id", ctx.partnerId).neq("status", "cancelled").select(BOOKING_COLS).maybeSingle();
  if (error) throw error;
  await admin.from("booking_changes").update({ status: "cancelled" }).eq("booking_id", id).eq("status", "pending");
  const after = data ?? (await loadBooking(ctx, id));
  return [200, { ...bookingOut(after, ctx), refund_due: refundDue(after) }];
}

// ---------------------------------------------------------------------------
// Changes: move the date, change the number of guests
// ---------------------------------------------------------------------------
function changeOut(c: Row, paid: boolean) {
  const usd = Number(c.amount_usd);
  const charge = c.charge_currency ? { currency: c.charge_currency, total: Number(c.amount_charge) } : null;
  const abs = (x: { currency: string; total: number } | null) => x ? { ...x, total: Math.abs(x.total) } : null;
  return {
    id: c.id,
    object: "booking_change",
    kind: c.kind,
    status: c.status,
    guests_from: c.old_guests,
    guests_to: c.new_guests,
    difference: { usd, charge },
    amount_due: usd > 0 && c.status === "pending" ? { usd, charge } : null,
    refund_due_amount: usd < 0 && paid && c.status === "applied" ? { usd: Math.abs(usd), charge: abs(charge) } : null,
    expires_at: c.expires_at ?? null,
    payment_reference: c.payment_reference ?? null,
    created_at: c.created_at,
    applied_at: c.applied_at ?? null,
  };
}

/** The guest change waiting for payment, if any (one that ran out is closed here). */
async function pendingChange(ctx: Ctx, bookingId: string): Promise<Row | null> {
  const { data } = await admin.from("booking_changes").select("*")
    .eq("booking_id", bookingId).eq("mode", ctx.mode).eq("status", "pending").maybeSingle();
  if (!data) return null;
  if (data.expires_at && Date.parse(data.expires_at) < Date.now()) {
    await admin.rpc("fn_api_apply_booking_change", { p_change_id: data.id, p_payment_reference: null }); // marks it expired
    return null;
  }
  return data;
}

async function payChange(ctx: Ctx, booking: Row, change: Row, ref: string, currency: string, amount: number): Promise<[number, unknown]> {
  const { expected, tolerance } = await expectedAmount(booking, currency, Number(change.amount_usd), change.amount_charge == null ? null : Number(change.amount_charge));
  if (amount + tolerance < expected) {
    throw new ApiError(422, "amount_mismatch", `The guest change costs ${expected} ${currency}; ${amount} ${currency} is not enough`,
      { expected, currency, change_id: change.id });
  }
  if (ctx.mode === "live") await settleLivePayment(ctx, booking, ref, expected, currency, amount, "Guest change");
  const { data: status, error } = await admin.rpc("fn_api_apply_booking_change", { p_change_id: change.id, p_payment_reference: ref });
  if (error) throw error;
  if (status !== "applied") {
    throw new ApiError(409, "change_expired", "The guest change ended before it was paid; refund the difference. The booking is unchanged.",
      { change_id: change.id, status });
  }
  const { data: c } = await admin.from("booking_changes").select("*").eq("id", change.id).single();
  return [200, { ...bookingOut(await loadBooking(ctx, booking.id), ctx), change: changeOut(c, true) }];
}

async function changeGuests(ctx: Ctx, booking: Row, guests: number) {
  const paid = booking.payment_status === "paid";
  const waiting = await pendingChange(ctx, booking.id);
  if (waiting) {
    if (waiting.new_guests === guests) return changeOut(waiting, paid);
    if (guests === booking.guests) {
      // Back to the current number: drop the change that was waiting for payment.
      const { data } = await admin.from("booking_changes").update({ status: "cancelled" }).eq("id", waiting.id).eq("status", "pending").select("*").maybeSingle();
      return changeOut(data ?? { ...waiting, status: "cancelled" }, paid);
    }
    throw new ApiError(409, "change_pending", `A change to ${waiting.new_guests} guests is waiting for payment until ${waiting.expires_at}. Pay it, or send the current number of guests to drop it.`,
      { change_id: waiting.id });
  }
  if (guests === booking.guests) return null;

  let programIds: string[] = [];
  if (ctx.mode === "test") {
    const { data } = await admin.from("api_sandbox_bookings").select("program_ids").eq("id", booking.id).maybeSingle();
    programIds = data?.program_ids ?? [];
  } else {
    const { data } = await admin.from("booking_programs").select("program_id").eq("booking_id", booking.id);
    programIds = (data || []).map((p) => p.program_id);
  }
  const rate = await storedRate(booking);
  // Priced like a new booking, converted at the rate fixed when the booking was held.
  const { draft, quote, charge } = await price({
    listing_id: booking.item_id, date: booking.booking_date, guests, duration_days: booking.duration_days,
    program_ids: programIds, guide_id: booking.guide_id, start_time: booking.start_time ?? null,
  }, { rate: rate ?? undefined, extraGuests: guests - booking.guests, keepStartTime: true });
  if (!quote.available) throw new ApiError(409, "not_available", "There is no room for more guests that day", { reason: quote.unavailable_reason });

  const diffUsd = round2(draft.total_amount - Number(booking.total_amount));
  const diffCharge = rate ? fromMinor(charge.total_minor - minorOf(Number(booking.charge_total), rate.minor_units), rate.minor_units) : null;
  const needsPayment = paid && diffUsd > 0;
  const { data: c, error } = await admin.from("booking_changes").insert({
    mode: ctx.mode,
    booking_id: booking.id,
    api_partner_id: ctx.partnerId,
    old_guests: booking.guests,
    new_guests: guests,
    new_subtotal: draft.subtotal,
    new_service_fee: draft.service_fee,
    new_total_usd: draft.total_amount,
    amount_usd: diffUsd,
    charge_currency: rate?.currency ?? null,
    charge_rate: rate?.per_usd ?? null,
    new_charge_total: rate ? charge.total : null,
    amount_charge: diffCharge,
    new_charge_lines: rate ? charge.lines : null,
    expires_at: needsPayment ? new Date(Date.now() + HOLD_MINUTES * 60_000).toISOString() : null,
  }).select("*").single();
  if (error) {
    if (error.code === "23505") throw new ApiError(409, "change_pending", "Another change to this booking is waiting for payment");
    throw error;
  }
  if (needsPayment) return changeOut(c, paid);   // waits for mark-paid with the difference
  const { error: applyErr } = await admin.rpc("fn_api_apply_booking_change", { p_change_id: c.id, p_payment_reference: null });
  if (applyErr) throw applyErr;
  const { data: done } = await admin.from("booking_changes").select("*").eq("id", c.id).single();
  return changeOut(done, paid);
}

async function updateBooking(ctx: Ctx, id: string, b: Record<string, unknown>) {
  const wantsDate = b.date != null;
  const wantsGuests = b.guests != null;
  const errors: Record<string, string> = {};
  if (!wantsDate && !wantsGuests) errors.date = "send date (YYYY-MM-DD) and/or guests";
  if (wantsDate && (!isDate(b.date) || String(b.date) < today())) errors.date = "YYYY-MM-DD, today or later";
  if (wantsGuests && (!Number.isInteger(b.guests) || (b.guests as number) < 1 || (b.guests as number) > 50)) errors.guests = "a whole number from 1 to 50";
  if (Object.keys(errors).length) throw new ApiError(400, "validation_error", "Some fields are missing or not valid", errors);

  let booking = await loadBooking(ctx, id);
  if (!["pending", "confirmed"].includes(booking.status)) throw new ApiError(409, "not_changeable", `A ${booking.status} booking cannot be changed`);
  if (startOf(booking.booking_date, booking.start_time) <= Date.now()) {
    throw new ApiError(409, "booking_started", "This visit has started and can no longer be changed");
  }
  const movesDate = wantsDate && booking.booking_date !== b.date;
  const lowersGuests = wantsGuests && (b.guests as number) < booking.guests;
  if (booking.payment_status === "paid" && (movesDate || lowersGuests)) {
    // Moving the date or removing guests must not get around the cancellation policy:
    // allowed only while cancelling would still give the traveler everything back.
    const hoursBefore = (startOf(booking.booking_date, booking.start_time) - Date.now()) / 3600_000;
    const { data: pct, error } = await admin.rpc("fn_api_refund_percent", {
      p_partner_id: ctx.partnerId, p_hours_before: Math.round(hoursBefore * 100) / 100, p_reason_code: "traveler",
    });
    if (error) throw error;
    if (Number(pct ?? 100) < 100) {
      throw new ApiError(409, "change_window_closed",
        "It is too close to the visit to move the date or remove guests; the cancellation policy applies now");
    }
  }

  if (wantsDate && booking.booking_date !== b.date) {
    const listing = await loadListing(booking.item_id);
    const avail = await checkAvailability(listing, String(b.date), booking.guests);
    if (!avail.available) throw new ApiError(409, "not_available", "The new date is not available", { reason: avail.reason });
    if (ctx.mode === "live") {
      // booking_date is a protected field: the service role moves it. The stored charge does not change.
      const { error } = await admin.rpc("fn_api_move_booking", { p_booking_id: id, p_partner_id: ctx.partnerId, p_date: b.date });
      if (error) throw error;
    } else {
      const { error } = await admin.from("api_sandbox_bookings").update({ booking_date: b.date, updated_at: new Date().toISOString() }).eq("id", id);
      if (error) throw error;
    }
    booking = await loadBooking(ctx, id);
  }
  const change = wantsGuests ? await changeGuests(ctx, booking, b.guests as number) : null;
  const out = bookingOut(await loadBooking(ctx, id), ctx);
  return change ? { ...out, change } : out;
}

async function getBooking(ctx: Ctx, id: string) {
  const booking = await loadBooking(ctx, id);
  const waiting = ["pending", "confirmed"].includes(booking.status) ? await pendingChange(ctx, id) : null;
  return { ...(await bookingWithContact(booking, ctx)), pending_change: waiting ? changeOut(waiting, booking.payment_status === "paid") : null };
}

async function listBookings(ctx: Ctx, url: URL) {
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "20") || 20, 1), 100);
  const offset = Math.max(parseInt(url.searchParams.get("offset") || "0") || 0, 0);
  const status = url.searchParams.get("status");
  let q = admin.from(table(ctx)).select(BOOKING_COLS, { count: "exact" }).eq("api_partner_id", ctx.partnerId)
    .order("created_at", { ascending: false });
  if (status) q = q.eq("status", status);
  const ext = url.searchParams.get("external_reference");
  if (ext) q = q.eq("external_reference", ext);
  const { data, count, error } = await q.range(offset, offset + limit - 1);
  if (error) throw error;
  return { object: "list", data: (data || []).map((x) => bookingOut(x, ctx)), total: count || 0, limit, offset, has_more: offset + (data?.length || 0) < (count || 0) };
}

// ---------------------------------------------------------------------------
// Settlement statement
// ---------------------------------------------------------------------------
async function settlements(ctx: Ctx, url: URL) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  if (!isDate(from) || !isDate(to) || to < from) throw new ApiError(400, "validation_error", "from and to are required dates (YYYY-MM-DD), to on or after from");
  if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 92) throw new ApiError(400, "validation_error", "Ask for at most 93 days at a time");
  return await settlementStatement({ partnerId: ctx.partnerId, mode: ctx.mode, from, to });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
async function readJson(req: Request): Promise<Record<string, unknown>> {
  if (Number(req.headers.get("content-length") || 0) > 20_000) throw new ApiError(413, "too_large", "Request body is too large");
  const text = await req.text();
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new ApiError(400, "invalid_json", "The request body must be a JSON object");
  }
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*?\/api-v1/, "") || "/";
  const base = { req, started: Date.now() } as Partial<Ctx> & { req: Request; started: number };
  let status = 500;
  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204 }); // server-to-server API: no browser CORS
    if (!(await underLimit(`api-v1:ip:${clientIp(req)}`, 300, 60))) throw new ApiError(429, "rate_limited", "Too many requests from this address");
    const ctx = await authenticate(req);
    Object.assign(base, ctx);
    if (!(await underLimit(`api-v1:key:${ctx.keyId}`, 120, 60))) throw new ApiError(429, "rate_limited", "Too many requests: the limit is 120 a minute per key");
    admin.rpc("fn_api_expire_holds").then(() => {});

    const seg = path.split("/").filter(Boolean); // ["v1", ...]
    if (seg[0] !== "v1") throw new ApiError(404, "not_found", "Unknown endpoint. Paths start with /v1/");
    const [, a, id, action] = seg;
    const m = req.method;
    let res: Response;

    if (m === "GET" && a === "ping" && !id) {
      res = respond(200, { ok: true, partner: ctx.partnerName, mode: ctx.mode, time: new Date().toISOString() });
    } else if (m === "GET" && a === "listings" && !id) {
      res = respond(200, await listListings(url));
    } else if (m === "GET" && a === "listings" && id && !action) {
      res = respond(200, (await loadListing(id)).out);
    } else if (m === "GET" && a === "listings" && id && action === "availability") {
      // Each call checks up to 62 days, so it has its own, lower limit.
      if (!(await underLimit(`api-v1:avail:${ctx.keyId}`, 30, 60))) throw new ApiError(429, "rate_limited", "Too many availability requests: the limit is 30 a minute per key");
      res = respond(200, await availabilityRange(id, url));
    } else if (m === "POST" && a === "quotes" && !id) {
      const body = await readJson(req);
      const input = readQuoteInput(body);
      res = respond(200, (await price(input, { rate: await readCurrency(body.currency) })).quote);
    } else if (m === "POST" && a === "bookings" && !id) {
      const body = await readJson(req);
      res = await idempotent(ctx, path, body, () => createBooking(ctx, body));
    } else if (m === "GET" && a === "bookings" && !id) {
      res = respond(200, await listBookings(ctx, url));
    } else if (m === "GET" && a === "bookings" && id && !action) {
      res = respond(200, await getBooking(ctx, id));
    } else if (m === "POST" && a === "bookings" && id && action === "mark-paid") {
      const body = await readJson(req);
      res = await idempotent(ctx, path, body, () => markPaid(ctx, id, body));
    } else if (m === "POST" && a === "bookings" && id && action === "cancel") {
      const body = await readJson(req);
      res = await idempotent(ctx, path, body, () => cancelBooking(ctx, id, body));
    } else if (m === "PATCH" && a === "bookings" && id && !action) {
      res = respond(200, await updateBooking(ctx, id, await readJson(req)));
    } else if (m === "GET" && a === "settlements" && !id) {
      res = respond(200, await settlements(ctx, url));
    } else {
      throw new ApiError(404, "not_found", `No endpoint ${m} ${path}`);
    }
    status = res.status;
    // Send this partner's webhooks now rather than waiting for the dispatcher.
    dispatchWebhooks(10, ctx.partnerId).catch(() => {});
    return res;
  } catch (e) {
    if (e instanceof ApiError) {
      status = e.status;
      base.errorCode = e.code;
      return respond(e.status, { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } },
        e.status === 429 ? { "Retry-After": "60" } : {});
    }
    console.error("api-v1", e instanceof Error ? e.message : e);
    status = 500;
    base.errorCode = "server_error";
    return respond(500, { error: { code: "server_error", message: "Something went wrong on our side. It is safe to retry with the same Idempotency-Key." } });
  } finally {
    logCall(base, path, status);
  }
});
