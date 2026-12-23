# Agent access

How to let an agent query Beacon without giving it the admin token.

## Read credential

Generate an independent optional query secret with `openssl rand -hex 32` and set
`QUERY_TOKEN` in the server environment. Give agents only that credential in their
agent environment. It reads every product in the deployment; per-product isolation
is not provided. It cannot erase events, identify visitors, create short links or
open the dashboard. These routes keep their existing admin/trusted-ingest rules.

With the server running locally and QUERY_TOKEN exported in the agent shell:

```sh
curl --fail -H "Authorization: Bearer $QUERY_TOKEN" http://localhost:8080/analytics/schema
```

The GET routes `/schema`, `/events`, `/aggregate`, `/funnel`, `/attribution` and `/journeys` accept
the query token and share the existing query limiter. MCP is served at `/analytics/mcp` with the same read gate and query limiter.

## Claude Code over MCP

Set `BEACON_QUERY_TOKEN` in the environment before starting Claude Code, then run
this in the product's repository:

```sh
claude mcp add --transport http --scope local beacon https://beacon.vodshorter.com/analytics/mcp --header 'Authorization: Bearer ${BEACON_QUERY_TOKEN}'
claude mcp list
```

For a local server use `http://localhost:8080/analytics/mcp`. Keep the single quotes:
Claude Code then stores the variable reference, not the token. For Cordelia, use its
own server's URL. Each deployment serves every product in its own database; its query token reads all of them. OAuth is not supported.

The six tools are `schema`, `aggregate`, `funnel`, `attribution`, `journeys`, and `short_links`; they return
the matching GET endpoint JSON. Attribution covers view-event UTM properties and short-link clicks, reporting clicks, distinct visitors and identified conversions.
There is no raw events tool. Parameters follow GET query semantics;
`window` is an integer in seconds. Endpoint validation errors are tool errors with
the original message; wrong JSON types can instead produce protocol validation
errors. Every MCP HTTP request consumes the shared query quota, including discovery.

Root `GET /short` also accepts the query bearer and shares the query quota.
`short_links` accepts only `product_id`, integer `limit`, and `cursor`; it returns
GET /short's query-token projection even for admin MCP credentials. See the
[list contract](./requirements/events-and-shortener.md#get-short--list-short-links)
for paging and fields. Listed destinations keep their path, and anyone holding the query token
can open a listed link and see its full destination, so never put a credential in one.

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
