import { expect, test } from 'bun:test';
import { BeaconClient } from './client';

async function send(padding: number) {
  let request: RequestInit = {};
  const client = new BeaconClient(
    {
      endpoint: 'https://ingest.test/events',
      productId: 'test',
      appContext: { platform: 'web', appVersion: '1' },
      visitorToken: 'token',
    },
    {
      now: () => 1000,
      fetch: (async (_url, init) => {
        request = init ?? {};
        return new Response('{}', { status: 202 });
      }) as typeof fetch,
    },
  );
  client.track('view', { padding: '界'.repeat(padding) });
  await client.flush();
  return request;
}

test('small flush uses keepalive and preserves the wire payload and headers', async () => {
  const request = await send(0);
  expect(request.keepalive).toBe(true);
  expect(request.method).toBe('POST');
  expect(request.headers).toHaveProperty('content-type', 'application/json');
  expect(JSON.parse(String(request.body))).toMatchObject({
    product_id: 'test',
    visitor_token: 'token',
    events: [{ event_type: 'view', properties: { padding: '' } }],
  });
});

test('keepalive includes 20,000 characters but excludes 20,001', async () => {
  const base = String((await send(0)).body).length;
  for (const length of [20_000, 20_001]) {
    const request = await send(length - base);
    expect(String(request.body)).toHaveLength(length);
    expect({ length, keepalive: request.keepalive === true }).toEqual({
      length,
      keepalive: length === 20_000,
    });
    expect(JSON.parse(String(request.body)).events).toHaveLength(1);
  }
});
