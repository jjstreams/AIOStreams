import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const dbFile = vi.hoisted(() => {
  const env = process.env as Record<string, string | undefined>;
  const file = `${env.TMPDIR ?? '/tmp'}/aiostreams-retry-${process.pid}-${Date.now()}.sqlite`;
  env.NODE_ENV = 'test';
  env.SECRET_KEY = '0'.repeat(64);
  env.BASE_URL = 'http://localhost:3000';
  env.LOG_LEVEL = 'error';
  env.DATABASE_URI = `sqlite://${file}`;
  env.DISABLE_RATE_LIMITS = 'true';
  env.AIOSTREAMS_AUTH = 'viewer:secret';
  return file;
});

import { rm } from 'node:fs/promises';
import { BuiltinProxy, initDb, initialiseConfig } from '@aiostreams/core';

const STOPPING = '{"error": "Channel is stopping, retry shortly"}';
const PAYLOAD = Buffer.alloc(64 * 1024, 0x47);

let app: Server;
let upstream: Server;
let base = '';
let upstreamBase = '';
let refusals = 0;
let hits = 0;
let status = 503;

beforeAll(async () => {
  await initDb(process.env.DATABASE_URI!);
  await initialiseConfig();
  upstream = createServer((req, res) => {
    hits++;
    if (refusals > 0) {
      refusals--;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(STOPPING);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.end(PAYLOAD);
  });
  upstream.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => upstream.once('listening', resolve));
  upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const { default: express } = await import('../../app.js');
  app = express.listen(0);
  await new Promise<void>((resolve) => app.once('listening', resolve));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => app?.close(() => resolve()));
  await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  await rm(dbFile, { force: true });
});

beforeEach(() => {
  hits = 0;
  refusals = 0;
  status = 503;
});

async function proxied(path: string): Promise<string> {
  const proxy = new BuiltinProxy({
    id: 'builtin',
    enabled: true,
    url: base,
    credentials: 'viewer:secret',
  } as any);
  const urls = await proxy.generateUrls(
    [
      {
        url: `${upstreamBase}${path}`,
        filename: 'live.ts',
        type: 'stream',
        headers: {},
      } as any,
    ],
    true
  );
  if (!Array.isArray(urls))
    throw new Error(`no proxy url: ${JSON.stringify(urls)}`);
  return urls[0].replace(/^https?:\/\/[^/]+/, base);
}

describe('built-in proxy upstream retry', () => {
  it('retries a channel that is stopping and then serves it', async () => {
    refusals = 2;
    const res = await fetch(await proxied('/live/a/b/1.ts'));
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(PAYLOAD.length);
    expect(hits).toBe(3);
  });

  it('passes other errors through without retrying', async () => {
    refusals = 1;
    status = 404;
    const res = await fetch(await proxied('/live/a/b/2.ts'));
    expect(res.status).toBe(404);
    expect(hits).toBe(1);
  });

  it('gives up after the retry budget and passes the 503 on', async () => {
    refusals = 100;
    const started = Date.now();
    const res = await fetch(await proxied('/live/a/b/3.ts'));
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(STOPPING);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(hits).toBeGreaterThan(1);
  }, 10_000);
});
