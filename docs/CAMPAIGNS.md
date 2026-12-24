# Running campaigns with Beacon

How to tag a campaign, share it, and read what it brought in. The first half needs no code. The second half is for whoever creates links and wires up the product.

## Name it once

Pick one name per campaign and use exactly the same text in the link and in the ad account. If they differ, spend and sign-ups can't be matched later.

- Use lowercase words joined by hyphens: `spring-launch`, not `Spring Launch`.
- Include the network if you run the same idea in several places and want to compare them: `spring-launch-google`, `spring-launch-facebook`.
- Stay under 100 characters. Beacon accepts 200, but the apps that read these tags may not.

| Tag | Answers | Example |
|---|---|---|
| `utm_campaign` | Which campaign? | `spring-launch` |
| `utm_source` | Who sent them? | `google`, `newsletter` |
| `utm_medium` | What kind of channel? | `cpc`, `email`, `social` |
| `utm_content` | Which ad or placement within the campaign? | `footer-button` |
| `utm_term` | Which paid keyword? | `video-editor` |

## Share a short link

Save the campaign inside the short link. People see only the short address. When they open it, the tags are added to the address of the page they land on, which is how the sign-up gets credited: Beacon stores nothing on their device.

**Use one link in several places** by adding a placement to the end:

- `https://your.link/abc123?utm_content=newsletter`
- `https://your.link/abc123?utm_content=podcast`

**The campaign inside the link always wins.** Anyone can add tags to a public link, so added tags only fill gaps:

| Inside the link | Added to the short link | The page receives |
|---|---|---|
| nothing | `utm_campaign=spring` | `utm_campaign=spring` |
| `utm_campaign=spring` | `utm_content=newsletter` | `utm_campaign=spring`, `utm_content=newsletter` |
| `utm_campaign=spring` | `utm_campaign=newsletter` | `utm_campaign=spring`, `utm_content=newsletter` |

In the last row the second campaign becomes a placement within the first. If the link already has a placement, that stays, and the second campaign is only noted on the click.

"Inside" means the tags on the destination address first, then the campaign saved with the link. A new link where those two disagree is refused.

Don't put a campaign on a pre-signed or otherwise signed address, such as a private file download. The added tags can make it stop working.

## Read the results

Ask for the attribution report grouped by `utm_campaign`, for the dates you care about.

| Field | What it tells you |
|---|---|
| `visitors` | People who came through this campaign in those dates |
| `conversions` | People this campaign brought in first, who then converted |
| `later_conversions` | People another campaign brought in first, who came through this one before converting |
| `conversion_rate` | Of this campaign's visitors, the share who went on to convert |
| `unattributed_conversions` | People who converted with no campaign Beacon knows of |

- Each person counts once per conversion event, the first time they ever do it. `conversions` across all campaigns plus `unattributed_conversions` is everyone who converted. Don't add `later_conversions` to that.
- The conversion event is `signup` unless you name another with `conversion_event`.
- An older campaign can show conversions with no visitors: it brought someone in before your dates, and they converted during them.
- **For cost per click, use the link's own `click_count`** from the link list. `clicks` in the attribution report counts every tagged event, so one visit through a short link adds both the click and the page view.
- Beacon tracks visits and conversions only. Revenue belongs in your app and ad spend in your own records; join them on the campaign name.

## Compare placements in one campaign

To see whether the newsletter or the podcast did better, ask for the same report grouped by `utm_content`, with `utm_campaign` set to the campaign's name.

- Each placement gets its own row. The row with no name is people who came through the campaign with no placement tag.
- The placements' `conversions` add up to the campaign's own number, and so do `later_conversions`.
- `visitors` can add up to more than the campaign's, because one person can come through two placements.
- Each person counts under one placement: the first one that brought them to this campaign.
- Add `interval=week` to see it week by week. A sign-up belongs to the week it happened, not the week of the visit.

Always set `utm_campaign` here. Without it, two campaigns that both use `newsletter` are mixed into one row.

## What Beacon can't see

- **Earlier anonymous visits.** With no cookies, someone who visits in August and signs up in December is two people until they have an account. Sign-ups are credited to the campaign of the visit they signed up in.
- **App Store and Play Store installs.** The trip through the store drops the tags, so those sign-ups have no campaign.
- **A tagged link that opens an app already running**, unless the app reports it.
- **Whether the ad caused the sign-up.** The report shows which campaign they came through.

So `unattributed_conversions` mixes direct visits, search, and people whose campaign was lost. Don't read it as organic growth.

## For developers

Rules in full: [campaign forwarding](requirements/events-and-shortener.md#campaign-forwarding) and [attribution](requirements/query-api.md#get-analyticsattribution). Agents can read the same reports [over MCP](AGENT_ACCESS.md).

Set `BASE` to your Beacon origin, `PRODUCT` to the product ID, and `DESTINATION` to the landing page. Keep the tokens on your server.

Create a link. It returns `201` with `code`, `url` and `destination`:

```sh
curl --fail -X POST "$BASE/short" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"destination\":\"$DESTINATION\",\"product_id\":\"$PRODUCT\",\"campaign\":{\"utm_campaign\":\"spring-launch\"}}"
```

Check where it leads, with `LINK` set to the returned `url`. Both print a `location` with `utm_campaign=spring-launch&utm_content=newsletter`, and both count as clicks:

```sh
curl --fail -sS -D - -o /dev/null "$LINK?utm_content=newsletter"
curl --fail -sS -D - -o /dev/null "$LINK?utm_campaign=newsletter"
```

Read the campaign report and the link's clicks:

```sh
curl --fail "$BASE/analytics/attribution?product_id=$PRODUCT&after=2026-01-01&before=2027-01-01&group_by=utm_campaign" -H "Authorization: Bearer $QUERY_TOKEN"
curl --fail "$BASE/short?product_id=$PRODUCT" -H "Authorization: Bearer $QUERY_TOKEN"
```

Compare placements in that campaign, in total and by week:

```sh
curl --fail "$BASE/analytics/attribution?product_id=$PRODUCT&after=2026-01-01&before=2027-01-01&group_by=utm_content&utm_campaign=spring-launch" -H "Authorization: Bearer $QUERY_TOKEN"
curl --fail "$BASE/analytics/attribution?product_id=$PRODUCT&after=2026-01-01&before=2027-01-01&group_by=utm_content&utm_campaign=spring-launch&interval=week" -H "Authorization: Bearer $QUERY_TOKEN"
```

Leave out `product_id` if page views and conversions are sent under different product IDs.

**The product must do two things**, or the report stays empty: send a `page_view` or `screen_view` whose properties include the landing page's `utm_*` values, and send the conversion event. See the [integration guide](../INTEGRATION.md).

To see a conversion credited end to end, send these to a local Beacon, never to production, where they would count as a real sign-up:

```sh
curl --fail -X POST "$BASE/analytics/events" -H "Authorization: Bearer $TRUSTED_INGEST_TOKEN" -H 'Content-Type: application/json' -d "{\"product_id\":\"$PRODUCT\",\"events\":[{\"event_type\":\"page_view\",\"visitor_token\":\"demo-visitor\",\"properties\":{\"path\":\"/\",\"utm_campaign\":\"spring-launch\",\"utm_content\":\"newsletter\"}}]}"
curl --fail -X POST "$BASE/analytics/events" -H "Authorization: Bearer $TRUSTED_INGEST_TOKEN" -H 'Content-Type: application/json' -d "{\"product_id\":\"$PRODUCT\",\"events\":[{\"event_type\":\"signup\",\"visitor_token\":\"demo-visitor\",\"user_id\":\"demo-user\"}]}"
```

Both return `202`. After the next flush, normally within five seconds, the report shows `spring-launch` with one conversion.
