/* eslint-disable lingui/no-unlocalized-strings -- test names */
import { describe, expect, it, vi } from 'vitest';
import type { SourceInfo } from '@/lib/jellyfin/types';

vi.mock('@/lib/storage', () => ({ storedMap: () => new Map() }));

const { standInFor } = await import('./sources');

const version = (id: string, release?: string, service?: string) =>
  ({ Id: id, aiostreams: { release, service } }) as unknown as SourceInfo;

describe('standInFor', () => {
  const gone = { id: 'gone' };

  it('starts the first stream where nobody has to choose', () => {
    const first = version('first');
    expect(standInFor([first, version('second')], gone, true)).toBe(first);
    expect(standInFor([first], undefined, true)).toBe(first);
  });

  it('prefers the same release over the first', () => {
    const same = version('other', 'release', 'service');
    const last = { ...gone, release: 'release', service: 'service' };
    expect(standInFor([version('first'), same], last, true)).toBe(same);
    expect(standInFor([version('first'), same], last, false)).toBe(same);
  });

  it('leaves the choice where the list is not skipped', () => {
    expect(standInFor([version('first')], gone, false)).toBeUndefined();
  });

  it('has nothing for a channel without streams', () => {
    expect(standInFor([], gone, true)).toBeUndefined();
  });
});
