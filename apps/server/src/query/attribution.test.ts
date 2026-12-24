import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { QueryParamError } from '../api/params';
import { createAttributionHandler, parseConversionEvent, parseGroupBy } from './attribution';

describe('parseGroupBy', () => {
  test('defaults to utm_source when absent or blank', () => {
    expect(parseGroupBy(undefined)).toBe('utm_source');
    expect(parseGroupBy('   ')).toBe('utm_source');
  });

  test('passes through every allowed dimension', () => {
    for (const v of [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'utm_term',
      'channel',
    ] as const) {
      expect(parseGroupBy(v)).toBe(v);
    }
  });

  test('rejects an out-of-set value with QueryParamError', () => {
    expect(() => parseGroupBy('platform')).toThrow(QueryParamError);
    expect(() => parseGroupBy('utm_sourceX')).toThrow(QueryParamError);
  });
});

describe('parseConversionEvent', () => {
  test('defaults to signup when absent or blank', () => {
    expect(parseConversionEvent(undefined)).toBe('signup');
    expect(parseConversionEvent('  ')).toBe('signup');
  });

  test('passes through a supplied event type (trimmed)', () => {
    expect(parseConversionEvent('purchase')).toBe('purchase');
    expect(parseConversionEvent('  clip_created ')).toBe('clip_created');
  });
});

/**
 * A `Sql` stub whose every tagged-template call returns the SAME rejected
 * promise (see events.test.ts for the rationale: the handler composes fragments
 * and discards intermediates, so a fresh rejection per call would surface as an
 * unhandled rejection rather than exercising the catch path).
 */
function rejectingSql(message: string): Sql {
  const rejected = Promise.reject(new Error(message));
  rejected.catch(() => {});
  const builder = () => rejected;
  return builder as unknown as Sql;
}

describe('createAttributionHandler (error isolation)', () => {
  test('a query failure becomes a §5.5 INTERNAL_ERROR 500', async () => {
    const app = new Hono();
    app.get('/attribution', createAttributionHandler(rejectingSql('db down')));
    const res = await app.request('/attribution');
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');
  });

  test('an out-of-set group_by is a §5.5 INVALID_PARAMETER 400 (never reaches the DB)', async () => {
    const app = new Hono();
    app.get('/attribution', createAttributionHandler(rejectingSql('should not run')));
    const res = await app.request('/attribution?group_by=platform');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; parameter: string } };
    expect(body.error.code).toBe('INVALID_PARAMETER');
    expect(body.error.parameter).toBe('group_by');
  });
});
