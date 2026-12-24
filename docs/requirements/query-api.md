## 5. Query API

### 5.1 Authentication

All six read endpoints accept the host's `isAdmin(c)` predicate or the optional
`queryToken` bearer (`QUERY_TOKEN` in the deployed host). The query token reads every
product in its deployment and shares the existing query limiter. Unset or empty
disables it. Other bearers receive `403`. The host rejects a nonempty QUERY_TOKEN
equal to ADMIN_TOKEN or TRUSTED_INGEST_TOKEN at startup without printing values.

The query token is refused for erasure, identify, short-link creation and dashboard.
Those routes retain their existing admin/trusted-ingest authorization.

### 5.2 Rate Limiting

Query API endpoints are rate limited per authenticated user:

| Config Key | Default | Description |
|---|---|---|
| `queryRateLimit` | `60` | Max requests per minute per user |

Implemented via a simple in-memory sliding window counter keyed by user ID. Returns `429` with `Retry-After` header when exceeded.

### 5.3 Common Query Parameters

These parameters are accepted by all query endpoints (except `/schema`):

| Parameter | Type | Default | Description |
|---|---|---|---|
| `product_id` | `string` | all products | Filter to a specific product |
| `after` | `ISO 8601 string` | 30 days ago | Start of time range (inclusive) |
| `before` | `ISO 8601 string` | now | End of time range (exclusive) |
| `platform` | `string` | all | Filter by platform: `web`, `ios`, `android` |
| `user_id` | `string` | all | Filter to a specific user |

### 5.4 Endpoints

#### `GET /analytics/schema`

No query parameters. Returns the full data model for agent introspection.

**Response:**

```json
{
    "products": ["clipcast", "divine-ruin", "simplyhuman"],
    "event_types": [
        {
            "product_id": "clipcast",
            "event_type": "request",
            "first_seen": "2026-03-01T00:00:00Z",
            "last_seen": "2026-04-04T12:00:00Z",
            "count": 148230
        }
    ],
    "platforms": ["web", "ios", "android"],
    "aggregate_group_by": ["product_id", "event_type", "platform", "user_id", "visitor_token", "day", "hour", "week", "month", "page"],
    "dimensions": ["product_id", "event_type", "platform", "user_id", "visitor_token"],
    "property_keys": {
        "clipcast": {
            "clip_created": ["clipId", "duration"],
            "request": ["path", "method", "status"]
        }
    },
    "time_range": {
        "earliest": "2026-03-01T00:00:00Z",
        "latest": "2026-04-04T12:00:00Z"
    },
    "endpoints": {
        "events": { "method": "GET", "path": "/analytics/events", "description": "Filtered event stream with pagination" },
        "aggregate": { "method": "GET", "path": "/analytics/aggregate", "description": "Counts and uniques grouped by dimension" },
        "funnel": { "method": "GET", "path": "/analytics/funnel", "description": "Conversion rates through event sequences" },
        "journeys": { "method": "GET", "path": "/analytics/journeys", "description": "Page paths, entries, exits and visitor journeys" },
        "attribution": { "method": "GET", "path": "/analytics/attribution", "description": "Campaign and source performance" }
    }
}
```

The `property_keys` field is derived from a periodic scan of `DISTINCT` keys in the `properties` JSONB column, cached in memory and refreshed every 10 minutes. This avoids full-table scans on every schema request.

#### `GET /analytics/events`

Returns a paginated event stream.

**Additional parameters:**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `event_type` | `string` | all | Filter by event type |
| `limit` | `integer` | `100` | Max events returned (max `1000`) |
| `cursor` | `string` | none | Opaque pagination cursor (base64-encoded `event_id`) |

**Response:**

```json
{
    "events": [
        {
            "event_id": "550e8400-e29b-41d4-a716-446655440000",
            "product_id": "clipcast",
            "timestamp": "2026-04-04T10:30:00Z",
            "event_type": "clip_created",
            "user_id": "user_abc",
            "visitor_token": null,
            "platform": "web",
            "properties": { "clipId": "clip_123", "duration": 45 },
            "context": { "ip_hash": "a1b2c3", "user_agent": "Mozilla/5.0...", "referrer": "https://google.com" },
            "attribution": { "utm_source": "google", "utm_medium": "cpc" }
        }
    ],
    "cursor": "eyJpZCI6IjU1MGU4NDAw...",
    "has_more": true
}
```

Cursor-based pagination using `event_id`. Events are returned in reverse chronological order (newest first).

#### `GET /analytics/aggregate`

**Additional parameters:**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `event_type` | `string` | all | Filter by event type |
| `metric` | `string` | `count` | `count`, `unique_users`, `unique_visitors` |
| `group_by` | `string` | none | Dimension to group by (see §5.3 common dims + `day`, `hour`, `week`, `month`, `page`) |

**Response (ungrouped):**

```json
{
    "metric": "count",
    "value": 14823,
    "filters": { "product_id": "clipcast", "after": "2026-03-01T00:00:00Z" }
}
```

**Response (grouped):**

```json
{
    "metric": "unique_users",
    "group_by": "day",
    "groups": [
        { "key": "2026-04-01", "value": 342 },
        { "key": "2026-04-02", "value": 401 },
        { "key": "2026-04-03", "value": 389 }
    ],
    "filters": { "product_id": "clipcast", "after": "2026-04-01T00:00:00Z" }
}
```

Time-based groupings (`day`, `hour`, `week`, `month`) use `date_trunc` in Postgres. Dimension groupings return the top 100 groups by value, descending.

For `group_by=page`, keys are `properties.screen` on `screen_view` and
`properties.path` on `page_view`. Other event types and missing or empty page
names are excluded. Groups rank by the requested metric (top 100, key breaks ties).
Only page groups also carry numeric `unique_visitors`, computed in the same query
for every metric using distinct `COALESCE(user_id, visitor_token)`; absent identities
do not count as visitors.

#### `GET /analytics/funnel`

**Additional parameters:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `steps` | `string` | yes | Comma-separated event types in order (e.g., `request,signup,clip_created`) |
| `window` | `integer` | no | Max seconds between first and last step. Default `86400` (24h). |

**Response:**

```json
{
    "steps": [
        { "event_type": "request", "count": 10000, "conversion_rate": 1.0 },
        { "event_type": "signup", "count": 1200, "conversion_rate": 0.12 },
        { "event_type": "clip_created", "count": 450, "conversion_rate": 0.375 }
    ],
    "overall_conversion": 0.045,
    "window_seconds": 86400,
    "filters": { "product_id": "clipcast", "after": "2026-03-01T00:00:00Z" }
}
```

Funnel logic: for each user (or visitor_token if unauthenticated), check if they completed step N before step N+1 within the time window. Users who didn't complete a step are excluded from subsequent steps. `conversion_rate` is relative to the previous step (except step 1, which is always `1.0`). `overall_conversion` is last step count / first step count.

#### `GET /analytics/attribution`

**Additional parameters:**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `group_by` | `string` | `utm_source` | Attribution dimension: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, or `channel` |
| `conversion_event` | `string` | `signup` | Event type that counts as a conversion |
| `utm_campaign` | `string` | none | Report one campaign only, split by `group_by`; see below |

**Response:**

```json
{
    "group_by": "utm_source",
    "conversion_event": "signup",
    "unattributed_conversions": 20,
    "groups": [
        { "key": "google", "clicks": 5000, "visitors": 4000, "conversions": 600, "later_conversions": 100, "conversion_rate": 0.15 },
        { "key": "twitter", "clicks": 3000, "visitors": 2500, "conversions": 180, "later_conversions": 200, "conversion_rate": 0.08 },
        { "key": "direct", "clicks": 8000, "visitors": 7000, "conversions": 400, "later_conversions": 50, "conversion_rate": 0.07 }
    ],
    "filters": { "product_id": "clipcast", "after": "2026-03-01T00:00:00Z" }
}
```

`channel` grouping is a derived dimension that buckets sources into categories: `paid`, `organic`, `social`, `referral`, `direct`, `email`. Mapping is configurable via `channelMapping` config.

Attribution counts any event carrying the grouping key as a click. Persons are accounts when known, otherwise visitor tokens, with separate namespaces. Any stored event carrying both links a token to an account across products, without requiring /identify. Token-only events belong to the earliest linked account (timestamp, event_id); explicit user_id always wins, so accounts never merge. Events with neither identity add clicks only.

A person converts once per conversion_event, at their first such event in retained history within product scope. Only first conversions in [after, before) count. `conversions` credits the earliest touch at or before that conversion, including the conversion's own key. `later_conversions` counts each different key touched subsequently before or at conversion once per person. Channel categories are derived before assigning credit. Touches after conversion receive neither count. `unattributed_conversions` counts converters with no touch. Without platform filtering, summed first credit plus unattributed equals all converters. Historical credited groups appear even with clicks, visitors and rate zero.

`visitors` counts distinct persons touching that group in range. `conversion_rate` is the share of those visitors whose first conversion is at or after their first selected in-range touch and before before, independent of first credit. Repeated clicks do not inflate the denominator; rates never exceed one.

A touch's time for credit is the earlier of `timestamp` and `received_at`, then `timestamp`, then event_id, because views carry the device's clock and server events the server's. The conversion is capped at its receipt in the same way when the two are compared. A touch up to two minutes after the conversion still counts as before it, which covers batches delivered out of order; the rate uses the same rule. A different campaign touched within those two minutes therefore also counts. `/funnel` has no such allowance.

Sign-up credit is in effect the campaign of the sign-up visit: a visitor token lasts one visit and Beacon stores no identifier on the device. `RETENTION_DAYS` pruning can remove links, touches or conversions and so move credit. Campaigns captured by the server middleware become touches only when identify copies them to an event, so such a visitor who converts unidentified is unattributed. Views sent through `POST /events` with UTM properties are touches at once.

product_id scopes touches and conversions, while token links remain global. user_id selects the resolved account person, including token-only rows. platform selects activity and narrows credit after assignment: first credit survives only when its establishing touch matches; later credit survives when any qualifying later touch of that key matches. It never moves credit or filters conversions or unattributed counts.

With optional `utm_campaign`, credit is decided exactly as for unfiltered `group_by=utm_campaign`, then that campaign's row is split by the requested dimension. First credit uses the establishing touch's group value; later credit uses the first later touch of that campaign (on the selected platform, when supplied). Missing group keys, including channel without source, form a null group that can carry credit. Both credit columns sum to the campaign's unfiltered row. Activity, visitors and rate include only matching campaign touches; a visitor may appear in several groups. The rate retains the first-conversion cutoff. Product, user and platform scopes retain their usual semantics. Blank is absent; nonblank values are preserved exactly and echoed in `filters.utm_campaign`. Unknown campaigns return empty groups or periods. Filtered reports omit `unattributed_conversions`, including within periods.

#### `GET /analytics/journeys`

Requires the read credential. Common product, time and platform filters apply before
sessionization, cutting journeys at window edges. Uses the same page definition as
`aggregate?group_by=page`: nonempty `page_view.properties.path` or
`screen_view.properties.screen`. Other events do not extend a journey. Consecutive
pages (including reloads) belong together within one product and
`COALESCE(user_id, visitor_token)` until a gap strictly greater than 30 minutes.
`POST /identify` backfills earlier events: the trail across login becomes one
journey after identify, and stays separate if identify has not run.

Optional `utm_campaign` keeps complete journeys with any matching page attribution;
optional `user_id` and `visitor_token` select journeys with matching pages (both
must match when supplied). Blank filters are absent.

Returns `paths: [{pages: string[], journeys: number}]`, `entries` and `exits`
(each `[{page, journeys}]`), `total_journeys`, `excluded_page_events`, and `filters`.
The three rankings return the top 100, descending by count with lexical ties;
`total_journeys` counts all selected journeys. Unidentified valid pages are excluded
and counted in the common scope, narrowed by campaign; under identity filters the
exclusion count is zero. Filters echo the resolved start, product and supplied
identity/campaign filters.

Only an identity filter adds `journeys: [{product_id, pages: [{page, timestamp}]}]`,
ordered by product, start timestamp and first event ID. Pages order by timestamp
then event ID. No identity, IP hash, user agent or context appears in journey detail.
The MCP `journeys` tool accepts the same filters and returns the same JSON.

### 5.5 Error Format

All error responses follow this shape:

```json
{
    "error": {
        "code": "INVALID_PARAMETER",
        "message": "Parameter 'group_by' must be one of: product_id, event_type, platform, user_id, visitor_token, day, hour, week, month, page",
        "parameter": "group_by"
    }
}
```

Error codes: `INVALID_PARAMETER`, `MISSING_PARAMETER`, `RATE_LIMITED`, `UNAUTHORIZED`, `INTERNAL_ERROR`.

HTTP status codes: `400` for invalid/missing params, `403` for unauthorized, `429` for rate limited, `500` for internal errors.

---

### Attribution by period

GET /analytics/attribution?group_by=utm_campaign&interval=week&conversion_event=signup accepts day, week or month; conversion_event defaults to signup. MCP accepts the same arguments. GET /analytics/schema exposes attribution_intervals.

Split results contain group_by, interval, conversion_event, periods, excluded_page_events and filters. A period is:

```json
{"start":"2026-12-21T00:00:00.000Z","visitors":2,"unattributed_conversions":1,"groups":[
{"key":"spring","page_views":1,"visitors":1,"conversions":1,"later_conversions":0},
{"key":null,"page_views":2,"visitors":1,"conversions":0,"later_conversions":0}]}
```

Periods begin at UTC midnight (Monday for weeks), ordered oldest first. First and later credit use the total report's rule above and belong to the period of conversion, even when the touch is older. A conversion-only period appears with visitors zero. Empty periods are absent. There is no period rate.

Only named page_view/path and screen_view/screen events count toward page views and page visitors. Conversions and short-link clicks do not add page counts. Page visitors use the same resolved persons as credit. Pages without an identity count only in excluded_page_events. Without a campaign filter, a visitor counts once per grouped key per period and under null only when none of their selected pages carries a key. Tagged page_views counts pages carrying the key; null page_views counts all pages of those untagged visitors. Without a campaign filter, null carries zero conversions and later_conversions; unattributed is reported once per period.

Period visitors is distinct across all page groups before truncation. Keep the top 100 tagged page groups by visitors descending then key, every credited group, and a populated null group. Credit-only groups follow page groups with visitors zero. Channel uses configured source categories, other for unmapped tagged sources, and null for pages without a source. Page cohorts apply product, platform, user and time filters before grouping; credit filters follow the total contract above. after is inclusive, before exclusive.

With a campaign filter, every matching page contributes to its group, including null pages for people who also have named placements. Period credit still belongs to the conversion period; null page and credit rows merge. Unattributed-only periods are absent.
