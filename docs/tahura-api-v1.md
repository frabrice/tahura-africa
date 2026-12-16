# Tahura API v1 — integration guide

For Kivu Ride's developers. This is how the Kivu Ride app shows Tahura experiences, stays, itineraries and attractions, books them, and tells Tahura when the traveler has paid.

**Who holds the money:** Kivu Ride sells the booking and collects the traveler's money in the Kivu Ride app. You then call `mark-paid`. Tahura confirms the booking, pays the host or attraction from its own payout ledger, and settles with Kivu Ride. Tahura never charges the traveler for a booking made through the API.

---

## 1. The flow in one picture

```
Kivu Ride app                         Tahura API
──────────────                        ──────────
browse  ───────────────────────────▶  GET  /v1/listings
pick a date  ──────────────────────▶  GET  /v1/listings/{id}/availability
show the price  ───────────────────▶  POST /v1/quotes
traveler taps "Book"  ─────────────▶  POST /v1/bookings          → status pending, held for 10 minutes
traveler pays in Kivu Ride  ───────▶  POST /v1/bookings/{id}/mark-paid → status confirmed, paid
                       ◀───────────   webhook booking.paid
later changes  ────────────────────▶  PATCH /v1/bookings/{id}  (move the date)
                                      POST  /v1/bookings/{id}/cancel
                       ◀───────────   webhooks booking.updated / booking.cancelled / booking.expired
```

If `mark-paid` does not arrive within **10 minutes**, the hold ends. The booking becomes `cancelled`, a `booking.expired` webhook is sent, and the places go back on sale. To hold the places again, make a new booking.

---

## 2. Base URL, keys and the sandbox

```
https://htzhwvthtcqudnxbsozd.supabase.co/functions/v1/api-v1/v1/...
```

Every request sends an API key:

```
Authorization: Bearer tah_test_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
```

| Key starts with | Mode | What it touches |
|---|---|---|
| `tah_test_` | **Sandbox** | Real listings and real prices, but bookings go into a separate test table. Nothing reaches a host, an attraction, a payout or a report. Booking references look like `TEST-4655A360`. |
| `tah_live_` | **Live** | Real bookings that hosts and attractions see and Tahura pays out. |

Keys are made and revoked on the **Tahura developer portal** in Kivu Daily (IT & Product → Tahura developer portal; it needs an IT login and the portal code). A key is shown **once**, when it is made, so store it in your server's secrets. Never put a key in the mobile app: the app calls your server, and your server calls Tahura.

The API is server-to-server: it sends no CORS headers, so browsers cannot call it.

---

## 3. Conventions

- **JSON in and out.** Send `Content-Type: application/json`.
- **Money:** amounts are in **USD**, the currency Tahura prices in. A quote also gives the RWF total at Tahura's current rate (`amount_rwf`). Kivu Ride can collect in USD or RWF.
- **Dates** are `YYYY-MM-DD`, in Kigali time.
- **Ids** are UUIDs.
- **Pages:** list endpoints take `limit` (1–100, default 20) and `offset`, and return `total` and `has_more`.

### Errors

Every error has the same shape and an HTTP status:

```json
{ "error": { "code": "validation_error", "message": "Some fields are missing or not valid",
             "details": { "guests": "required, a whole number from 1 to 50" } } }
```

| Status | `code` | Meaning |
|---|---|---|
| 400 | `validation_error`, `invalid_json`, `idempotency_key_required` | Fix the request |
| 401 | `unauthorized` | Missing, wrong or revoked key |
| 404 | `not_found` | Unknown endpoint, listing or booking (or not yours) |
| 409 | `not_available` | The date is full, closed or the host is off. `details.reason` says why |
| 409 | `duplicate_external_reference` | You already made a booking with this `external_reference` |
| 409 | `booking_cancelled`, `booking_completed`, `not_changeable` | The booking cannot do that now |
| 409 | `request_in_progress` | The first request with this Idempotency-Key is still running |
| 422 | `amount_mismatch` | `mark-paid` amount is less than the booking costs |
| 422 | `idempotency_mismatch` | The same Idempotency-Key was used with a different body |
| 429 | `rate_limited` | Slow down. See `Retry-After` |
| 500 | `server_error` | Our fault. Retry with the **same** Idempotency-Key |

`details.reason` on `not_available` is one of: `fully_booked`, `host_day_off`, `host_not_working_that_day`, `host_unavailable`, `closed_that_day`, `guide_not_working_that_day`, `in_the_past`.

### Idempotency (safe retries)

`POST /v1/bookings`, `POST …/mark-paid` and `POST …/cancel` **require** an `Idempotency-Key` header: 8–100 characters, for example a UUID you generate per action.

```
Idempotency-Key: 7f9c2b1e-3a52-4c1a-9a0e-2f4b6d8e1c33
```

If the network drops, send the same request again with the same key. You get the first answer back (with header `Idempotent-Replay: true`) and nothing happens twice. Keys are kept for 7 days.

### Rate limits

- 120 requests a minute per key;
- 300 a minute per IP address.

Above that you get `429` with `Retry-After: 60`.

---

## 4. Endpoints

### `GET /v1/ping`

Checks your key. Returns `{ "ok": true, "partner": "Kivu Ride", "mode": "test", "time": "…" }`.

### `GET /v1/listings`

Query: `type` = `all` (default), `experience`, `homestay`, `itinerary` or `attraction`; `q` = search words; `limit`; `offset`.

```json
{
  "object": "list", "total": 178, "limit": 20, "offset": 0, "has_more": true,
  "data": [{
    "id": "0b7c…", "object": "listing", "type": "experience",
    "title": "Akagera Community Beekeeping Experience",
    "description": "…", "location": { "…": "…" }, "images": ["https://…"],
    "tags": ["nature"], "whats_included": ["…"], "what_to_bring": ["…"],
    "duration_days": 1, "group_size": { "min": 1, "max": 8 },
    "price": { "currency": "USD", "base_price": 18, "per": "person" },
    "host": { "id": "…", "name": "…", "photo": "https://…" },
    "image_credit": null
  }]
}
```

An attraction (museum, park, monument) looks a little different. It has:

- `price.entry_fee`;
- `opening` (opens, closes, closed_days, visiting_hours);
- `daily_capacity`;
- on the single-listing endpoint, its `programs` and `guides`.

Show `image_credit` under an image when it is set.

### `GET /v1/listings/{id}`

One listing. For an attraction it also returns `programs` (each with `price_per_person`) and `guides`; pass their ids when you quote or book.

### `GET /v1/listings/{id}/availability?from=2027-01-05&to=2027-01-31&guests=2`

Up to 62 days at a time. `from` defaults to today, and `to` to 30 days later.

```json
{ "object": "availability", "listing_id": "…", "guests": 2,
  "dates": [ { "date": "2027-01-05", "available": true },
             { "date": "2027-01-06", "available": false, "reason": "host_day_off" } ] }
```

### `POST /v1/quotes`

Prices a booking without holding anything. It uses the same rules as the Tahura website.

```json
{ "listing_id": "…", "date": "2027-01-05", "guests": 2,
  "program_ids": ["…"],   // attractions only, optional
  "guide_id": "…"          // attractions only, optional
}
```

```json
{
  "object": "quote", "listing_id": "…", "type": "experience", "date": "2027-01-05", "guests": 2,
  "duration_days": null, "available": true,
  "amount": { "currency": "USD", "subtotal": 36, "service_fee": 3, "total": 39,
              "lines": [ { "label": "Akagera Community Beekeeping Experience × 2", "amount": 36 },
                         { "label": "Service fee", "amount": 3 } ] },
  "amount_rwf": { "currency": "RWF", "rate": 1300, "total": 50700 },
  "ride": null
}
```

Show `amount.lines` to the traveler. Rides to and from the activity are Kivu Ride's own bookings and are priced by Kivu Ride, so `ride` is always null.

### `POST /v1/bookings` — hold the places

Needs an `Idempotency-Key`.

```json
{
  "listing_id": "…", "date": "2027-01-05", "guests": 2,
  "program_ids": [], "guide_id": null,
  "traveler": { "name": "Aline Uwase", "email": "aline@example.com", "phone": "+250788000000" },
  "special_requests": "Vegetarian lunch",
  "external_reference": "KR-ORDER-88213"
}
```

- `external_reference` is **your** order id. It is optional but recommended: it must be unique per partner, and you can search by it.
- Tahura prices the booking itself. You cannot send a price.

`201 Created` returns a booking:

```json
{
  "id": "5d1e…", "object": "booking", "mode": "live",
  "reference": "BK-1000001", "external_reference": "KR-ORDER-88213",
  "type": "experience", "listing_id": "…", "title": "…",
  "date": "2027-01-05", "duration_days": null, "guests": 2,
  "status": "pending", "payment_status": "pending",
  "hold_expires_at": "2027-01-02T09:40:00Z",
  "amount": { "currency": "USD", "subtotal": 36, "service_fee": 3, "total": 39 },
  "cancellation_reason": null, "created_at": "…", "updated_at": "…"
}
```

If the date filled up since your quote, you get `409 not_available`.

### `POST /v1/bookings/{id}/mark-paid` — the traveler paid Kivu Ride

Needs an `Idempotency-Key`.

```json
{ "payment_reference": "KRPAY-55120", "amount": 50700, "currency": "RWF" }
```

- `currency` is `USD` or `RWF`. RWF is checked against the booking's USD total × Tahura's rate (the quote's `amount_rwf`).
- An amount below the price gives `422 amount_mismatch` with `details.expected`. Paying more is accepted.
- Calling it again for a paid booking returns the booking unchanged. The same `payment_reference` is never counted twice.
- If the hold already ended, you get `409 booking_cancelled`. Refund the traveler, or make a new booking.

It returns the booking with `status: "confirmed"` and `payment_status: "paid"`.

### `GET /v1/bookings/{id}` and `GET /v1/bookings`

The list endpoint takes `status`, `external_reference`, `limit` and `offset`, and returns only your own bookings.

Booking `status` is one of:

- `pending`: held and not paid yet;
- `confirmed`: paid;
- `completed`: the day has passed;
- `cancelled`.

`payment_status` is `pending`, `paid` or `failed`.

### `PATCH /v1/bookings/{id}` — move the date

```json
{ "date": "2027-01-12" }
```

Only for `pending` or `confirmed` bookings, and only to a date that is available. The price does not change.

### `POST /v1/bookings/{id}/cancel`

Needs an `Idempotency-Key`. The body is optional: `{ "reason": "Traveler changed plans" }`.

The response is the booking, plus `refund_due: true` if it had been paid. **Kivu Ride refunds the traveler** under its own policy, and Tahura reverses the payout to the host. A completed booking cannot be cancelled.

---

## 5. Webhooks

Tahura posts events to your HTTPS address when a booking changes, wherever the change came from: the API, Tahura Operations, or a hold running out. Add your address on the developer portal, once for sandbox and once for live. You get a **signing secret** (`whsec_…`), shown once.

| Event | When |
|---|---|
| `booking.created` | A booking was made |
| `booking.paid` | It was paid (with `mark-paid`) |
| `booking.updated` | It was confirmed or completed, or its date or guests changed |
| `booking.cancelled` | It was cancelled (by you or by Tahura Operations) |
| `booking.expired` | It was not paid within 10 minutes |

Paying a booking sends both `booking.paid` and `booking.updated`, because the status moves to `confirmed` at the same time.

```
POST https://your-server.example/tahura/webhooks
Content-Type: application/json
Tahura-Event: booking.paid
Tahura-Event-Id: 1c8f…
Tahura-Signature: t=1767347400,v1=5f2a…
```
```json
{ "id": "1c8f…", "type": "booking.paid", "created_at": "…", "data": { "…the booking, as above…": "" } }
```

**Answer with any 2xx within 8 seconds.** Otherwise Tahura retries after 1, 5, 15, 60, 180 and 720 minutes, then gives up. The portal shows every delivery and its result.

Events can arrive more than once and out of order:

- use `id` to skip ones you have seen;
- use `data.updated_at`, or fetch the booking, to know its latest state.

### Checking the signature

`v1` is the hex HMAC-SHA256 of `"<t>.<raw body>"`, keyed with your signing secret. Reject the event if:

- the signature does not match;
- `t` is more than 5 minutes old.

```js
// Node / Express — use the RAW body, not re-serialised JSON.
import crypto from 'node:crypto';

app.post('/tahura/webhooks', express.raw({ type: 'application/json' }), (req, res) => {
  const header = req.get('Tahura-Signature') || '';
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const expected = crypto.createHmac('sha256', process.env.TAHURA_WEBHOOK_SECRET)
    .update(`${parts.t}.${req.body}`).digest('hex');
  const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) < 300;
  const ok = parts.v1 && expected.length === parts.v1.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
  if (!ok || !fresh) return res.sendStatus(400);
  const event = JSON.parse(req.body);
  // … store event.id, update your order from event.data …
  res.sendStatus(200);
});
```

The portal's **Send test** button posts a `ping` event, signed the same way.

---

## 6. A full example

```bash
KEY=tah_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
API=https://htzhwvthtcqudnxbsozd.supabase.co/functions/v1/api-v1

curl -s "$API/v1/listings?type=experience&limit=5" -H "Authorization: Bearer $KEY"

curl -s -X POST "$API/v1/quotes" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"listing_id":"LISTING_ID","date":"2027-01-05","guests":2}'

curl -s -X POST "$API/v1/bookings" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"listing_id":"LISTING_ID","date":"2027-01-05","guests":2,
       "traveler":{"name":"Test Traveler","email":"test@example.com"},"external_reference":"KR-TEST-1"}'

curl -s -X POST "$API/v1/bookings/BOOKING_ID/mark-paid" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -H "Idempotency-Key: $(uuidgen)" \
  -d '{"payment_reference":"KRPAY-TEST-1","amount":50700,"currency":"RWF"}'
```

---

## 7. Before going live

Do all of this with a **test** key:

1. List, quote and book an experience, a homestay and an attraction (with a program).
2. Mark one paid in USD and one in RWF. Send one with too little money and check you get `amount_mismatch`.
3. Let a hold run out, and check you get `booking.expired`.
4. Move a date. Cancel a paid booking and check `refund_due`.
5. Retry each POST with the same Idempotency-Key and check nothing happens twice.
6. Receive every webhook, check the signature, and handle a repeat.
7. Show errors to the traveler in plain words, especially `not_available`.

Then ask Tahura Administration for a **live** key. Revoke any key that leaks, on the portal, and make a new one.

## 8. Help

Write to Tahura Administration. Include the booking `reference`, your `external_reference`, and the time of the request. Every call is logged with its status, so we can find it.
