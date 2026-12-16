import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, clientIp, underLimit, usdToRwf } from "../_shared/security.ts";
import { dispatchWebhooks } from "../_shared/webhooks.ts";

// ===========================================================================
// Tahura API v1 — for partners (Kivu Ride first).
// Deploy with --no-verify-jwt: partners use their own API key, not a Supabase login.
//
//   Authorization: Bearer tah_live_…   (or tah_test_… for the sandbox)
//
// GET    /v1/ping
// GET    /v1/listings                    ?type=&q=&limit=&offset=
// GET    /v1/listings/{id}
// GET    /v1/listings/{id}/availability  ?from=YYYY-MM-DD&to=YYYY-MM-DD&guests=
// POST   /v1/quotes                      price only, nothing is held
// POST   /v1/bookings                    holds the places for 10 minutes   (Idempotency-Key)
// GET    /v1/bookings                    ?status=&limit=&offset=
// GET    /v1/bookings/{id}
// POST   /v1/bookings/{id}/mark-paid     Kivu Ride took the money            (Idempotency-Key)
// PATCH  /v1/bookings/{id}               move the date
// POST   /v1/bookings/{id}/cancel                                            (Idempotency-Key)
//
// Errors: { "error": { "code": "...", "message": "..." } } with an HTTP status.
// ===========================================================================

const HOLD_MINUTES = 10;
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
    programs: programs.map((p) => ({
      id: p.id, title: p.title, description: p.description, duration_hours: p.duration_hours,
      max_participants: p.max_participants, price_per_person: Number(p.price_per_person || 0),
    })),
    guides: guides.map((g) => ({ id: g.id, name: g.name, photo: g.profile_picture || null, languages: g.languages ?? [] })),
    image_credit: a.image_credit ?? null,
  };
}

const LISTING_COLS = "id, listing_type, title, description, location, media, tags, whats_included, what_to_bring, duration_days, group_size_min, group_size_max, pricing, image_credit, host_id, partner_id, status, is_flagged, partner_hosts!partner_listings_host_id_fkey(id, name, profile_picture)";
const ATTRACTION_COLS = "portal_user_id, name, tagline, description, location, location_lat, location_lng, cover_image, images, opening_time, closing_time, closed_days, visiting_hours, entry_fee_amount, entry_fee_is_free, daily_capacity, image_credit, published, is_flagged";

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
      admin.from("programs").select("id, title, description, duration_hours, max_participants, price_per_person").eq("portal_user_id", id).eq("active", true),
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
  if (Object.keys(errors).length) throw new ApiError(400, "validation_error", "Some fields are missing or not valid", errors);
  return {
    listing_id: b.listing_id as string, date: b.date as string, guests: b.guests as number,
    duration_days: (b.duration_days as number) ?? null, program_ids: (b.program_ids as string[]) ?? [], guide_id: (b.guide_id as string) ?? null,
  };
}

async function commissionRate(): Promise<number> {
  const { data } = await admin.from("system_rules").select("value").eq("category", "financial").eq("name", "Commission Rate").maybeSingle();
  return (Number(data?.value) || 0) / 100;
}

async function price(input: QuoteInput) {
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
    serviceFee = Math.round(subtotal * rate);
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
  const total = round2(subtotal + serviceFee);
  const rwfRate = await usdToRwf();
  const availability = await checkAvailability(listing, input.date, input.guests, draft.guide_id);
  return {
    listing,
    draft: { ...draft, subtotal: round2(subtotal), service_fee: serviceFee, total_amount: total },
    quote: {
      object: "quote",
      listing_id: input.listing_id,
      type: draft.booking_type,
      date: input.date,
      guests: input.guests,
      duration_days: input.duration_days,
      available: availability.available,
      ...(availability.reason ? { unavailable_reason: availability.reason } : {}),
      amount: { currency: "USD", subtotal: round2(subtotal), service_fee: serviceFee, total, lines },
      amount_rwf: { currency: "RWF", rate: rwfRate, total: Math.round(total * rwfRate) },
      ride: null, // rides are Kivu Ride bookings, priced by Kivu Ride
    },
  };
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
const BOOKING_COLS = "id, booking_ref, external_reference, booking_type, item_id, item_title, booking_date, duration_days, guests, status, payment_status, hold_expires_at, subtotal, service_fee, total_amount, cancellation_reason, created_at, updated_at, api_partner_id";

// deno-lint-ignore no-explicit-any
function bookingOut(b: any, ctx: Ctx) {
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
    duration_days: b.duration_days ?? null,
    guests: b.guests,
    status: b.status,
    payment_status: b.payment_status,
    hold_expires_at: b.payment_status === "paid" ? null : (b.hold_expires_at ?? null),
    amount: { currency: "USD", subtotal: Number(b.subtotal), service_fee: Number(b.service_fee), total: Number(b.total_amount) },
    cancellation_reason: b.cancellation_reason ?? null,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}

async function loadBooking(ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new ApiError(404, "not_found", "No booking with this id");
  const { data } = await admin.from(table(ctx)).select(BOOKING_COLS).eq("id", id).eq("api_partner_id", ctx.partnerId).maybeSingle();
  if (!data) throw new ApiError(404, "not_found", "No booking with this id");
  return data;
}

async function createBooking(ctx: Ctx, b: Record<string, unknown>): Promise<[number, unknown]> {
  const input = readQuoteInput(b);
  const t = (b.traveler || {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};
  if (!clip(t.name, 120)) errors["traveler.name"] = "required";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clip(t.email, 200))) errors["traveler.email"] = "required, a valid email";
  if (b.external_reference != null && !/^[A-Za-z0-9._:-]{1,80}$/.test(String(b.external_reference))) errors.external_reference = "letters, numbers and . _ : - only, up to 80";
  if (Object.keys(errors).length) throw new ApiError(400, "validation_error", "Some fields are missing or not valid", errors);

  const { draft, quote } = await price(input);
  if (!quote.available) throw new ApiError(409, "not_available", "This date is not available", { reason: quote.unavailable_reason });
  if (!(draft.total_amount > 0)) throw new ApiError(422, "not_available", "This listing cannot be booked through the API (no price)");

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
    duration_days: draft.duration_days,
    guests: draft.guests,
    traveler_name: clip(t.name, 120),
    traveler_email: clip(t.email, 200),
    traveler_phone: clip(t.phone, 30) || null,
    special_requests: clip(b.special_requests, 2000),
    subtotal: draft.subtotal,
    service_fee: draft.service_fee,
    total_amount: draft.total_amount,
    status: "pending",
    payment_status: "pending",
    hold_expires_at: holdUntil,
  };
  // deno-lint-ignore no-explicit-any
  let inserted: any;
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

// deno-lint-ignore no-explicit-any
function conflictOr(error: any): Error {
  if (error?.code === "23505") return new ApiError(409, "duplicate_external_reference", "A booking with this external_reference already exists");
  return error;
}

async function markPaid(ctx: Ctx, id: string, b: Record<string, unknown>): Promise<[number, unknown]> {
  const ref = clip(b.payment_reference, 100);
  const currency = clip(b.currency, 3).toUpperCase();
  const amount = Number(b.amount);
  const errors: Record<string, string> = {};
  if (!/^[A-Za-z0-9._:-]{3,100}$/.test(ref)) errors.payment_reference = "required, your payment reference";
  if (!["USD", "RWF"].includes(currency)) errors.currency = "USD or RWF";
  if (!(amount > 0)) errors.amount = "required, the amount you collected";
  if (Object.keys(errors).length) throw new ApiError(400, "validation_error", "Some fields are missing or not valid", errors);

  const booking = await loadBooking(ctx, id);
  if (booking.payment_status === "paid") return [200, bookingOut(booking, ctx)];
  if (booking.status === "cancelled") {
    throw new ApiError(409, "booking_cancelled", booking.cancellation_reason === "Not paid within the hold time"
      ? "The hold ended before payment; make a new booking" : "This booking is cancelled");
  }
  const totalUsd = Number(booking.total_amount);
  const rate = await usdToRwf();
  const expected = currency === "USD" ? totalUsd : Math.round(totalUsd * rate);
  if (amount + (currency === "USD" ? 0.01 : 1) < expected) {
    throw new ApiError(422, "amount_mismatch", `The booking costs ${expected} ${currency}; ${amount} ${currency} is not enough`, { expected, currency });
  }

  if (ctx.mode === "test") {
    const { data, error } = await admin.from("api_sandbox_bookings").update({
      payment_status: "paid", status: "confirmed", payment_reference: ref, updated_at: new Date().toISOString(),
    }).eq("id", id).eq("payment_status", "pending").select(BOOKING_COLS).maybeSingle();
    if (error) throw error;
    return [200, bookingOut(data ?? (await loadBooking(ctx, id)), ctx)];
  }

  // Live: a payment row from Kivu Ride, settled in one locked step.
  const { data: existing } = await admin.from("payments").select("id")
    .eq("provider", "kivuride").eq("external_reference", ref).maybeSingle();
  let paymentId = existing?.id;
  if (!paymentId) {
    const { data: pay, error } = await admin.from("payments").insert({
      booking_id: id,
      booking_ref: booking.booking_ref,
      provider: "kivuride",
      external_reference: ref,
      amount: expected,
      currency,
      status: "pending",
      description: `Paid to Kivu Ride (${ctx.partnerName}), ref ${ref}`,
    }).select("id").single();
    if (error) throw conflictOr(error);
    paymentId = pay.id;
  }
  const { data: result, error: settleErr } = await admin.rpc("fn_settle_payment", {
    p_payment_id: paymentId, p_provider_tx: ref, p_paid_amount: amount, p_paid_currency: currency,
  });
  if (settleErr) throw settleErr;
  if (result === "needs_refund") throw new ApiError(409, "booking_cancelled", "This booking was cancelled; refund the traveler");
  if (result === "invalid") throw new ApiError(422, "amount_mismatch", "The amount does not match the booking");
  return [200, bookingOut(await loadBooking(ctx, id), ctx)];
}

async function cancelBooking(ctx: Ctx, id: string, b: Record<string, unknown>): Promise<[number, unknown]> {
  const booking = await loadBooking(ctx, id);
  if (booking.status === "cancelled") return [200, bookingOut(booking, ctx)];
  if (booking.status === "completed") throw new ApiError(409, "booking_completed", "A completed booking cannot be cancelled");
  const { data, error } = await admin.from(table(ctx)).update({
    status: "cancelled",
    cancelled_at: new Date().toISOString(),
    cancelled_by: "partner_api",
    cancellation_reason: clip(b.reason, 500) || "Cancelled by the partner",
    updated_at: new Date().toISOString(),
  }).eq("id", id).eq("api_partner_id", ctx.partnerId).neq("status", "cancelled").select(BOOKING_COLS).maybeSingle();
  if (error) throw error;
  const out = bookingOut(data ?? (await loadBooking(ctx, id)), ctx);
  return [200, { ...out, refund_due: booking.payment_status === "paid" }];
}

async function moveBooking(ctx: Ctx, id: string, b: Record<string, unknown>) {
  if (!isDate(b.date) || String(b.date) < today()) throw new ApiError(400, "validation_error", "date is required (YYYY-MM-DD), today or later");
  const booking = await loadBooking(ctx, id);
  if (!["pending", "confirmed"].includes(booking.status)) throw new ApiError(409, "not_changeable", `A ${booking.status} booking cannot be moved`);
  if (booking.booking_date === b.date) return bookingOut(booking, ctx);
  const listing = await loadListing(booking.item_id);
  const avail = await checkAvailability(listing, String(b.date), booking.guests);
  if (!avail.available) throw new ApiError(409, "not_available", "The new date is not available", { reason: avail.reason });
  if (ctx.mode === "live") {
    // booking_date is a protected field: the service role moves it.
    const { error } = await admin.rpc("fn_api_move_booking", { p_booking_id: id, p_partner_id: ctx.partnerId, p_date: b.date });
    if (error) throw error;
  } else {
    const { error } = await admin.from("api_sandbox_bookings").update({ booking_date: b.date, updated_at: new Date().toISOString() }).eq("id", id);
    if (error) throw error;
  }
  return bookingOut(await loadBooking(ctx, id), ctx);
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
      res = respond(200, await availabilityRange(id, url));
    } else if (m === "POST" && a === "quotes" && !id) {
      res = respond(200, (await price(readQuoteInput(await readJson(req)))).quote);
    } else if (m === "POST" && a === "bookings" && !id) {
      const body = await readJson(req);
      res = await idempotent(ctx, path, body, () => createBooking(ctx, body));
    } else if (m === "GET" && a === "bookings" && !id) {
      res = respond(200, await listBookings(ctx, url));
    } else if (m === "GET" && a === "bookings" && id && !action) {
      res = respond(200, bookingOut(await loadBooking(ctx, id), ctx));
    } else if (m === "POST" && a === "bookings" && id && action === "mark-paid") {
      const body = await readJson(req);
      res = await idempotent(ctx, path, body, () => markPaid(ctx, id, body));
    } else if (m === "POST" && a === "bookings" && id && action === "cancel") {
      const body = await readJson(req);
      res = await idempotent(ctx, path, body, () => cancelBooking(ctx, id, body));
    } else if (m === "PATCH" && a === "bookings" && id && !action) {
      res = respond(200, await moveBooking(ctx, id, await readJson(req)));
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
