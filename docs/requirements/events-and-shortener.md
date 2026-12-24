## 6. Custom Events

### 6.1 Server-Side Helper

```typescript
beacon.track(c: Context, eventType: string, properties?: Record<string, unknown>): void
```

- Reads `user_id` and `visitor_token` from the Hono context (set by middleware)
- Creates an event with the given type and properties
- Pushes to the same in-memory buffer as middleware events
- Does not block — returns immediately

### 6.2 Client-Side Batch Endpoint

```
POST /analytics/events
Content-Type: application/json
```

**Request body:**

```json
{
    "visitor_token": "a1b2c3d4e5f6",
    "events": [
        {
            "event_type": "screen_view",
            "properties": { "screen": "HomeScreen" },
            "timestamp": "2026-04-04T10:30:00Z"
        },
        {
            "event_type": "button_tap",
            "properties": { "button": "create_clip" },
            "timestamp": "2026-04-04T10:30:05Z"
        }
    ]
}
```

**Constraints:**

- Max 100 events per request
- Each event must have an `event_type` (string, max 100 chars)
- `properties` is optional, max 10KB serialized JSON per event
- `timestamp` (event time) is optional; when omitted it defaults to `received_at`. `received_at` is always set server-side at ingest and is never accepted from the client (see §4.1, Event time vs. ingest time)
- `product_id` is honored from the request body when present and valid (a non-empty trimmed string ≤100 chars), enabling a shared multi-product ingest endpoint; an absent or invalid value falls back to the host app's configured product (a present-but-invalid value is logged but never rejects the batch)
- When `productAllowlist` is configured (§10), a **present** `product_id` that is invalid-shape or not in the allowlist rejects the whole batch: `403 UNAUTHORIZED`, batch dropped, nothing stored, and the dropped event count is logged. An **absent** `product_id` is unaffected — it still falls back to the configured product (which must itself be in the allowlist). When `productAllowlist` is unset, any `product_id` is accepted (the fallback behavior above)
- `visitor_token` is an **optional, anonymous** body-level field that lets a cookie-free browser SPA carry its own pre-auth visitor handle (a SPA POSTs cross-origin, so it has no URL `_t` and no shared transport context). A valid body value (a non-empty trimmed string ≤100 chars) **wins**; the transport token minted from the URL `_t` param is the fallback; an invalid value is treated as absent and never rejects the batch (skip-not-reject, like `product_id`). The host seeds this token into the SPA bootstrap and the client holds it in memory only — no cookie, no storage
- `platform` is inferred from the `X-App-Context` header or the host app's config
- `user_id` is inferred from the auth context only; a body-level `user_id` is **not** honored on this public endpoint (a browser must not be able to assert another user's identity). Authenticated server-to-server callers asserting `user_id` are introduced separately behind a trusted bearer auth mode (see Milestone 2)

Returns `202 Accepted` with `{ "accepted": <count>, "product_id_used": <product_id> }`, where `product_id_used` is the product the batch was attributed to (the resolved body or configured fallback) so a caller can detect a mismatch. Events are buffered, not written synchronously.

Rate limited: 10 requests per minute per IP (unauthenticated) or per user ID (authenticated).

---

## 7. URL Shortener

### 7.1 Code Generation

- Character set: `[a-zA-Z0-9]` (62 characters)
- Length: 6 characters (62^6 ≈ 56.8 billion combinations)
- Generated via `crypto.randomBytes(6)` mapped to the character set
- Collision check: `INSERT ... ON CONFLICT DO NOTHING`, retry up to 3 times with new codes
- No sequential or predictable codes

### 7.2 Routes

#### `GET /short` — List short links

Admin or query bearer required; shares the query API/MCP rate limit, independently
of link creation. Only an admin GET returns the original destination. Query-token
GET and every MCP `short_links` call (including admin calls) keep only origin,
path, and `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`.
Duplicate allowed parameters survive; userinfo, fragment and other parameters
are removed from the listing. **This is not an access control:** paths stay visible, credentials in them included, and the listing includes
each link's `url`, and opening a live link reveals its full destination. Never put
a credential in a short link's destination.

Filters: `product_id` (trimmed; blank means all products), `limit` (positive integer,
default 100, capped at 1000), `cursor` (opaque; blank means first page). Invalid
paging returns 400 naming the parameter. No date filter: old and expired links
remain included. Ordering is descending millisecond `created_at`, then code.

Response: `{ "links": [...], "cursor": null, "has_more": false }`. Each link has
`code`, `url`, `destination`, `product_id`, `campaign`, `created_at`, `expires_at`,
and persisted `click_count`. Dates are ISO strings; expiry may be null. When
`has_more` is true, pass the returned cursor to the next request with the same
filters. Paging follows GET /analytics/events; `links` replaces `events`.

```sh
curl --fail -H "Authorization: Bearer $QUERY_TOKEN" 'http://localhost:8080/short?product_id=vodshorter&limit=10'
```

MCP call: `short_links` with `{"product_id":"vodshorter","limit":10}`;
pass the returned `cursor` for the next page. POST remains admin-only.

#### `POST /short` — Create a short link

Protected by the admin-only `isAdmin` check. The query token is refused.

**Request body:**

```json
{
    "destination": "https://clipcast.com/signup",
    "product_id": "clipcast",
    "campaign": {
        "utm_source": "twitter",
        "utm_medium": "social",
        "utm_campaign": "launch-2026"
    },
    "expires_at": "2026-12-31T23:59:59Z"
}
```

**Response:**

```json
{
    "code": "xK4mQ2",
    "destination": "https://clipcast.com/signup",
    "url": "https://pi.ink/xK4mQ2",
    "created_at": "2026-04-04T12:00:00Z",
    "expires_at": "2026-12-31T23:59:59Z"
}
```

`campaign` is stored as sent, except creation refuses conflicting eligible destination/saved UTM tags with 400 INVALID_PARAMETER naming `campaign`. Programmatic creation throws ShortLinkCampaignConflictError naming the conflicting key. `GET /attribution` groups by `utm_*` keys only, so other names are kept but never reported.

The short URL base domain is configurable via `shortDomain` config (e.g., `https://pi.ink`).

**Rate limit:** Default 100 link creations per hour per admin user, falling back to client IP when the host supplies no user identity (as in the deployed server). Configurable via `SHORT_LINK_CREATE_RATE_LIMIT` / `SHORT_LINK_CREATE_RATE_WINDOW_MS`.

#### `GET /:code` — Redirect

1. Look up code in `beacon_short_links`
2. If not found or expired: return `404` with a simple "Link not found" page
3. Increment `click_count` (fire-and-forget, non-blocking)
4. Log a `short_link_click` event to the event buffer with:
   - `product_id` from the short link record
   - `properties`: `{ code }` — a destination may carry a bearer credential; retrieve it by joining the event's `properties.code` to `beacon_short_links.code`.
   - `attribution`: resolved destination tags plus custom saved campaign keys (see below)
   - Standard request metadata (IP, user-agent, referrer)
5. Return `302` to the resolved destination below

The redirect must be fast. The DB lookup should use the primary key index. Event logging and click count increment are non-blocking.

### Campaign forwarding

Only the SDK's `KNOWN_PARAMS` (five UTM keys and gclid, fbclid, msclkid, dclid, ttclid, li_fat_id) are forwarded. Never forward `_bcn_` or unknown request keys. Eligible values are nonblank strings of at most 200 characters, at every source. First eligible repeated destination/request value wins.

Per key: destination, saved campaign, short request. Lower sources fill missing keys. A differing request utm_campaign becomes utm_content only if no source supplies eligible content; otherwise properties.requested_campaign retains the losing campaign on the click. Saved custom keys remain click-only; ineligible saved known tags no longer appear on the click. Click attribution contains the resolved tags the destination receives.

Creation compares eligible UTM values only; matching, complementary and ineligible saved values are accepted. Legacy conflicts still redirect with destination precedence. The cached record is never mutated.

Append encodeURIComponent-encoded key/value pairs before the first fragment without rewriting any original bytes, including repeats, order, encoding and blank values. Use no separator after trailing ? or &, otherwise & for an existing query or ? for none. With nothing to add, return the original destination. An eligible existing key gets no new duplicate. Signed destinations may reject added parameters; there is no exception for them.

SDK extraction remains first nonempty, without the eligibility limit. A malformed destination with a whitespace or oversized value before an appended eligible value can therefore yield different visit attribution from the click.

### 7.3 Caching

Short link lookups are cached in memory using an LRU cache:

| Config Key | Default | Description |
|---|---|---|
| `shortLinkCacheSize` | `10000` | Max entries in the LRU cache |
| `shortLinkCacheTTL` | `300000` (5 min) | Cache entry TTL |

Expired links are checked against the cache's stored `expires_at` value. Cache is invalidated on link update or deletion.

---

