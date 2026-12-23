import { afterEach, describe, it, expect, vi } from 'vitest';
import { EnhancedContentExtractor } from '../../src/enhanced-content-extractor.js';
import { BrowserSetupTimeoutError } from '../../src/browser-watchdog.js';

// 2026-12-15 and 2026-12-22: example.com answered with its 156 characters, the browser
// was too slow to start, and the tool reported a failed page.
describe('a short page while the browser cannot start', () => {
  const short = 'Example Domain. This domain is for use in documentation examples without needing permission. Avoid use in operations.';
  const extractor = (browserError: Error) => {
    const x = new EnhancedContentExtractor() as any;
    x.extractWithAxios = vi.fn(async () => short);
    x.extractWithBrowser = vi.fn(async () => { throw browserError; });
    return x;
  };
  afterEach(() => vi.restoreAllMocks());

  it('returns the text the page served', async () => {
    const x = extractor(new BrowserSetupTimeoutError('getBrowser', 5000));
    expect((await x.executeExtraction({ url: 'https://1.1.1.1/a' })).content).toBe(short);
    expect(x.extractWithBrowser).toHaveBeenCalledTimes(1);
  });

  it('still fails when the browser ran and the page failed in it', async () => {
    const x = extractor(new Error('page.goto: net::ERR_ABORTED'));
    await expect(x.executeExtraction({ url: 'https://1.1.1.1/b' })).rejects.toThrow(/Both axios and browser/);
  });
});
