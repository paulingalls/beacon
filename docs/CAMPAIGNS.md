# Running campaigns with Beacon

Name campaigns in lowercase `product-purpose-season` format, for example `vodshorter-launch-spring`. Use exactly the same name in the ad account. Keep names at most 100 characters: Cordelia drops longer names. Beacon's forwarding contract is [here](requirements/events-and-shortener.md#campaign-forwarding).

| Tag | Purpose | Example |
|---|---|---|
| utm_campaign | Campaign name | vodshorter-launch-spring |
| utm_source | Publisher or sender | newsletter |
| utm_medium | Channel | email |
| utm_content | Placement or subcampaign | footer |
| utm_term | Paid keyword | video-editor |

## Create and share

Use the admin bearer on your server. Set BASE to your Beacon origin (production: https://beacon.vodshorter.com), DESTINATION to your landing page, and PRODUCT to its registered product ID. Keep all credentials server-side. This creates a link and returns 201 with code, url and destination:

```sh
curl --fail -X POST "$BASE/short" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"destination\":\"$DESTINATION\",\"product_id\":\"$PRODUCT\",\"campaign\":{\"utm_campaign\":\"vodshorter-launch-spring\"}}"
```

Copy the returned url into LINK. Inspect its 302 without following it:

```sh
curl --fail -sS -D - -o /dev/null "$LINK?utm_content=newsletter"
curl --fail -sS -D - -o /dev/null "$LINK?utm_campaign=newsletter"
```

Both carry the saved campaign with utm_content=newsletter if no content was already set. Reuse one link with different content tags for placements. A second campaign cannot replace the inside campaign: anyone can add tags to a public URL.

| Priority | Source |
|---|---|
| 1 | Destination's own tag |
| 2 | Saved campaign |
| 3 | Short URL tag |

Three worked cases, with an otherwise untagged destination:

- Saved utm_campaign=spring, bare short URL → destination ?utm_campaign=spring.
- No saved tags, short URL ?utm_campaign=newsletter → destination ?utm_campaign=newsletter.
- Saved spring, short URL ?utm_campaign=newsletter → destination ?utm_campaign=spring&utm_content=newsletter.

If content is already occupied, the losing campaign stays only as requested_campaign on the click. Destinations with conflicting saved UTM tags are refused at creation. Pre-signed destinations may reject appended parameters.

## Instrument and read conversions

The product must emit a page_view with the landing URL's five UTM values in properties. Forwarding alone emits no signup. Relay identity and signup from the product backend with the trusted bearer; see [integration](../INTEGRATION.md). For a controlled walkthrough, use a fresh visitor token, then send these three requests in order (substitute the actual landing tags and identifiers):

```sh
curl --fail -X POST "$BASE/analytics/events" -H "Authorization: Bearer $TRUSTED_INGEST_TOKEN" -H 'Content-Type: application/json' -d '{"events":[{"event_type":"page_view","visitor_token":"campaign-demo-1","properties":{"utm_campaign":"vodshorter-launch-spring","utm_content":"newsletter"}}]}'
curl --fail -X POST "$BASE/analytics/identify" -H "Authorization: Bearer $TRUSTED_INGEST_TOKEN" -H 'Content-Type: application/json' -d '{"visitor_token":"campaign-demo-1","user_id":"campaign-demo-user-1"}'
curl --fail -X POST "$BASE/analytics/events" -H "Authorization: Bearer $TRUSTED_INGEST_TOKEN" -H 'Content-Type: application/json' -d '{"events":[{"event_type":"signup","user_id":"campaign-demo-user-1"}]}'
```

Ingest returns 202, identify 204. Read after the asynchronous buffer flush (normally five seconds). Scope both reads to the product and reporting dates; choose dates covering the walkthrough:

```sh
curl --fail "$BASE/analytics/attribution?product_id=$PRODUCT&after=2026-01-01&before=2027-01-01&group_by=utm_campaign" -H "Authorization: Bearer $QUERY_TOKEN"
curl --fail "$BASE/short?product_id=$PRODUCT" -H "Authorization: Bearer $QUERY_TOKEN"
```

The attribution response's groups show conversions for the first known campaign before the person's first signup; later_conversions counts later campaigns before that signup. unattributed_conversions counts people with no known campaign. A fresh demo person gives the saved campaign one first conversion. conversion_rate is converters divided by campaign visitors.

`clicks` in /attribution counts every tagged event: one short-link visit contributes both the click and tagged page view. A link's own clicks are click_count in GET /short. That listing trims destinations to origin, path and UTM tags for query-token readers.

Beacon keeps no identifiers on the device. It cannot recover earlier anonymous visits that lack an identity link, observe App Store installs, or infer taps while an app is open unless the product sends an event. Cross-device attribution needs the same account identity. These are observed campaign conversions, not proof that an ad caused a signup.
