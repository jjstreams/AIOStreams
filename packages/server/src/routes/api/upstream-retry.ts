export const UPSTREAM_RETRY_BUDGET_MS = 5_000;
export const UPSTREAM_RETRY_BACKOFF_MS = [250, 500, 750, 1_000, 1_000, 1_000];
const MIN_DELAY_MS = 100;

export interface UpstreamRetryInput {
  status: number;
  method: string;
  retryAfter?: string | string[];
  attempt: number;
  elapsedMs: number;
}

function retryAfterMs(
  header: string | string[] | undefined
): number | undefined {
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!value || !/^\d+(\.\d+)?$/.test(value)) return undefined;
  return Number(value) * 1000;
}

export function upstreamRetryDelay(
  input: UpstreamRetryInput
): number | undefined {
  if (input.status !== 503) return undefined;
  if (input.method !== 'GET' && input.method !== 'HEAD') return undefined;
  if (input.attempt >= UPSTREAM_RETRY_BACKOFF_MS.length) return undefined;
  const delay = Math.max(
    MIN_DELAY_MS,
    retryAfterMs(input.retryAfter) ?? UPSTREAM_RETRY_BACKOFF_MS[input.attempt]
  );
  if (input.elapsedMs + delay > UPSTREAM_RETRY_BUDGET_MS) return undefined;
  return delay;
}
