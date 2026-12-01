import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { configStreamUsernames } from './bans.js';
import type { UserData } from '../db/schemas.js';

const base64 = (s: string) => Buffer.from(s).toString('base64');

function config(parts: Partial<UserData>): UserData {
  return parts as UserData;
}

describe('configStreamUsernames', () => {
  it('names the built-in proxy user, plain or base64', () => {
    assert.deepEqual(
      configStreamUsernames(
        config({ proxy: { id: 'builtin', credentials: 'alice:secret' } })
      ),
      ['alice']
    );
    assert.deepEqual(
      configStreamUsernames(
        config({
          proxy: { id: 'builtin', credentials: base64('bob:secret') },
        })
      ),
      ['bob']
    );
  });

  it('ignores the credentials of another proxy', () => {
    assert.deepEqual(
      configStreamUsernames(
        config({ proxy: { id: 'mediaflow', credentials: 'carol:secret' } })
      ),
      []
    );
  });

  it('names the users of services and addons with an AIOStreams auth token, once each', () => {
    const userData = config({
      proxy: { id: 'builtin', credentials: 'dave:secret' },
      services: [
        { id: 'aiostreams', credentials: { aiostreamsAuth: 'dave:secret' } },
        { id: 'nzbdav', credentials: { aiostreamsAuth: 'erin:secret' } },
        { id: 'realdebrid', credentials: { apiKey: 'frank:secret' } },
      ] as UserData['services'],
      presets: [
        {
          type: 'easynewsSearch',
          instanceId: 'e1',
          enabled: true,
          options: { aiostreamsAuth: 'gina:secret' },
        },
      ] as UserData['presets'],
    });
    assert.deepEqual(configStreamUsernames(userData).sort(), [
      'dave',
      'erin',
      'gina',
    ]);
  });

  it('names nobody without an AIOStreams credential', () => {
    assert.deepEqual(configStreamUsernames(config({})), []);
  });
});
