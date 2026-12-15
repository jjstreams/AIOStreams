import { describe, expect, it } from 'vitest';
import {
  banVideoOf,
  proxyRefusalRedirect,
  StaticFiles,
} from './static-errors.js';

describe('refused playback redirects', () => {
  it('sends a proxy refusal to the ban video when it has one', () => {
    expect(proxyRefusalRedirect('https://example.test/ban/2h.mp4')).toBe(
      'https://example.test/ban/2h.mp4'
    );
    expect(proxyRefusalRedirect(undefined)).toBe(
      `/static/${StaticFiles.CONTENT_PROXY_LIMIT_REACHED}`
    );
  });

  it('reads the ban video from a refused usenet stream only', () => {
    expect(banVideoOf({ banVideoUrl: 'https://example.test/ban/7d.mp4' })).toBe(
      'https://example.test/ban/7d.mp4'
    );
    expect(banVideoOf(null)).toBeUndefined();
    expect(banVideoOf(undefined)).toBeUndefined();
    expect(banVideoOf({ banVideoUrl: 42 })).toBeUndefined();
    expect(banVideoOf('banVideoUrl')).toBeUndefined();
  });
});
