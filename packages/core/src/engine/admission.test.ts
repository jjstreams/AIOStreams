import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { settingsStore } from '../config/index.js';
import { initDb } from '../db/index.js';
import { streamRegistry } from '../stream-sessions/index.js';
import { admitEngineStream, meterEngineStream } from './admission.js';

describe('engine streams through Node', () => {
  let dir = '';
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'engine-admission-'));
    await initDb(`sqlite://${join(dir, 'db.sqlite')}`);
    await settingsStore.initialise();
  });
  after(() => rm(dir, { recursive: true, force: true }));

  for (const transport of ['usenet', 'torrent'] as const) {
    it(`meters what a ${transport} stream receives and sends`, async () => {
      const username = `${transport}-viewer`;
      const handle = admitEngineStream(
        {
          transport,
          hash: 'abc',
          targetKey: `${transport}:abc`,
          userAgent: 'Player/1',
          sourceAddon: 'comet',
        },
        [username]
      );
      const downstream = new Writable({ write: (_c, _e, done) => done() });
      handle.trackDownstream(downstream);
      const stream = new PassThrough();
      meterEngineStream(handle, stream, downstream);
      stream.end(Buffer.alloc(1000));
      await pipeline(stream, downstream);
      const live = streamRegistry
        .snapshot()
        .find((s) => s.username === username);
      assert.equal(live?.transport, transport);
      assert.equal(live?.sourceAddon, 'comet');
      assert.equal(live?.bytesServed, 1000);
      assert.equal(live?.upstreamBytes, 1000);
      assert.equal(live?.activeReads, 0);
    });
  }
});
