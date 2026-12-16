// Pesapal v3 helpers. Secrets: PESAPAL_CONSUMER_KEY, PESAPAL_CONSUMER_SECRET,
// PESAPAL_BASE_URL (live: https://pay.pesapal.com/v3, sandbox: https://cybqa.pesapal.com/pesapalv3),
// PESAPAL_IPN_ID (optional: the registered notification id; registered once and reused if missing).
// The merchant token never leaves the server.
const BASE = Deno.env.get("PESAPAL_BASE_URL") || "https://cybqa.pesapal.com/pesapalv3";
const KEY = Deno.env.get("PESAPAL_CONSUMER_KEY") || "";
const SECRET = Deno.env.get("PESAPAL_CONSUMER_SECRET") || "";

let cachedToken: { token: string; expires: number } | null = null;
let cachedIpnId: string | null = Deno.env.get("PESAPAL_IPN_ID") || null;

export const PESAPAL_BASE = BASE;
export function pesapalConfigured(): boolean {
  return !!(KEY && SECRET);
}

export async function pesapalToken(): Promise<string> {
  if (cachedToken && cachedToken.expires > Date.now() + 30_000) return cachedToken.token;
  const res = await fetch(`${BASE}/api/Auth/RequestToken`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ consumer_key: KEY, consumer_secret: SECRET }),
  });
  if (!res.ok) throw new Error(`Pesapal auth failed: ${res.status}`);
  const data = await res.json();
  if (!data?.token) throw new Error("Pesapal auth returned no token");
  // Pesapal tokens last 5 minutes; keep ours for 4.
  cachedToken = { token: data.token, expires: Date.now() + 4 * 60_000 };
  return data.token;
}

export async function pesapalIpnId(): Promise<string> {
  if (cachedIpnId) return cachedIpnId;
  const token = await pesapalToken();
  const url = `${Deno.env.get("SUPABASE_URL")}/functions/v1/pesapal-ipn`;
  // Reuse an existing registration for our URL before making a new one.
  const list = await fetch(`${BASE}/api/URLSetup/GetIpnList`, {
    headers: { "Accept": "application/json", "Authorization": `Bearer ${token}` },
  });
  if (list.ok) {
    const items = await list.json().catch(() => []);
    const found = Array.isArray(items) ? items.find((i: { url?: string }) => i?.url === url) : null;
    if (found?.ipn_id) return (cachedIpnId = found.ipn_id);
  }
  const res = await fetch(`${BASE}/api/URLSetup/RegisterIPN`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "Authorization": `Bearer ${token}` },
    body: JSON.stringify({ url, ipn_notification_type: "POST" }),
  });
  if (!res.ok) throw new Error(`IPN registration failed: ${res.status}`);
  const data = await res.json();
  return (cachedIpnId = data.ipn_id);
}

export async function pesapalStatus(orderTrackingId: string): Promise<{
  status: "completed" | "failed" | "invalid" | "pending";
  amount: number | null;
  currency: string | null;
  method: string | null;
  account: string | null;
  merchantReference: string | null;
}> {
  const token = await pesapalToken();
  const res = await fetch(
    `${BASE}/api/Transactions/GetTransactionStatus?orderTrackingId=${encodeURIComponent(orderTrackingId)}`,
    { headers: { "Accept": "application/json", "Authorization": `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`Pesapal status check failed: ${res.status}`);
  const d = await res.json();
  const map: Record<string, "completed" | "failed" | "invalid" | "pending"> = {
    Completed: "completed", Failed: "failed", Invalid: "invalid", Reversed: "failed",
  };
  return {
    status: map[d?.payment_status_description] || "pending",
    amount: d?.amount != null ? Number(d.amount) : null,
    currency: d?.currency ?? null,
    method: d?.payment_method ?? null,
    account: d?.payment_account ?? null,
    merchantReference: d?.merchant_reference ?? null,
  };
}
