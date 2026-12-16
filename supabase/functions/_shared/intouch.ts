// InTouch (IntouchPay) settings, from Supabase secrets:
//   INTOUCH_USERNAME, INTOUCH_ACCOUNT_NO, INTOUCH_PARTNER_PASSWORD, INTOUCH_BASE_URL (optional)
export const INTOUCH = {
  username: Deno.env.get("INTOUCH_USERNAME") || "",
  accountNo: Deno.env.get("INTOUCH_ACCOUNT_NO") || "",
  partnerPassword: Deno.env.get("INTOUCH_PARTNER_PASSWORD") || "",
  baseUrl: Deno.env.get("INTOUCH_BASE_URL") || "https://www.intouchpay.co.rw/api",
};

export function intouchConfigured(): boolean {
  return !!(INTOUCH.username && INTOUCH.accountNo && INTOUCH.partnerPassword);
}

/** yyyymmddhhmmss in UTC */
export function intouchTimestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export async function intouchPassword(timestamp: string): Promise<string> {
  const data = new TextEncoder().encode(INTOUCH.username + INTOUCH.accountNo + INTOUCH.partnerPassword + timestamp);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type IntouchOutcome = "success" | "failed" | "pending" | "unknown";

/**
 * Asks InTouch itself what happened to a payment (server to server), so a
 * callback is never trusted on its own word.
 */
export async function intouchStatus(requestTransactionId: string, transactionId?: string | null):
  Promise<{ outcome: IntouchOutcome; transactionId: string | null }> {
  const timestamp = intouchTimestamp();
  const res = await fetch(`${INTOUCH.baseUrl}/gettransactionstatus/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({
      username: INTOUCH.username,
      timestamp,
      password: await intouchPassword(timestamp),
      requesttransactionid: requestTransactionId,
      ...(transactionId ? { transactionid: transactionId } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  const code = String(data?.responsecode ?? "");
  const text = String(data?.status ?? data?.message ?? "");
  const txId = data?.transactionid ? String(data.transactionid) : (transactionId ?? null);
  if (!res.ok) return { outcome: "unknown", transactionId: txId };
  if (code === "01" || /^success/i.test(text)) return { outcome: "success", transactionId: txId };
  if (code === "1000" || /pending/i.test(text)) return { outcome: "pending", transactionId: txId };
  if (/fail|declin|cancel|insufficient|invalid|expired/i.test(text)) return { outcome: "failed", transactionId: txId };
  return { outcome: "unknown", transactionId: txId };
}
