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

**Response:**

```json
{
    "group_by": "utm_source",
    "conversion_event": "signup",
    "groups": [
        { "key": "google", "clicks": 5000, "visitors": 4000, "conversions": 600, "conversion_rate": 0.12 },
        { "key": "twitter", "clicks": 3000, "visitors": 2500, "conversions": 180, "conversion_rate": 0.06 },
        { "key": "direct", "clicks": 8000, "visitors": 7000, "conversions": 400, "conversion_rate": 0.05 }
    ],
    "filters": { "product_id": "clipcast", "after": "2026-03-01T00:00:00Z" }
}
```

`channel` grouping is a derived dimension that buckets sources into categories: `paid`, `organic`, `social`, `referral`, `direct`, `email`. Mapping is configurable via `channelMapping` config.

Attribution groups count every event carrying the grouping key as a click. `visitors` counts distinct `COALESCE(user_id, visitor_token)`; events with neither identity add clicks only. Conversions count distinct identified users in the group who fired the conversion event in the product/time scope, even when that event has no attribution. `conversion_rate` remains conversions divided by clicks.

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

GET /analytics/attribution?group_by=utm_campaign&interval=week accepts day, week or
month. MCP: call attribution with {"group_by":"utm_campaign","interval":"week"}.
GET /analytics/schema exposes attribution_intervals. Without interval the existing
click/conversion report is unchanged. interval cannot accompany conversion_event.

Split results contain group_by, interval, periods, excluded_page_events and filters.
A period is {"start":"2026-12-21T00:00:00.000Z","visitors":2,"groups":[
{"key":"spring","page_views":1,"visitors":1},{"key":null,"page_views":2,"visitors":1}]}.
Periods begin at UTC midnight (Monday for weeks), ordered oldest first; empty
periods are absent. Only named page_view/path and screen_view/screen events count.
Conversions and short-link clicks do not count. Identity is COALESCE(user_id,
visitor_token); pages without either identity count only in excluded_page_events.
A visitor counts once per grouped key per period, and under null only when none
of their selected pages carries that key. Tagged page_views counts only pages
carrying the key; null page_views counts all pages of those untagged visitors.
Period visitors is distinct across all groups, before truncation. Each period
keeps 100 tagged groups by visitors descending then key, plus a populated null
group. Channel uses the configured source categories, other for unmapped tagged
sources, and null for visitors with no source. Product, platform, user and time
filters apply before determining cohorts; after is inclusive and before exclusive.
