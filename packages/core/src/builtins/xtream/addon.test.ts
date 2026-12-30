import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialiseConfig } from '../../config/index.js';
import { initDb } from '../../db/index.js';
import { XtreamAddon } from './addon.js';

describe('XtreamAddon streams', () => {
  let server: Server;
  let addon: XtreamAddon;
  const dir = mkdtempSync(join(tmpdir(), 'aiostreams-xtream-'));

  before(async () => {
    await initDb(`sqlite://${join(dir, 'db.sqlite')}`);
    await initialiseConfig();
    server = createServer((req, res) => {
      const action = new URL(req.url!, 'http://localhost').searchParams.get(
        'action'
      );
      const body =
        action === 'get_live_categories'
          ? [{ category_id: '1', category_name: 'Sports' }]
          : action === 'get_live_streams'
            ? [{ num: 1, name: 'One', stream_id: 7, category_id: '1' }]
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
});
