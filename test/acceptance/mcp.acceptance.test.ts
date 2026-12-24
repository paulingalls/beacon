import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';

test('MCP discovery, endpoint errors, authorization and shared quota over HTTP', async () => {
  const beacon = createBeacon({
    productId: 'mcp-capture',
    basePath: '/custom',
    postgres: { connectionString: 'postgres://u:p@127.0.0.1:1/db' },
    queryToken: 'query-test',
    trustedIngestToken: 'ingest-test',
    queryRateLimit: 17,
    flushInterval: 60000,
  });
  const app = new Hono();
  app.use('*', beacon.middleware());
  app.route(beacon.basePath, beacon.router());
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const url = `http://localhost:${server.port}/custom`;
  const client = new Client({ name: 'acceptance', version: '1' });
  try {
    for (const token of ['', 'wrong', 'ingest-test']) {
      const rejected = new Client({ name: 'rejected', version: '1' });
      await expect(
        rejected.connect(
          new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        ),
      ).rejects.toThrow('admin or query bearer required');
      await rejected.close();
      const direct = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'schema' },
        }),
      });
      expect(direct.status).toBe(403);
    }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer query-test' } },
      }),
    );
    const get = await fetch(`${url}/mcp`, {
      headers: { Authorization: 'Bearer query-test', Accept: 'text/event-stream' },
    });
    expect(get.status).toBe(405);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'aggregate',
      'attribution',
      'funnel',
      'journeys',
      'schema',
      'short_links',
    ]);
    expect(tools.find((tool) => tool.name === 'attribution')?.description).toBe(
      'Measure campaign clicks and distinct persons. conversions credits the first campaign; later_conversions counts different campaigns touched before the first conversion. interval accepts conversion_event and splits page visitors and conversion credit by UTC period.',
    );
    expect(
      tools.find((t) => t.name === 'aggregate')?.inputSchema.properties?.group_by,
    ).toMatchObject({
      description:
        'Grouping: product_id, event_type, platform, user_id, visitor_token, day, hour, week, month, page',
    });
    expect(
      tools.find((t) => t.name === 'attribution')?.inputSchema.properties?.interval,
    ).toMatchObject({
      description:
        'UTC page-visitor and conversion-credit periods: day, week, month; accepts conversion_event',
    });
    expect(
      tools.find((t) => t.name === 'attribution')?.inputSchema.properties?.utm_campaign,
    ).toMatchObject({
      description:
        'Optional campaign filter: decide campaign credit first, then split its row by group_by; blank is absent',
    });
    for (const tool of tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema.type).toBe('object');
    }
    for (const [name, args] of [
      ['aggregate', { metric: 'invalid' }],
      ['aggregate', { platform: 'invalid' }],
      ['funnel', {}],
      ['funnel', { steps: 'view' }],
      ['funnel', { steps: 'view,signup', window: -1 }],
      ['attribution', { group_by: 'invalid' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      const response = await fetch(
        `${url}/${name}?${new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]))}`,
        { headers: { Authorization: 'Bearer query-test' } },
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content as [{ text: string }])[0].text)).toEqual(
        await response.json(),
      );
    }
    let response: Response;
    do {
      response = await fetch(`${url}/schema`, { headers: { Authorization: 'Bearer query-test' } });
    } while (response.status !== 429);
    const refused = await response.json();
    await expect(client.callTool({ name: 'schema' })).rejects.toThrow(refused.error.message);
    const direct = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer query-test',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'schema' },
      }),
    });
    expect(direct.status).toBe(429);
    expect(direct.headers.get('Retry-After')).toBe(response.headers.get('Retry-After'));
    expect(await direct.json()).toEqual(refused);
  } finally {
    await client.close();
    server.stop(true);
    await beacon.shutdown();
  }
});

import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
test.skipIf(!TEST_DB)('all tools equal seeded GET results with capture enabled', async () => {
  const sql = createDb({ connectionString: TEST_DB as string });
  await runMigrations(sql);
  const products = ['mcp-a', 'mcp-b'] as const;
  const beacon = createBeacon({
    productId: 'mcp-capture',
    basePath: '/custom',
    postgres: { connectionString: TEST_DB as string },
    queryToken: 'query-test',
    channelMapping: { paid: ['google'] },
    flushInterval: 60000,
  });
  const app = new Hono();
  app.use('*', beacon.middleware());
  app.route(beacon.basePath, beacon.router());
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const url = `http://localhost:${server.port}/custom`;
  const client = new Client({ name: 'parity', version: '1' });
  try {
    await sql`DELETE FROM beacon_events WHERE product_id = ANY(${products})`;
    await sql`DELETE FROM beacon_meta WHERE product_id = ANY(${products})`;
    for (const product of products) {
      for (const [event, time] of [
        ['view', '2026-03-01T00:00:00Z'],
        ['signup', '2026-03-01T00:01:00Z'],
      ] as const) {
        await sql`INSERT INTO beacon_events (product_id,event_type,timestamp,user_id,attribution,properties)
          VALUES (${product},${event},${time},${product},'{"utm_source":"google"}','{"page":"home"}')`;
        await sql`INSERT INTO beacon_meta (product_id,event_type,count) VALUES (${product},${event},1)`;
      }
    }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer query-test' } },
      }),
    );
    await sql`INSERT INTO beacon_events (product_id,event_type,timestamp,user_id,visitor_token,properties,attribution) VALUES ('mcp-a','page_view','2026-03-01','mcp-a','mcp-visitor','{"path":"/signup"}','{"utm_campaign":"spring"}')`;
    await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,user_id,attribution)
      VALUES ('mcp-a','portrait','2026-03-01T00:02:00Z','mcp-a','{"utm_source":"twitter"}')`;
    const common = {
      product_id: products[0],
      after: '2026-03-01T00:00:00Z',
      before: '2026-03-02T00:00:00Z',
    };
    for (const [name, args] of [
      ['schema', {}],
      ['journeys', common],
      ['journeys', { ...common, user_id: 'mcp-a' }],
      ['journeys', { ...common, visitor_token: 'mcp-visitor' }],
      ['journeys', { ...common, utm_campaign: 'spring' }],
      ['aggregate', { ...common, group_by: 'event_type' }],
      ['funnel', { ...common, steps: 'view,signup', window: 3600 }],
      ['attribution', { ...common, group_by: 'utm_content', utm_campaign: 'spring' }],
      [
        'attribution',
        { ...common, group_by: 'utm_content', utm_campaign: 'spring', interval: 'week' },
      ],
      ['attribution', { ...common, group_by: 'channel' }],
      [
        'attribution',
        { ...common, group_by: 'utm_source', interval: 'week', conversion_event: 'portrait' },
      ],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      const response = await fetch(
        `${url}/${name}?${new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]))}`,
        { headers: { Authorization: 'Bearer query-test' } },
      );
      expect(response.status).toBe(200);
      const data = await response.json();
      if (name === 'schema') {
        expect(data.attribution_intervals).toEqual(['day', 'week', 'month']);
      } else if ('utm_campaign' in args && name === 'attribution') {
        const groups = 'interval' in args ? data.periods[0].groups : data.groups;
        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({ key: null, conversions: 1, later_conversions: 0 });
      } else if ('interval' in args) {
        expect(data.conversion_event).toBe('portrait');
        expect(
          data.periods[0].groups.find((g: { key: string }) => g.key === 'google').conversions,
        ).toBe(1);
        expect(
          data.periods[0].groups.find((g: { key: string }) => g.key === 'twitter')
            .later_conversions,
        ).toBe(1);
      } else if (name === 'funnel') {
        expect(data.overall_conversion).toBe(1);
      } else {
        expect(JSON.stringify(data)).toContain(
          name === 'schema' ? 'mcp-a' : name === 'attribution' ? 'paid' : 'signup',
        );
      }
      expect(JSON.parse((result.content as [{ text: string }])[0].text)).toEqual(data);
    }
  } finally {
    await client.close();
    server.stop(true);
    await beacon.shutdown();
    await sql`DELETE FROM beacon_events WHERE product_id = ANY(${[...products, 'mcp-capture']})`;
    await sql`DELETE FROM beacon_meta WHERE product_id = ANY(${[...products, 'mcp-capture']})`;
    await closeDb(sql);
  }
});
