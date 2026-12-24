import * as cheerio from 'cheerio';

/** The tree links @types/cheerio leaves out or marks as never null. */
export interface TreeNode { parent: TreeNode | null; prev: TreeNode | null; next: TreeNode | null; children?: TreeNode[] }

// Blink and WebKit stop nesting at 512 levels too (kMaximumHTMLParserDOMTreeDepth), so no page a browser shows needs more.
const maxDepth = parseInt(process.env.MAX_HTML_DEPTH || '512', 10);

/**
 * The only way this server turns a page into a tree. cheerio 1.2.0 searches it with domutils 3, whose
 * cost grows with the square of the nesting and whose text functions recurse once per level
 * (GHSA-42h4-gpjh-8xhf, GHSA-f3vc-4w2g-4762, GHSA-qx47-vpjg-465w): 20,000 nested tags, 140 KB, held
 * the only thread for 8 s. There is no fix for domutils 3, so the depth is capped here.
 */
export function loadHtml(html: string, options?: cheerio.CheerioParserOptions): cheerio.Root {
  const $ = cheerio.load(html, options);
  capDepth($.root().get(0) as unknown as TreeNode, maxDepth);
  return $;
}

/**
 * Below `limit` levels, an element that itself holds more than `limit` levels hands its children to the ancestor
 * at the limit, in document order; a smaller subtree stays whole, so its paragraphs keep their text.
 * No node ends up deeper than twice the limit.
 */
export function capDepth(root: TreeNode, limit: number): void {
  let level = [root];
  for (let depth = 0; depth < limit && level.length > 0; depth++) {
    const below: TreeNode[] = [];
    for (const node of level) for (const child of node.children ?? []) if (child.children?.length) below.push(child);
    level = below;
  }
  for (const node of level) {
    const heights = subtreeHeights(node);
    const kept: TreeNode[] = [];
    const queue = [...node.children ?? []].reverse();
    for (let next = queue.pop(); next; next = queue.pop()) {
      kept.push(next);
      if ((heights.get(next) ?? 0) <= limit) continue;
      for (const child of [...next.children ?? []].reverse()) queue.push(child);
      next.children = [];
    }
    setChildren(node, kept);
  }
}

/** Levels below every node under `top`, without recursion. */
function subtreeHeights(top: TreeNode): Map<TreeNode, number> {
  const nodes = [top];
  for (let i = 0; i < nodes.length; i++) for (const child of nodes[i]?.children ?? []) nodes.push(child);
  const heights = new Map<TreeNode, number>();
  for (const node of nodes.reverse()) {
    let height = 0;
    for (const child of node.children ?? []) height = Math.max(height, 1 + (heights.get(child) ?? 0));
    heights.set(node, height);
  }
  return heights;
}

export function setChildren(parent: TreeNode, children: TreeNode[]): void {
  children.forEach((child, i) => {
    child.parent = parent;
    child.prev = children[i - 1] ?? null;
    child.next = children[i + 1] ?? null;
  });
  parent.children = children;
}
