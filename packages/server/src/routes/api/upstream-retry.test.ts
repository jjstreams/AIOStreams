import { describe, expect, it } from 'vitest';
import {
  UPSTREAM_RETRY_BACKOFF_MS,
  UPSTREAM_RETRY_BUDGET_MS,
  upstreamRetryDelay,
} from './upstream-retry.js';

const base = { status: 503, method: 'GET', attempt: 0, elapsedMs: 0 };

describe('upstreamRetryDelay', () => {
  it('retries a 503 on GET with increasing backoff', () => {
    expect(upstreamRetryDelay(base)).toBe(UPSTREAM_RETRY_BACKOFF_MS[0]);
    expect(upstreamRetryDelay({ ...base, attempt: 2 })).toBe(
      UPSTREAM_RETRY_BACKOFF_MS[2]
    );
  });

  it('retries HEAD as well', () => {
    expect(upstreamRetryDelay({ ...base, method: 'HEAD' })).toBe(
      UPSTREAM_RETRY_BACKOFF_MS[0]
    );
  });

  it('does not retry other statuses', () => {
    for (const status of [200, 206, 302, 404, 429, 500, 502, 504]) {
      expect(upstreamRetryDelay({ ...base, status })).toBeUndefined();
    }
  });

  it('does not retry requests that carry a body', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(upstreamRetryDelay({ ...base, method })).toBeUndefined();
    }
  });

  it('stops after the last backoff step', () => {
    expect(
      upstreamRetryDelay({ ...base, attempt: UPSTREAM_RETRY_BACKOFF_MS.length })
    ).toBeUndefined();
  });

  it('stops when the wait would exceed the budget', () => {
    expect(
      upstreamRetryDelay({ ...base, elapsedMs: UPSTREAM_RETRY_BUDGET_MS - 100 })
    ).toBeUndefined();
    expect(
      upstreamRetryDelay({ ...base, elapsedMs: UPSTREAM_RETRY_BUDGET_MS - 250 })
    ).toBe(250);
  });

  it('honours a short numeric Retry-After', () => {
    expect(upstreamRetryDelay({ ...base, retryAfter: '1' })).toBe(1_000);
    expect(upstreamRetryDelay({ ...base, retryAfter: ['0'] })).toBe(100);
  });

  it('gives up when Retry-After exceeds the budget', () => {
    expect(upstreamRetryDelay({ ...base, retryAfter: '30' })).toBeUndefined();
  });

  it('ignores a Retry-After date and falls back to the backoff', () => {
    expect(
      upstreamRetryDelay({
        ...base,
        retryAfter: 'Wed, 21 Oct 2026 07:28:00 GMT',
      })
    ).toBe(UPSTREAM_RETRY_BACKOFF_MS[0]);
  });
});
