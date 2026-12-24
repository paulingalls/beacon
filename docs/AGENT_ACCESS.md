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
the matching GET endpoint JSON. Attribution covers view-event UTM properties and short-link clicks, reporting clicks, distinct visitors, and first and later campaign conversions.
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

GET /analytics/attribution?group_by=utm_campaign&interval=week splits page visitors into
UTC periods; MCP: call attribution with {"group_by":"utm_campaign","interval":"week"}.
GET /analytics/schema lists the accepted values in attribution_intervals. See the
[period contract](./requirements/query-api.md#attribution-by-period) for cohorts, counts,
ranking and filters.

Attribution conversions credits the first campaign; later_conversions counts different campaigns touched before the first conversion. interval accepts conversion_event (default signup). Rates use distinct visitors, independently of first credit. Identity linking, platform filtering, retained history and period rules are in the [query contract](./requirements/query-api.md#get-analyticsattribution).

For campaign operators: [Campaign guide](CAMPAIGNS.md).

For placements inside one campaign, GET `/analytics/attribution?group_by=utm_content&utm_campaign=spring-launch`, optionally with `interval=week`. Over MCP call `attribution` with `{"group_by":"utm_content","utm_campaign":"spring-launch","interval":"week"}` and the same date/product scopes. Campaign credit is decided before splitting; null means no placement. First credit uses the establishing touch; later credit uses the first later touch of the campaign on the selected platform. Both columns sum to the campaign row. Activity is campaign-only, visitors may repeat across placements, and unattributed conversions are omitted. Blank campaign means no filter.
