import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import * as cheerio from 'cheerio';
import { capDepth, loadHtml, type TreeNode } from '../../src/html-parse.js';
import { EnhancedContentExtractor, extractVisibleText } from '../../src/enhanced-content-extractor.js';
import { getBestContentSelector } from '../../src/content-quality-scorer.js';

// 2026-12-24, the domutils 3 advisories (GHSA-42h4-gpjh-8xhf and five more): 20,000 nested tags held the
// server's only thread for up to 8 s, and reading the text of 4,000 overflowed the call stack.
const parse = (html: string): string => (new EnhancedContentExtractor() as unknown as { parseContent(h: string): string }).parseContent(html);
const nested = (tag: string, n: number) => `<body><p>first</p>${`<${tag}>`.repeat(n)}<p>deep</p>`;

describe('parsing a deeply nested page', () => {
  it.each(['div', 'b', 'i', 'ul'])('reads the text under 20,000 nested <%s>', tag => {
    expect(extractVisibleText(nested(tag, 20000), 'main')).toBe('firstdeep');
    expect(parse(nested(tag, 20000))).toContain('deep');
  });

  it('costs about 8x for 8x the levels, not 64x', () => {
    const cost = (n: number) => {
      const html = '<body>' + '<div><a href="#">x</a>'.repeat(n);
      const start = performance.now();
      getBestContentSelector(html);
      parse(html);
      return performance.now() - start;
    };
    cost(5000); // warm up
    expect(cost(40000) / Math.max(cost(5000), 1)).toBeLessThan(32);
  });

  it('keeps document order and sibling links when it flattens', () => {
    const $ = cheerio.load('<a>1<b>2<i>3<u>4</u>5</i>6</b>7</a>', { xmlMode: true });
    capDepth($.root().get(0) as unknown as TreeNode, 1);
    expect($.xml()).toBe('<a>1<b/>2<i/>3<u>4</u>567</a>');
    expect($('b').next().is('i')).toBe(true);
    expect($('u').parent().is('a')).toBe(true);
  });

  it('leaves an ordinary page as cheerio parsed it', () => {
    const html = '<!doctype html><html><head><title>t</title></head><body>' + '<div>'.repeat(300) + '<p>a<b>c</b></p>' + '</div>'.repeat(300) + '</body></html>';
    expect(loadHtml(html).html()).toBe(cheerio.load(html).html());
  });

  it('is the only place in src that loads a page into cheerio', () => {
    const src = new URL('../../src/', import.meta.url);
    const loaders = readdirSync(src).filter(f => f.endsWith('.ts') && /cheerio\.load\(/.test(readFileSync(new URL(f, src), 'utf8')));
    expect(loaders).toEqual(['html-parse.ts']);
  });
});
