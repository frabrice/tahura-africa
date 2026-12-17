// Settlement statement for an API partner (Kivu Ride): what the partner owes Tahura
// for a period. Used by api-v1 (GET /v1/settlements) and api-admin (portal CSV).
//
// A row is a PAID booking that either
//   - took place in the period (status confirmed or completed, date from..to, not after today), or
//   - was cancelled in the period (cancelled_at, Kigali days from..to).
// Owed per row = the visit total minus the refund split, in USD and in the charge
// currency at the rate fixed when the booking was held.
import { admin } from "./security.ts";

export interface StatementInput {
  partnerId: string;
  mode: "test" | "live";
  from: string; // YYYY-MM-DD, Kigali
  to: string;
}

const COLS = "id, booking_ref, external_reference, booking_date, status, payment_status, total_amount, cancelled_at, charge_currency, charge_rate, charge_total, refund_percent, refund_reason_code, refund_amount_usd, refund_amount_charge, refund_host_keeps_usd";
const round2 = (n: number) => Math.round(n * 100) / 100;
const kigaliMidnightUtc = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 2 * 3600_000).toISOString();
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);

export async function settlementStatement({ partnerId, mode, from, to }: StatementInput) {
  const t = mode === "test" ? "api_sandbox_bookings" : "bookings";
  const today = new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
  const lastDay = to < today ? to : today;
  const filters = [`and(status.eq.cancelled,cancelled_at.gte."${kigaliMidnightUtc(from)}",cancelled_at.lt."${kigaliMidnightUtc(nextDay(to))}")`];
  if (lastDay >= from) filters.push(`and(status.in.(confirmed,completed),booking_date.gte.${from},booking_date.lte.${lastDay})`);
  const { data, error } = await admin.from(t).select(COLS)
    .eq("api_partner_id", partnerId).eq("payment_status", "paid")
    .or(filters.join(","))
    .order("booking_date", { ascending: true }).limit(5000);
  if (error) throw error;
  // deno-lint-ignore no-explicit-any
  const bookings = (data || []) as any[];
  const ids = bookings.map((b) => b.id);

  // Payment references: the booking's own, plus any paid guest change.
  const refs = new Map<string, string[]>();
  const add = (id: string, ref: string | null) => {
    if (!ref) return;
    const list = refs.get(id) ?? [];
    if (!list.includes(ref)) list.push(ref);
    refs.set(id, list);
  };
  if (ids.length) {
    if (mode === "live") {
      const { data: pays } = await admin.from("payments").select("booking_id, external_reference")
        .in("booking_id", ids).eq("provider", "kivuride").eq("status", "completed").order("created_at");
      for (const p of pays || []) add(p.booking_id, p.external_reference);
    } else {
      const { data: sb } = await admin.from("api_sandbox_bookings").select("id, payment_reference").in("id", ids);
      for (const p of sb || []) add(p.id, p.payment_reference);
      const { data: ch } = await admin.from("booking_changes").select("booking_id, payment_reference")
        .in("booking_id", ids).eq("status", "applied").not("payment_reference", "is", null).order("applied_at");
      for (const c of ch || []) add(c.booking_id, c.payment_reference);
    }
  }

  const { data: rates } = await admin.from("exchange_rates").select("currency, minor_units");
  const minorUnits = new Map<string, number>((rates || []).map((r) => [r.currency, Number(r.minor_units)]));
  const mu = (c: string) => minorUnits.get(c) ?? (c === "RWF" ? 0 : 2);
  const toMinor = (v: number, c: string) => Math.round(Number((v * 10 ** mu(c)).toFixed(6)));
  const fromMinor = (m: number, c: string) => Number((m / 10 ** mu(c)).toFixed(mu(c)));

  let owedUsd = 0;
  const owedMinor = new Map<string, number>();
  let completed = 0;
  let cancelled = 0;
  const rows = bookings.map((b) => {
    const isCancelled = b.status === "cancelled";
    if (isCancelled) cancelled++; else completed++;
    const total = Number(b.total_amount);
    const pct = isCancelled ? Number(b.refund_percent ?? 100) : 0;
    const refundUsd = isCancelled ? Number(b.refund_amount_usd ?? total) : 0;
    const netUsd = round2(total - refundUsd);
    owedUsd += netUsd;
    let charge = null;
    let netCharge = null;
    let refundCharge = null;
    if (b.charge_currency) {
      const c = b.charge_currency;
      const totalMinor = toMinor(Number(b.charge_total), c);
      const refundMinor = isCancelled ? toMinor(Number(b.refund_amount_charge ?? b.charge_total), c) : 0;
      charge = { currency: c, rate: Number(b.charge_rate), total: Number(b.charge_total) };
      refundCharge = isCancelled ? { currency: c, total: fromMinor(refundMinor, c) } : null;
      netCharge = { currency: c, total: fromMinor(totalMinor - refundMinor, c) };
      owedMinor.set(c, (owedMinor.get(c) ?? 0) + totalMinor - refundMinor);
    }
    return {
      booking_id: b.id,
      reference: b.booking_ref,
      external_reference: b.external_reference ?? null,
      date: b.booking_date,
      outcome: isCancelled ? "cancelled" : "completed",
      cancelled_at: b.cancelled_at ?? null,
      payment_references: refs.get(b.id) ?? [],
      amount_usd: total,
      amount_charge: charge,
      refund: isCancelled
        ? { percent: pct, reason_code: b.refund_reason_code ?? "operations", amount_usd: refundUsd, amount_charge: refundCharge,
            host_keeps_usd: Number(b.refund_host_keeps_usd ?? 0) }
        : null,
      net_owed_usd: netUsd,
      net_owed_charge: netCharge,
    };
  });

  return {
    object: "settlement",
    mode,
    from,
    to,
    generated_at: new Date().toISOString(),
    rows,
    totals: {
      bookings: rows.length,
      completed,
      cancelled,
      net_owed_usd: round2(owedUsd),
      net_owed_by_currency: Object.fromEntries([...owedMinor].map(([c, m]) => [c, fromMinor(m, c)])),
    },
  };
}

/** The statement as CSV (one row per booking), for the portal's export. */
export function settlementCsv(s: Awaited<ReturnType<typeof settlementStatement>>): string {
  const head = ["reference", "external_reference", "date", "outcome", "cancelled_at", "payment_references", "amount_usd",
    "charge_currency", "charge_rate", "charge_total", "refund_percent", "refund_reason_code", "refund_usd", "refund_charge",
    "host_keeps_usd", "net_owed_usd", "net_owed_charge"];
  const cell = (v: unknown) => {
    const s = v == null ? "" : String(v);
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;   // no spreadsheet formulas
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = s.rows.map((r) => [
    r.reference, r.external_reference, r.date, r.outcome, r.cancelled_at, r.payment_references.join(" "), r.amount_usd,
    r.amount_charge?.currency, r.amount_charge?.rate, r.amount_charge?.total, r.refund?.percent, r.refund?.reason_code,
    r.refund?.amount_usd, r.refund?.amount_charge?.total, r.refund?.host_keeps_usd, r.net_owed_usd, r.net_owed_charge?.total,
  ].map(cell).join(","));
  return [head.join(","), ...lines].join("\n") + "\n";
}
