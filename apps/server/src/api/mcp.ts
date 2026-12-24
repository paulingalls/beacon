import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Handler, Hono } from 'hono';
import { z } from 'zod';
import { AGGREGATE_GROUP_BY } from '../query/aggregate';
import { ATTRIBUTION_INTERVALS } from '../query/attribution';

const common = {
  product_id: z.string().optional().describe('Product to query'),
  after: z.string().optional().describe('Start timestamp (ISO 8601); defaults to 30 days ago'),
  before: z.string().optional().describe('End timestamp (ISO 8601); defaults to now'),
  platform: z.string().optional().describe('Platform filter'),
  user_id: z.string().optional().describe('User filter'),
};
const tools = {
  short_links: {
    description:
      'List short links, newest first, with click counts. Destinations show only origin, path and utm_* values.',
    inputSchema: {
      product_id: z.string().optional(),
      limit: z.number().int().optional(),
      cursor: z.string().optional(),
    },
  },
  journeys: {
    description:
      'Show the order people move through pages or screens: the top 100 paths, entry pages and exit pages. A gap over 30 minutes starts a new journey. Add user_id or visitor_token for that visitor’s timestamped pages.',
    inputSchema: {
      ...common,
      visitor_token: z.string().optional().describe('Visitor filter'),
      utm_campaign: z
        .string()
        .optional()
        .describe('Keep whole journeys with a matching page campaign'),
    },
  },
  schema: {
    description: 'Discover Beacon event types, properties and query endpoints.',
    inputSchema: {},
  },
  aggregate: {
    description: 'Aggregate events across products in this deployment.',
    inputSchema: {
      ...common,
      event_type: z.string().optional().describe('Event type filter'),
      metric: z.string().optional().describe('Aggregation metric'),
      group_by: z
        .string()
        .optional()
        .describe(`Grouping: ${AGGREGATE_GROUP_BY.join(', ')}`),
    },
  },
  funnel: {
    description: 'Measure ordered event conversion across products in this deployment.',
    inputSchema: {
      ...common,
      steps: z.string().optional().describe('Comma-separated ordered event types'),
      window: z
        .number()
        .int()
        .optional()
        .describe('Conversion window in seconds; defaults to 86400 (24 hours)'),
    },
  },
  attribution: {
    description:
      'Measure campaign clicks and distinct persons. conversions credits the first campaign; later_conversions counts different campaigns touched before the first conversion. interval accepts conversion_event and splits page visitors and conversion credit by UTC period.',
    inputSchema: {
      ...common,
      utm_campaign: z
        .string()
        .optional()
        .describe(
          'Optional campaign filter: decide campaign credit first, then split its row by group_by; blank is absent',
        ),
      group_by: z.string().optional().describe('Attribution grouping dimension'),
      interval: z
        .string()
        .optional()
        .describe(
          `UTC page-visitor and conversion-credit periods: ${ATTRIBUTION_INTERVALS.join(', ')}; accepts conversion_event`,
        ),
      conversion_event: z
        .string()
        .optional()
        .describe(
          'Event type that counts as a conversion; defaults to signup, so pass the name this product uses (see schema)',
        ),
    },
  },
};

export function createMcpHandler(queries: Hono): Handler {
  return async (c) => {
    // A stateless server has no standalone SSE stream to offer. The SDK would open
    // one and close it at once. Clients then reconnect to it about once a second, and
    // each reconnect spends the shared query quota. A 405 tells them not to reconnect.
    if (c.req.method !== 'POST') {
      return c.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null },
        405,
        { Allow: 'POST' },
      );
    }
    const server = new McpServer({ name: 'beacon', version: '1.0.0' });
    for (const [name, config] of Object.entries(tools)) {
      server.registerTool(name, config, async (args) => {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(args)) {
          if (value !== undefined) params.set(key, String(value));
        }
        const response = await queries.request(`/${name}?${params}`);
        return {
          content: [{ type: 'text' as const, text: await response.text() }],
          ...(response.ok ? {} : { isError: true }),
        };
      });
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  };
}
