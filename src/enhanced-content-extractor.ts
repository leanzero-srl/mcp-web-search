import { acquirePage, BrowserSetupTimeoutError } from './browser-watchdog.js';
import axios from 'axios';
import * as cheerio from 'cheerio';
import pLimit from 'p-limit';
import { ContentExtractionOptions, SearchResult, ResearchDigest } from './types.js';
import { cleanText, getContentPreview, generateTimestamp, isPdfUrl, getAxiosHttpAgentConfig, safeFetchUrl, SSRF_BLOCK_MARKER } from './utils.js';
import { browserPool } from './browser-pool.js';
import { scoreContentQuality, getBestContentSelector, cleanText as qualityCleanText } from './content-quality-scorer.js';
import { sessionRateLimiter } from './enterprise-guardrails.js';
import { requestDeduplicator } from './request-deduplicator.js';
import { requestContext } from './request-context.js';

/**
 * Parses a GitHub URL to extract owner, repo, and path information.
 * Handles github.com, raw.githubusercontent.com, and tree/branch formats.
 */
function parseGitHubUrl(url: string): { owner: string; repo: string; path?: string } | null {
  try {
    const urlObj = new URL(url);

    // Handle raw.githubusercontent.com format - use GitHub API directly
    if (urlObj.hostname.includes('raw.githubusercontent.com')) {
      const match = urlObj.pathname.match(/^\/([^/]+)\/([^/]+)\/[^/]+\/(.*)$/);
      if (match) {
        return { owner: match[1], repo: match[2], path: match[3] };
      }
    }

    // Handle github.com format
    const match = urlObj.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
    if (match) {
      return {
        owner: match[1],
        repo: match[2],
        path: match[3] ? match[3].replace('blob/', '') : undefined
      };
    }

    // Also try github.com/owner/repo/tree/branch/path format
    const treeMatch = urlObj.pathname.match(/^\/([^/]+)\/([^/]+)\/tree\/[^/]+(\/.*)?$/);
    if (treeMatch) {
      return {
        owner: treeMatch[1],
        repo: treeMatch[2],
        path: treeMatch[3] ? treeMatch[3].substring(1) : undefined
      };
    }

    return null;
  } catch (error) {
    console.error(`[EnhancedContentExtractor] Error parsing GitHub URL ${url}:`, error);
    return null;
  }
}

/**
 * Extracts content from GitHub raw URLs using the GitHub API directly.
 * This is faster and more reliable than browser fallback for GitHub files.
 */
async function extractRawGitHubContent(url: string): Promise<string | null> {
  const parsed = parseGitHubUrl(url);
  if (!parsed) {
    return null;
  }

  const { owner, repo, path } = parsed;
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;

  try {
    console.log(`[EnhancedContentExtractor] Using GitHub API to fetch raw file: ${url}`);

    // Send Authorization when GITHUB_TOKEN is configured. Unauthenticated
    // requests are capped at 60/hr per IP — easy to exhaust during a single
    // multi-file extraction. With a token the limit is 5000/hr.
    const headers: Record<string, string> = {
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'Web-Search-MCP',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const githubToken = requestContext.getStore()?.githubToken || process.env.GITHUB_TOKEN;
    if (githubToken) {
      headers.Authorization = `Bearer ${githubToken}`;
    }

    const response = await axios.get(apiUrl, {
      headers,
      timeout: 10000,
      ...getAxiosHttpAgentConfig(),
    });

    // Decode base64 content
    const content = Buffer.from(response.data.content, 'base64').toString('utf8');
    console.log(`[EnhancedContentExtractor] Successfully fetched raw GitHub file (${content.length} chars)`);

    return content;
  } catch (error) {
    console.error(`[EnhancedContentExtractor] Failed to fetch raw GitHub file:`, error);
    return null;
  }
}

/**
 * Visible text of the first element matching `selector` (falling back to
 * <body>), with non-rendered elements stripped first. cheerio's `.text()`
 * returns the raw text of <style>/<script> children too, so without the strip
 * a page that injects a <style> into <body> (example.com does since 2025)
 * came back as "svg{display:block;margin:...}This domain is for use...".
 * Exported for tests/unit/extract-visible-text.test.ts.
 */
export function extractVisibleText(html: string, selector: string): string {
  const $ = cheerio.load(html);
  let $content = $(selector).first();
  if ($content.length === 0) $content = $('body').first();
  if ($content.length === 0) return '';
  const find = scopedFind($, $content);
  removeAll(find('script, style, noscript, template, svg'));
  return $content.text().trim();
}

type Selection = cheerio.Cheerio;
/** The tree links @types/cheerio leaves out or marks as never null. */
interface TreeNode { parent: TreeNode | null; prev: TreeNode | null; next: TreeNode | null; children: TreeNode[] }

/**
 * `$target.find(sel)`, without its cost on a flat page. cheerio hands every child
 * of the target to domutils' removeSubsets, which compares each child with all the
 * others: 40,000 paragraphs under <body> took 1.9 s PER find(), and parsing runs on
 * the server's only thread. Searching from a wrapper gives it one node to compare.
 */
export function scopedFind($: cheerio.Root, $target: Selection): (selector: string) => Selection {
  const $root = $('<div></div>').append($target);
  return (selector: string) => $root.find(selector).not($target);
}

/** `$nodes.remove()` in one pass per parent (cheerio splices the child list once per node). */
export function removeAll($nodes: Selection): void {
  const nodes = $nodes.toArray() as unknown as TreeNode[];
  const doomed = new Set(nodes);
  for (const parent of new Set(nodes.map(node => node.parent))) {
    if (!parent) continue;
    const kept = parent.children.filter(child => !doomed.has(child));
    kept.forEach((child, i) => {
      child.prev = kept[i - 1] ?? null;
      child.next = kept[i + 1] ?? null;
    });
    parent.children = kept;
  }
  for (const node of nodes) node.parent = node.prev = node.next = null;
}

export class EnhancedContentExtractor {
  private readonly defaultTimeout: number;
  private readonly maxContentLength: number;
  private readonly browserPool = browserPool;
  private fallbackThreshold: number;

  // Minimum content length for valid results
  private readonly minContentLength: number = parseInt(process.env.MIN_CONTENT_LENGTH || '200', 10);
  
  constructor() {
    this.defaultTimeout = parseInt(process.env.DEFAULT_TIMEOUT || '6000', 10);
    
    // Read MAX_CONTENT_LENGTH from environment variable. Default lowered to
    // 100 KB — the previous 500 KB default would push 5 MB into the LLM
    // context for a 10-result search and was the dominant source of GC churn
    // during Cheerio parsing.
    const envMaxLength = process.env.MAX_CONTENT_LENGTH;
    this.maxContentLength = envMaxLength ? parseInt(envMaxLength, 10) : 100_000;

    // Validate the parsed value
    if (isNaN(this.maxContentLength) || this.maxContentLength < 0) {
      console.warn(`[EnhancedContentExtractor] Invalid MAX_CONTENT_LENGTH value: ${envMaxLength}, using default 100000`);
      this.maxContentLength = 100_000;
    }

    this.fallbackThreshold = parseInt(process.env.BROWSER_FALLBACK_THRESHOLD || '3', 10);
    
    console.log(`[EnhancedContentExtractor] Configuration: timeout=${this.defaultTimeout}, maxContentLength=${this.maxContentLength}, fallbackThreshold=${this.fallbackThreshold}, minContentLength=${this.minContentLength}`);
  }

  async extractContent(options: ContentExtractionOptions): Promise<{ content: string; digest?: ResearchDigest }> {
    const { url } = options;

    console.log(`[EnhancedContentExtractor] Starting extraction for: ${url}`);

    // OPTIMIZATION: Deduplicate concurrent extractions of the same URL
    // This prevents redundant HTTP/browser calls when the same URL appears in multiple searches
    // The key carries maxContentLength (a capped extraction must never be
    // served to a caller who asked for the whole page) and keeps the URL's case.
    return requestDeduplicator.deduplicate(
      url,
      `extract|max=${options.maxContentLength ?? 'default'}`,
      () => this.executeExtraction(options),
      { caseSensitive: true },
    );
  }

  /**
   * Executes the actual content extraction (wrapped by deduplication in extractContent())
   */
  private async executeExtraction(options: ContentExtractionOptions): Promise<{ content: string; digest?: ResearchDigest }> {
    const { url } = options;

    // SSRF guard: reject loopback / RFC1918 / link-local / cloud-metadata
    // targets *before* spending any time on axios or playwright.
    await safeFetchUrl(url);

    // Check if this is a GitHub raw URL - use direct API instead of browser fallback
    if (url.includes('raw.githubusercontent.com')) {
      console.log(`[EnhancedContentExtractor] Detected GitHub raw URL, using direct API`);
      const githubContent = await extractRawGitHubContent(url);
      if (githubContent) {
        return { content: githubContent };
      }
      // If GitHub API fails, fall through to normal extraction
    }

    let content = '';
    // A page that loaded fine but is short (example.com is 156 characters).
    let shortStaticContent = '';

    // First, try with regular HTTP client (faster)
    try {
      content = await this.extractWithAxios(options);
      console.log(`[EnhancedContentExtractor] Successfully extracted with axios: ${content.length} chars`);

      // Validate content quality
      const qualityResult = scoreContentQuality(content);
      if (!qualityResult.isValid) {
        shortStaticContent = content;
        throw new Error(`Low quality content detected (score: ${qualityResult.score}, length: ${qualityResult.content.length})`);
      }
    } catch (error) {
      console.log(`[EnhancedContentExtractor] Axios failed: ${error instanceof Error ? error.message : 'Unknown error'}`);

      // Record 404 if applicable
      if (options.sessionId && error instanceof Error && (error.message.includes('404') || error.message.includes('not found'))) {
        sessionRateLimiter.record404(options.sessionId, 'enhanced-content-extractor');
      }

      // Check if this looks like a case where browser would help
      if (this.shouldUseBrowser(error, url)) {
        console.log(`[EnhancedContentExtractor] Falling back to headless browser for: ${url}`);
        try {
          content = await this.extractWithBrowser(options);
          console.log(`[EnhancedContentExtractor] Successfully extracted with browser: ${content.length} chars`);

          // Validate content quality
          const qualityResult = scoreContentQuality(content);
          if (!qualityResult.isValid) {
            throw new Error(`Low quality content detected (score: ${qualityResult.score}, length: ${qualityResult.content.length})`);
          }
        } catch (browserError) {
          console.error(`[EnhancedContentExtractor] Browser extraction also failed:`, browserError);

          // Record 404 if applicable for browser failure too
          if (options.sessionId && browserError instanceof Error && (browserError.message.includes('404') || browserError.message.includes('not found'))) {
            sessionRateLimiter.record404(options.sessionId, 'enhanced-content-extractor');
          }

          // The page itself answered; only our browser could not start. Its text is
          // the honest answer, a failure would blame the page for our browser.
          if (shortStaticContent && browserError instanceof BrowserSetupTimeoutError) {
            console.error(`[EnhancedContentExtractor] Browser unavailable, returning the ${shortStaticContent.length} characters the page served for: ${url}`);
            content = shortStaticContent;
          } else {
            throw new Error(`Both axios and browser extraction failed for ${url}`);
          }
        }
      } else {
        throw error;
      }
    }

    const digest = this.extractResearchInsights(content);

    return { content, digest };
  }

  /**
   * Extracts high-level research insights (entities, claims, key terms) from text.
   */
  private extractResearchInsights(text: string): ResearchDigest {
    // 1. Entity Extraction (Simple Proper Noun Heuristic)
    // Looking for capitalized words that are not at the start of a sentence
    const entityRegex = /(?<![.!?]\s)\b([A-Z][a-z]+(?:\s[A-Z][a-z]+)*)\b/g;
    const entities = Array.from(new Set(text.match(entityRegex) || []))
      .filter(e => e.length > 2)
      .slice(0, 15);

    // 2. Claim Extraction (Assertion Verbs)
    const claimVerbs = /\b(proves|suggests|demonstrates|states|concludes|argues|claims|shows|indicates|establishes)\b/i;
    const sentences = text.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 30);
    const claims = sentences
      .filter(s => claimVerbs.test(s))
      .slice(0, 5);

    // 3. Key Terms (Frequency-based filtering of non-common words)
    const commonWords = new Set(['the', 'and', 'this', 'that', 'with', 'from', 'their', 'there', 'which', 'would', 'could', 'should', 'their']);
    const words = text.toLowerCase()
      .replace(/[^\w\s]/g, '')
      .split(/\s+/)
      .filter(w => w.length > 5 && !commonWords.has(w));
    
    const wordFreq: Record<string, number> = {};
    words.forEach(w => wordFreq[w] = (wordFreq[w] || 0) + 1);
    
    const keyTerms = Object.entries(wordFreq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([word]) => word);

    return { entities, claims, keyTerms };
  }

  private async extractWithAxios(options: ContentExtractionOptions): Promise<string> {
    const { url, timeout = this.defaultTimeout, maxContentLength = this.maxContentLength } = options;
    
    const response = await axios.get(url, {
      headers: this.getRandomHeaders(),
      timeout,
      // Remove maxContentLength from axios config - handle truncation manually
      validateStatus: (status: number) => status < 400,
      ...getAxiosHttpAgentConfig(),
    });

    let content = this.parseContent(response.data);
    
    // Truncate content if it exceeds the limit (instead of axios throwing an error)
    if (maxContentLength && content.length > maxContentLength) {
      console.log(`[EnhancedContentExtractor] Content truncated from ${content.length} to ${maxContentLength} characters for ${url}`);
      content = content.substring(0, maxContentLength);
    }
    
    // Check if we got a meaningful response
    if (this.isLowQualityContent(content)) {
      throw new Error('Low quality content detected - likely bot detection');
    }
    
    return content;
  }

  private async extractWithBrowser(options: ContentExtractionOptions): Promise<string> {
    const { url, timeout = this.defaultTimeout } = options;
    
    const browserType = this.browserPool.getLastUsedBrowserType();
    // Create context options based on browser capabilities
    const baseContextOptions = {
      userAgent: this.getRandomUserAgent(),
      viewport: { width: 1366, height: 768 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      colorScheme: 'light' as const,
      deviceScaleFactor: 1,
      hasTouch: false,
      isMobile: browserType !== 'firefox',
    };

    // Setup runs under a deadline; a wedged shared browser is discarded and relaunched next call.
    const { browser, context, page } = await acquirePage(this.browserPool, baseContextOptions, async (ctx) => {
      // Add stealth scripts to avoid detection
      await ctx.addInitScript(() => {
        // Remove webdriver property
        Object.defineProperty(navigator, 'webdriver', {
          get: () => undefined,
        });

        // Mock plugins
        Object.defineProperty(navigator, 'plugins', {
          get: () => [1, 2, 3, 4, 5],
        });

        // Mock languages
        Object.defineProperty(navigator, 'languages', {
          get: () => ['en-US', 'en'],
        });

        // Remove automation indicators
        const windowWithChrome = window as any;
        if (windowWithChrome.chrome) {
          delete windowWithChrome.chrome.app;
          delete windowWithChrome.chrome.runtime;
        }
      });

    });

    try {
      
      // Set up request interception to block unnecessary resources
      await page.route('**/*', (route) => {
        const resourceType = route.request().resourceType();
        
        // Block images, fonts, and other non-essential resources for faster loading
        if (['image', 'font', 'media'].includes(resourceType)) {
          route.abort();
        } else {
          route.continue();
        }
      });

      console.log(`[BrowserExtractor] Navigating to ${url}`);
      
      try {
        await page.goto(url, { 
          waitUntil: 'domcontentloaded',
          timeout: Math.min(timeout, 10000) // Increased timeout for single page tool
        });
      } catch (gotoError) {
        const errorMessage = gotoError instanceof Error ? gotoError.message : String(gotoError);
        
        if (errorMessage.includes('ERR_HTTP2_PROTOCOL_ERROR') || errorMessage.includes('HTTP2')) {
          console.log(`[BrowserExtractor] HTTP/2 error detected, trying with HTTP/1.1`);
          
          await context.close();
          const http1Context = await browser.newContext({
            userAgent: this.getRandomUserAgent(),
            viewport: { width: 1366, height: 768 },
            locale: 'en-US',
            timezoneId: 'America/New_York',
            extraHTTPHeaders: {
              'Connection': 'keep-alive',
              'Upgrade-Insecure-Requests': '1'
            }
          });
          
          const http1Page = await http1Context.newPage();
          
          await http1Page.route('**/*', (route) => {
            const resourceType = route.request().resourceType();
            if (['image', 'font', 'media'].includes(resourceType)) {
              route.abort();
            } else {
              route.continue();
            }
          });
          
          await http1Page.goto(url, { 
            waitUntil: 'domcontentloaded',
            timeout: Math.min(timeout, 8000)
          });
          
          const html = await http1Page.content();
          const content = this.parseContent(html);
          await http1Context.close();
          return qualityCleanText(content);
        } else {
          throw gotoError;
        }
      }

      // Wait for main content to load
      try {
        await page.waitForSelector('article, main, .content, .post-content, .entry-content', {
          timeout: 3000
        });
      } catch {
        console.log(`[BrowserExtractor] No main content selector found, proceeding anyway`);
      }

      // Extract content using the best selector for this page
      const html = await page.content();
      
      // Use Playwright locators for better content extraction
      const selector = getBestContentSelector(html);
      console.log(`[BrowserExtractor] Using best selector: ${selector}`);
      
      let mainContent = '';
      try {
        mainContent = extractVisibleText(html, selector);
      } catch (_parseError: unknown) {
        console.log(`[BrowserExtractor] Selector parsing failed, using body content`);
        mainContent = extractVisibleText(html, 'body');
      }

      await context.close();
      
      // Clean and validate the extracted content
      return qualityCleanText(mainContent);

    } catch (error) {
      console.error(`[BrowserExtractor] Browser extraction failed for ${url}:`, error);
      throw error;
    } finally {
      // Every exit path closes the context (it leaked on any goto/parse error before).
      await context.close().catch(() => {});
    }
  }

  private shouldUseBrowser(error: any, url: string): boolean {
    // Conditions where browser is likely to succeed where axios failed
    const indicators = [
      // HTTP status codes that suggest bot detection
      error.response?.status === 403,
      error.response?.status === 429,
      error.response?.status === 503,
      
      // Error messages suggesting JS requirement
      error.message?.includes('timeout'),
      error.message?.includes('Access denied'),
      error.message?.includes('Forbidden'),
      error.message?.includes('Low quality content detected'),
      
      // Response content suggesting bot detection
      error.response?.data?.includes('Please enable JavaScript'),
      error.response?.data?.includes('captcha'),
      error.response?.data?.includes('unusual traffic'),
      error.response?.data?.includes('robot'),
      
      // Sites known to be JS-heavy
      url.includes('twitter.com'),
      url.includes('facebook.com'),
      url.includes('instagram.com'),
      url.includes('linkedin.com'),
      url.includes('reddit.com'),
      url.includes('medium.com'),
    ];

    // GitHub raw URLs should NOT use browser fallback - they have direct API
    if (url.includes('raw.githubusercontent.com')) {
      return false;
    }

    // An SSRF refusal (initial URL, a redirect hop, or DNS rebinding to a
    // private address) must NEVER degrade into a browser fetch: Playwright does
    // not intercept server-side redirect hops, so the headless browser would
    // follow a public→loopback redirect we cannot police. Fail closed.
    if (error?.message?.includes(SSRF_BLOCK_MARKER)) {
      return false;
    }

    return indicators.some(indicator => indicator === true);
  }

  private isLowQualityContent(content: string): boolean {
    const lowQualityIndicators = [
      content.length < 100,
      content.includes('Please enable JavaScript'),
      content.includes('Access Denied'),
      content.includes('403 Forbidden'),
      content.includes('captcha'),
      content.includes('unusual traffic'),
      content.includes('robot'),
      content.trim() === '',
    ];

    return lowQualityIndicators.some(indicator => indicator === true);
  }

  private getRandomHeaders(): Record<string, string> {
    const browsers = [
      {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
        'sec-ch-ua': '"Not A(Brand";v="99", "Google Chrome";v="121", "Chromium";v="121"',
        'sec-ch-ua-platform': '"Windows"',
      },
      {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
        'sec-ch-ua': '"Not A(Brand";v="99", "Google Chrome";v="121", "Chromium";v="121"',
        'sec-ch-ua-platform': '"macOS"',
      },
      {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
        'sec-ch-ua': '"Not A(Brand";v="99", "Google Chrome";v="121", "Chromium";v="121"',
        'sec-ch-ua-platform': '"Linux"',
      }
    ];

    const browser = browsers[Math.floor(Math.random() * browsers.length)];
    
    return {
      ...browser,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
      'DNT': '1',
      'Connection': 'keep-alive',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Cache-Control': 'max-age=0',
      'sec-ch-ua-mobile': '?0',
    };
  }

  private getRandomUserAgent(): string {
    const userAgents = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:122.0) Gecko/20100101 Firefox/122.0',
    ];
    
    return userAgents[Math.floor(Math.random() * userAgents.length)];
  }

  async extractContentForResults(
    results: SearchResult[],
    targetCount: number = results.length,
    maxContentLength?: number,
    _sessionId?: string
  ): Promise<SearchResult[]> {
    console.log(`[EnhancedContentExtractor] Processing up to ${results.length} results to get ${targetCount} non-PDF results`);
    
    // Filter out PDF files first
    const nonPdfResults = results.filter(result => !isPdfUrl(result.url));
    const resultsToProcess = nonPdfResults.slice(0, Math.min(targetCount * 2, 10)); // Process extra to account for failures
    
    // Bound concurrency so a single search doesn't fan out into N concurrent
    // browser launches. Default 3 keeps per-host pressure low; tune via
    // EXTRACT_CONCURRENCY for environments with more headroom.
    const concurrency = Math.max(1, parseInt(process.env.EXTRACT_CONCURRENCY || '3', 10));
    const extractLimit = pLimit(concurrency);

    console.log(`[EnhancedContentExtractor] Processing ${resultsToProcess.length} non-PDF results (concurrency=${concurrency})`);

    // Process results with bounded concurrency and per-call timeout
    const extractionPromises = resultsToProcess.map((result) => extractLimit(async (): Promise<SearchResult> => {
      try {
        // Use a race condition with timeout to prevent hanging - increased timeout for reliability
        const extractionPromise = this.extractContent({ 
          url: result.url, 
          timeout: 8000 // Increased timeout from 6s to 8s for more reliable extraction
        });
        
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Content extraction timeout')), 10000);
        });
        
        const contentObj = await Promise.race([extractionPromise, timeoutPromise]);
        const content = typeof contentObj === 'string' ? contentObj : contentObj.content;
        const cleanedContent = cleanText(content);
        
        // Manually apply maxContentLength if provided
        const finalContent = maxContentLength && cleanedContent.length > maxContentLength
          ? cleanedContent.substring(0, maxContentLength)
          : cleanedContent;
        
        // Validate content quality
        const qualityResult = scoreContentQuality(finalContent);
        if (!qualityResult.isValid) {
          console.log(`[EnhancedContentExtractor] Content quality check failed for ${result.url}`);
          throw new Error('Low quality content');
        }
        
        console.log(`[EnhancedContentExtractor] Successfully extracted: ${result.url} (${qualityResult.wordCount} words, score: ${qualityResult.score.toFixed(2)})`);
        return {
          ...result,
          fullContent: qualityResult.content,
          contentPreview: getContentPreview(qualityResult.content),
          wordCount: qualityResult.wordCount,
          timestamp: generateTimestamp(),
          fetchStatus: 'success' as const,
        };
      } catch (error) {
        console.log(`[EnhancedContentExtractor] Failed to extract: ${result.url} - ${error instanceof Error ? error.message : 'Unknown error'}`);
        return {
          ...result,
          fullContent: '',
          contentPreview: '',
          wordCount: 0,
          timestamp: generateTimestamp(),
          fetchStatus: 'error' as const,
          error: this.getSpecificErrorMessage(error),
        };
      }
    }));

    // Wait for all extractions to complete
    const allResults = await Promise.all(extractionPromises);
    
    // Return successful results first, up to targetCount
    const successfulResults = allResults.filter(r => r.fetchStatus === 'success');
    const failedResults = allResults.filter(r => r.fetchStatus === 'error');
    
    // Combine successful and failed results, prioritizing successful ones
    const enhancedResults = [
      ...successfulResults.slice(0, targetCount),
      ...failedResults.slice(0, Math.max(0, targetCount - successfulResults.length))
    ].slice(0, targetCount);
    
    console.log(`[EnhancedContentExtractor] Completed processing ${resultsToProcess.length} results, extracted ${successfulResults.length} successful/${failedResults.length} failed`);
    return enhancedResults;
  }

  private parseContent(html: string): string {
    try {
      const $ = cheerio.load(html);
      
      // 1. Identify the best content area first to reduce noise
      const bestSelector = getBestContentSelector(html);
      const $contentArea = $(bestSelector).first();
      
      // If we can't find a specific content area, we'll fallback to body, 
      // but we'll still clean it up.
      const target = $contentArea.length > 0 ? $contentArea : $('body').first();
      const find = scopedFind($, target);

      // 2. Remove non-content elements within the target area
      removeAll(find('script, style, noscript, iframe, img, video, audio, canvas, svg, object, embed, applet, form, input, textarea, select, button, label, fieldset, legend, optgroup, option'));
      
      // 3. Remove structural noise (nav, header, footer, etc.)
      removeAll(find('nav, header, footer, .nav, .header, .footer, .sidebar, .menu, .breadcrumb, aside, .ad, .advertisement, .ads, .advertisement-container, .social-share, .share-buttons, .comments, .comment-section, .related-posts, .recommendations, .newsletter-signup, .cookie-notice, .privacy-notice, .terms-notice, .disclaimer, .legal, .copyright, .meta, .metadata, .author-info, .publish-date, .tags, .categories, .navigation, .pagination, .search-box, .search-form, .login-form, .signup-form, .newsletter, .popup, .modal, .overlay, .tooltip, .toolbar, .ribbon, .banner, .promo, .sponsored, .affiliate, .tracking, .analytics, .pixel, .beacon'));
      
      // 4. Remove common ad/tracking classes/IDs
      removeAll(find('[class*="ad"], [class*="ads"], [class*="advertisement"], [class*="tracking"], [class*="analytics"], [class*="pixel"], [class*="beacon"], [class*="sponsored"], [class*="affiliate"], [class*="promo"], [class*="banner"], [class*="popup"], [class*="modal"], [class*="overlay"], [class*="tooltip"], [class*="toolbar"], [class*="ribbon"]'));
      removeAll(find('[id*="ad"], [id*="ads"], [id*="advertisement"], [id*="tracking"], [id*="analytics"], [id*="pixel"], [id*="beacon"], [id*="sponsored"], [id*="affiliate"], [id*="promo"], [id*="banner"], [id*="popup"], [id*="modal"], [id*="overlay"], [id*="sidebar"], [id*="navigation"], [id*="menu"], [id*="footer"], [id*="header"]'));
      
      // 5. Remove image-related elements
      removeAll(find('picture, source, figure, figcaption, .image, .img, .photo, .picture, .media, .gallery, .slideshow, .carousel'));
      
      // 6. Extract text with structural cues
      // We'll manually build a simplified markdown-like text to preserve some structure
      let extractedText = '';
      
       find('h1, h2, h3, h4, h5, h6, p, li, a').each((_, el) => {
         const $el = $(el);
         const tag = (el as any).tagName.toLowerCase();
         const text = $el.text().trim();
        
        if (!text) return;

        if (tag.startsWith('h')) {
          const level = parseInt(tag.substring(1));
          extractedText += `\n\n${'#'.repeat(level)} ${text}\n`;
        } else if (tag === 'li') {
          extractedText += `\n* ${text}`;
        } else if (tag === 'p') {
          extractedText += `\n${text}\n`;
        } else if (tag === 'a') {
          const href = $el.attr('href');
          extractedText += href ? ` [${text}](${href}) ` : ` ${text} `;
        } else {
          extractedText += ` ${text} `;
        }
      });

      return extractedText.replace(/\n\s*\n/g, '\n\n').trim();

    } catch (error) {
      console.log('[EnhancedContentExtractor] parseContent error:', error);
      // Fallback to basic text extraction if complex parsing fails
      return html.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
                .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
                .replace(/<[^>]+>/g, ' ')
                .trim();
    }
  }

  private getSpecificErrorMessage(error: unknown): string {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNABORTED') {
        return 'Request timeout';
      }
      if (error.response?.status === 403) {
        return '403 Forbidden - Access denied';
      }
      if (error.response?.status === 404) {
        return '404 Not found';
      }
      if (error.message.includes('maxContentLength')) {
        return 'Content too long';
      }
      if (error.response?.status) {
        return `HTTP ${error.response.status}: ${error.message}`;
      }
      return `Network error: ${error.message}`;
    }
    
    return error instanceof Error ? error.message : 'Unknown error';
  }

  async closeAll(): Promise<void> {
    await this.browserPool.closeAll();
  }
}