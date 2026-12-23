import { describe, it, expect } from 'vitest';
import * as cheerio from 'cheerio';
import { extractVisibleText, removeAll, scopedFind } from '../../src/enhanced-content-extractor.js';

// 2026-12-23: 1.6 MB of sibling <p> tags blocked the server's only thread for 47 s,
// because cheerio's find()/remove() cost grows with the square of the sibling count.
describe('parsing a flat page', () => {
  const page = (n: number) => `<html><body>${'<p>x</p><script>1</script>'.repeat(n)}</body></html>`;
  const cost = (n: number) => {
    const html = page(n);
    const start = performance.now();
    expect(extractVisibleText(html, 'main')).toHaveLength(n);
    return performance.now() - start;
  };

  it('costs about 8x for 8x the siblings, not 64x', () => {
    cost(5000); // warm up
    expect(cost(40000) / Math.max(cost(5000), 1)).toBeLessThan(32);
  });

  it('removes the same nodes as cheerio and leaves the links between siblings intact', () => {
    const html = '<main class="ad"><p>a<b>1</b></p><i class="ad">x<b>2</b></i><p>c</p><b>3</b></main>';
    const old = cheerio.load(html);
    old('main').find('.ad, b').remove();
    const $ = cheerio.load(html);
    const $main = $('main').first();
    removeAll(scopedFind($, $main)('.ad, b'));
    expect($.html($main)).toBe(old.html(old('main')));
    expect($main.children().first().next().text()).toBe('c');
    expect($main.children().last().prev().text()).toBe('a');
  });
});
