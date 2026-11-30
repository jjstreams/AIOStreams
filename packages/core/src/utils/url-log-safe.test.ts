import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { makeUrlLogSafe } from './http.js';

const CODE = 'a1b2c3d4e5';

describe('makeUrlLogSafe', () => {
  for (const path of [
    `/jellyfin/p/${CODE}/Users/AuthenticateByName`,
    `/p/${CODE}/web/index.html`,
    `/jellyfin/p/${CODE}?api_key=x`,
    `/jellyfin/p/${CODE}`,
    // Express matches the mount in any case.
    `/jellyfin/P/${CODE}/Users/Me`,
    `/P/${CODE}`,
  ]) {
    it(`hides the sign-in address in ${path.replace(CODE, '<code>')}`, () => {
      const safe = makeUrlLogSafe(path);
      assert.ok(!safe.includes(CODE), safe);
    });
  }

  it('keeps the rest of the path readable', () => {
    const safe = makeUrlLogSafe(`/jellyfin/p/${CODE}/Users/Me`);
    assert.ok(safe.startsWith('/jellyfin/p/'), safe);
    assert.ok(safe.endsWith('/Users/Me'), safe);
  });

  it('leaves short path parts elsewhere alone', () => {
    assert.equal(makeUrlLogSafe('/jellyfin/Users/Me'), '/jellyfin/Users/Me');
  });
});
