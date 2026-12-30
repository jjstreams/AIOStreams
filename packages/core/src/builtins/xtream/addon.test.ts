import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config as appConfig, initialiseConfig } from '../../config/index.js';
import { initDb } from '../../db/index.js';
import type { Addon, ParsedStream, UserData } from '../../db/schemas.js';
import { XtreamPreset } from '../../presets/xtream.js';
import Proxifier from '../../streams/proxifier.js';
import { decodeProxyToken } from '../../proxy/token.js';
import { XtreamAddon } from './addon.js';

describe('XtreamAddon streams', () => {
  let server: Server;
  let addon: XtreamAddon;
  const dir = mkdtempSync(join(tmpdir(), 'aiostreams-xtream-'));

  before(async () => {
    await initDb(`sqlite://${join(dir, 'db.sqlite')}`);
    await initialiseConfig();
    appConfig.bootstrap.auth.set('viewer', 'secret');
    server = createServer((req, res) => {
      const action = new URL(req.url!, 'http://localhost').searchParams.get(
        'action'
      );
      const body =
        action === 'get_live_categories'
          ? [{ category_id: '1', category_name: 'Sports' }]
          : action === 'get_live_streams'
            ? [
                {
                  num: 1,
                  name: 'One',
                  stream_id: 7,
                  category_id: '1',
                  tv_archive: 1,
                  tv_archive_duration: 2,
                },
              ]
            : {
                user_info: {
                  auth: 1,
                  status: 'Active',
                  allowed_output_formats: ['ts', 'mp4', 'm3u8'],
                },
                server_info: { timezone: 'UTC' },
              };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    addon = new XtreamAddon({
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      username: 'user',
      password: 'pass',
    });
  });

  after(() => {
    appConfig.bootstrap.auth.delete('viewer');
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('offers a live channel as MPEG-TS alone by default', async () => {
    const { metas } = (await addon.getCatalog('tv', 'xtream')) as {
      metas: { id: string }[];
    };
    const streams = await addon.getStreams('tv', metas[0].id);
    assert.deepEqual(
      streams.map((s) => s.description),
      ['MPEG-TS']
    );
    assert.match(streams[0].url!, /\/7\.ts$/);
  });

  it('names the channel in the proxied URL without a parsed filename', async () => {
    const { metas } = (await addon.getCatalog('tv', 'xtream')) as {
      metas: { id: string }[];
    };
    const now = Math.floor(Date.now() / 1000);
    const live = await addon.getStreams('tv', metas[0].id);
    const past = await addon.getStreams(
      'tv',
      `${metas[0].id}:${now - 7200}:${now - 3600}`
    );
    const parser = new (XtreamPreset.getParser())({
      preset: { id: 'x', type: 'xtream' },
      instanceId: 'x',
    } as unknown as Addon);
    const parsed = [...live, ...past].map(
      (stream) => parser.parse(stream) as ParsedStream
    );
    assert.deepEqual(
      parsed.map((stream) => stream.filename),
      [undefined, undefined]
    );
    const { streams } = await new Proxifier({
      proxy: {
        enabled: true,
        id: 'builtin',
        url: 'http://proxy.test',
        credentials: 'viewer:secret',
      },
    } as UserData).proxify(parsed);
    assert.deepEqual(
      streams.map((stream) => {
        const [token, name] = new URL(stream.url!).pathname
          .split('/')
          .slice(-2);
        const { rawData } = decodeProxyToken(token)!;
        return [JSON.parse(rawData).filename, decodeURIComponent(name)];
      }),
      [
        ['One - Live', 'One - Live'],
        ['One - Catch-up', 'One - Catch-up'],
      ]
    );
  });
});
