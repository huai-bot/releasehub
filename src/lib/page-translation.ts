import { TranslationError } from './assistant';
import type { TranslationStyle } from './types';

// Explicit translatable containers and elements across all ReleaseHub workspaces.
const prose = [
  '[data-translate="prose"]',
  '.release-markdown',
  '.repo-description',
  '.upstream-summary',
  '.official-text',
  '.game-copy > strong',
  '.game-copy > span',
  '#game-heading',
  '.attachment-row > span',
  '.feed-summary',
  '.feed-body',
  '.update-notes',
  '.release-title > span',
  '.activity-summary',
  '.activity-row div > p',
  '.active-list-info > p',
].join(',');

const excluded = [
  'pre', 'code', 'kbd', 'samp', 'svg', 'script', 'style', 'form',
  'input', 'textarea', 'select',
  '[contenteditable]', '[hidden]', '[aria-hidden="true"]',
  '.local-note', '.local-note-summary', '.mono', '.original-name',
  '[data-rh-no-translate]', '[data-rh-translation]',
].join(',');

const chromeExcluded = [
  excluded,
  'nav', 'button', 'header.page-heading', '.list-toolbar', '.github-tabs',
  '.github-account', '.github-controls', '.segmented-tabs', '.repo-meta',
  '.repo-statline', '.repo-topics', '.version-summary', '.version-transition',
  '.asset-file', '.update-source', '.update-file', '.assistant-dock',
  '.activity-row div > p > strong',
].join(',');

const blockSelector = 'h1,h2,h3,h4,h5,h6,p,li,blockquote,td,th,dt,dd,figcaption,summary';
const fallbackBlockSelector = 'p,li,blockquote,td,th,dd,figcaption';
const nestedContainerSelector = 'ul,ol,blockquote,table,p,h1,h2,h3,h4,h5,h6,li,dt,dd';

const maxAiBatchChars = 1000;
const maxAiBatchItems = 8;
const maxFastBatchChars = 2400;
const maxFastBatchItems = 24;
const maxPiece = 700;
const maxPage = 120_000;
const maxNodes = 1500;
const maxCacheLookup = 500;

export function readingRoot(doc: Document): Element | null {
  const main = doc.querySelector('#main-content:not([hidden])') ?? doc.querySelector('#main-content');
  return doc.querySelector('.detail-panel') ?? main?.querySelector('.github-detail') ?? main;
}

export function readingRoots(doc: Document): Element[] {
  const roots: Element[] = [];
  const detail = doc.querySelector('.detail-panel');
  if (detail) roots.push(detail);
  const main = doc.querySelector('#main-content:not([hidden])') ?? doc.querySelector('#main-content');
  if (main && !roots.includes(main)) roots.push(main);
  return roots;
}

function isHiddenAncestor(el: Element | null): boolean {
  return !!el?.closest('[hidden],[aria-hidden="true"]');
}

function isUsefulProse(text: string): boolean {
  if (!text || !/\p{L}/u.test(text)) return false;
  if (/^(?:https?:\/\/|www\.)\S+$/i.test(text)) return false;
  if (/^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?$/i.test(text)) return false;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text)) return false;
  return true;
}

function looksForeignForTarget(text: string, language: string): boolean {
  if (!isUsefulProse(text)) return false;
  if (language === '简体中文' || language === '繁體中文') {
    // At least two Latin words or Japanese/Korean script before fallback picks up untagged blocks.
    return /[A-Za-z]{2,}[^A-Za-z\u4e00-\u9fff]{1,4}[A-Za-z]{2,}/.test(text) || /[\u3040-\u30ff\uac00-\ud7af]/.test(text);
  }
  if (language === 'English') {
    return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text);
  }
  return /[A-Za-z]{2,}\s+[A-Za-z]{2,}|[\u4e00-\u9fff]/.test(text);
}

interface VisualRank {
  group: number;
  band: number;
  left: number;
  order: number;
}

function measureVisualRank(el: Element | null, order: number): VisualRank {
  if (!el || typeof el.getBoundingClientRect !== 'function') {
    return { group: 0, band: 0, left: 0, order };
  }
  const rect = el.getBoundingClientRect();
  const measured = rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0;
  if (!measured) return { group: 0, band: 0, left: 0, order };
  // Translate viewport & downward content from top to bottom first; scrolled-above content follows.
  const group = rect.bottom < -40 ? 1 : 0;
  const band = Math.floor(rect.top / 24);
  return { group, band, left: Math.round(rect.left), order };
}

function compareVisualRank(a: VisualRank, b: VisualRank): number {
  return (a.group - b.group) || (a.band - b.band) || (a.left - b.left) || (a.order - b.order);
}

function collectTextNodes(roots: Element[], language?: string, skip?: Set<Text>) {
  const raw: { node: Text; rank: VisualRank }[] = [];
  const seen = new Set<Text>();
  let length = 0, truncated = false, order = 0;

  const pushNode = (node: Text, checkForeign: boolean): boolean => {
    if (seen.has(node) || skip?.has(node)) return false;
    const parent = node.parentElement;
    if (!parent || isHiddenAncestor(parent)) return false;
    if (parent.closest(checkForeign ? chromeExcluded : excluded)) return false;
    if (parent.matches('strong') && parent.parentElement?.closest('.activity-row')) return false;
    const text = node.textContent?.trim() || '';
    if (checkForeign ? !looksForeignForTarget(text, language ?? '简体中文') : !isUsefulProse(text)) return false;
    if (length + text.length > maxPage || raw.length >= maxNodes) {
      truncated = true;
      return true;
    }
    seen.add(node);
    raw.push({ node, rank: measureVisualRank(parent, order++) });
    length += text.length;
    return false;
  };

  outer: for (const root of roots) {
    if (isHiddenAncestor(root)) continue;
    for (const el of root.querySelectorAll(prose)) {
      if (isHiddenAncestor(el) || el.closest(excluded) || el.parentElement?.closest(prose)) continue;
      const walker = root.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
        if (pushNode(cur as Text, false)) break outer;
      }
    }
    if (language) {
      for (const el of root.querySelectorAll(fallbackBlockSelector)) {
        if (isHiddenAncestor(el) || el.closest(chromeExcluded) || el.closest(prose)) continue;
        const walker = root.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
          if (pushNode(cur as Text, true)) break outer;
        }
      }
    }
  }

  raw.sort((a, b) => compareVisualRank(a.rank, b.rank));
  return { nodes: raw.map(r => r.node), truncated };
}

interface BilingualTarget {
  host: Element;
  source: string;
  placement: 'append' | 'after' | 'before-nested';
  anchor?: Element;
  rank: VisualRank;
}

function collectOwnReadableText(host: Element): { text: string; firstNested?: Element } {
  const parts: string[] = [];
  let firstNested: Element | undefined;

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const val = node.textContent ?? '';
      if (val) parts.push(val);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el !== host) {
      if (el.matches(excluded)) return;
      if (el.matches('strong') && host.closest('.activity-row')) return;
      if (el.matches(nestedContainerSelector)) {
        if (!firstNested) firstNested = el;
        return;
      }
    }
    for (const child of el.childNodes) visit(child);
  };

  visit(host);
  return { text: parts.join('').replace(/\s+/g, ' ').trim(), firstNested };
}

function collectBlocks(roots: Element[], language?: string, skip?: Set<Element>) {
  const blocks: BilingualTarget[] = [];
  const seen = new Set<Element>();
  let length = 0, truncated = false, order = 0;

  const pushHost = (
    host: Element,
    placement: BilingualTarget['placement'],
    text: string,
    checkForeign: boolean,
    anchor?: Element,
  ) => {
    if (seen.has(host)) return false;
    if (skip?.has(host)) { seen.add(host); return false; }
    if (isHiddenAncestor(host)) return false;
    if (checkForeign ? !looksForeignForTarget(text, language ?? '简体中文') : !isUsefulProse(text)) return false;
    if (length + text.length > maxPage || blocks.length >= maxNodes) {
      truncated = true;
      return true;
    }
    seen.add(host);
    blocks.push({ host, source: text, placement, anchor, rank: measureVisualRank(host, order++) });
    length += text.length;
    return false;
  };

  outer: for (const root of roots) {
    if (isHiddenAncestor(root)) continue;
    for (const el of root.querySelectorAll(prose)) {
      if (isHiddenAncestor(el) || el.closest(excluded) || el.parentElement?.closest(prose)) continue;
      const descendants = [...el.querySelectorAll(blockSelector)].filter(b => !b.closest(excluded) && !isHiddenAncestor(b));
      if (descendants.length > 0) {
        for (const b of descendants) {
          const { text, firstNested } = collectOwnReadableText(b);
          const placement: BilingualTarget['placement'] = firstNested ? 'before-nested' : 'append';
          if (pushHost(b, placement, text, false, firstNested)) break outer;
        }
      } else {
        const { text } = collectOwnReadableText(el);
        const afterHost = el.matches('.feed-body,.feed-summary,.game-copy>span,.game-copy>strong,.attachment-row>span,.release-title>span,.activity-summary');
        if (pushHost(el, afterHost ? 'after' : 'append', text, false)) break outer;
      }
    }
    if (language) {
      for (const b of root.querySelectorAll(fallbackBlockSelector)) {
        if (isHiddenAncestor(b) || b.closest(chromeExcluded) || b.closest(prose)) continue;
        const { text, firstNested } = collectOwnReadableText(b);
        const placement: BilingualTarget['placement'] = firstNested ? 'before-nested' : 'append';
        if (pushHost(b, placement, text, true, firstNested)) break outer;
      }
    }
  }

  blocks.sort((a, b) => compareVisualRank(a.rank, b.rank));
  return { blocks, truncated };
}

export function pieces(text: string, limit = maxPiece) {
  const out: string[] = [];
  while (text.length > limit) {
    const start = text.slice(0, limit);
    const cut = Math.max(start.lastIndexOf('\n'), start.lastIndexOf('. '), start.lastIndexOf('。'), start.lastIndexOf(' '));
    const i = cut > limit / 2 ? cut + 1 : limit - (/[\uD800-\uDBFF]$/.test(start) ? 1 : 0);
    if (text.slice(0, i).trim()) out.push(text.slice(0, i));
    text = text.slice(i);
  }
  if (text.trim()) out.push(text);
  return out;
}

export function packBatches(items: string[], maxChars = maxAiBatchChars, maxCount = maxAiBatchItems): string[][] {
  const batches: string[][] = [];
  let current: string[] = [], size = 0;
  for (const item of items) {
    if (current.length > 0 && (current.length >= maxCount || size + item.length > maxChars)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += item.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function clampConcurrency(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 4;
  return Math.min(4, Math.max(1, Math.round(value)));
}

export function pageContext(doc: Document) {
  const root = readingRoot(doc);
  return root ? collectTextNodes([root]).nodes.map(n => n.data.trim()).join('\n').slice(0, 8000) : '';
}

export type TranslateBatchFn = (texts: string[], language: string) => Promise<string[]>;
export type TranslationStage = 'cache' | 'mt' | 'ai';

export interface TranslationCacheAdapter {
  lookup(sources: string[], language: string): Promise<(string | null)[]>;
  save(entries: { source: string; translation: string }[], language: string): Promise<void>;
}

export interface TranslateOptions {
  concurrency?: number;
  style?: TranslationStyle;
  reuseCache?: boolean;
  cache?: TranslationCacheAdapter;
  fastTranslate?: TranslateBatchFn;
  aiAvailable?: boolean;
  incremental?: boolean;
  maxBatchChars?: number;
  maxBatchItems?: number;
}

type Patch = { node: Text; source: string; output: string; stage: TranslationStage };
type BilingualPatch = { host: Element; line: HTMLElement; source: string; stage: TranslationStage };

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function lookupPersistentCache(
  items: string[],
  language: string,
  cache?: TranslationCacheAdapter,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!cache || !items.length) return found;
  for (let i = 0; i < items.length; i += maxCacheLookup) {
    const slice = items.slice(i, i + maxCacheLookup);
    try {
      const hits = await cache.lookup(slice, language);
      if (Array.isArray(hits)) {
        slice.forEach((src, idx) => {
          const val = hits[idx];
          if (typeof val === 'string' && val.trim()) found.set(src, val.trim());
        });
      }
    } catch {
      // Cache read failure never blocks translation.
    }
  }
  return found;
}

export async function translateTextChunks(
  chunks: string[],
  language: string,
  translate: TranslateBatchFn,
  options: TranslateOptions = {},
  isCancelled: () => boolean = () => false,
  onBatchDone?: (items: string[], values: (string | null)[]) => void,
) {
  const concurrency = clampConcurrency(options.concurrency);
  const batches = packBatches(
    chunks,
    options.maxBatchChars ?? maxAiBatchChars,
    options.maxBatchItems ?? maxAiBatchItems,
  );
  let next = 0, extra = 0, warning = '', busyRetries = 0;
  let fatal: unknown = null;
  let completedBatches = 0;
  const results = new Map<string, string>();
  const recoverable = (e: unknown) => e instanceof TranslationError && (e.code === 'output_limit' || e.code === 'batch_format');

  const run = async (batch: string[], depth = 0): Promise<(string | null)[]> => {
    const empty = batch.map(() => null);
    if (isCancelled()) return empty;
    try {
      const result = await translate(batch, language);
      if (!Array.isArray(result) || result.length !== batch.length || result.some(s => typeof s !== 'string' || !s.trim())) {
        throw new TranslationError('batch_format', '模型返回的段落不完整。');
      }
      return result.map(s => s.trim());
    } catch (e) {
      if (isCancelled()) return empty;
      if (e instanceof TranslationError && e.code === 'busy' && busyRetries < 20) {
        busyRetries++;
        await wait(120);
        return run(batch, depth);
      }
      if (!recoverable(e)) throw e;
      if (depth >= 4 || extra >= 24 || (batch.length === 1 && batch[0].length < 120)) {
        warning = '部分段落没有收到完整译文，已保留可用译文。';
        return empty;
      }
      if (batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        const left = await retry(batch.slice(0, mid), depth);
        return [...left, ...await retry(batch.slice(mid), depth)];
      }
      const smaller = pieces(batch[0], Math.ceil(batch[0].length / 2));
      const translated: string[] = [];
      for (const part of smaller) {
        const [value] = await retry([part], depth);
        if (!value) return [null];
        translated.push(value);
      }
      return [translated.join(' ')];
    }
  };

  const retry = async (batch: string[], depth: number): Promise<(string | null)[]> => {
    if (extra >= 24) {
      warning = '部分段落没有收到完整译文，已保留可用译文。';
      return batch.map(() => null);
    }
    extra++;
    return run(batch, depth + 1);
  };

  const worker = async () => {
    while (!fatal && !isCancelled()) {
      const idx = next++;
      if (idx >= batches.length) return;
      const batch = batches[idx];
      try {
        const values = await run(batch);
        if (isCancelled()) return;
        batch.forEach((s, i) => {
          const val = values[i];
          if (val) results.set(s, val);
        });
        completedBatches++;
        onBatchDone?.(batch, values);
      } catch (e) {
        if (isCancelled()) return;
        if (!fatal) fatal = e;
        return;
      }
    }
  };

  const workers = Math.min(concurrency, batches.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return { results, warning, fatal, completedBatches };
}

export interface ExcerptPair {
  source: string;
  translation: string;
  stage: TranslationStage | 'original';
}

export async function translateExcerptProgressive(
  text: string,
  language: string,
  translate: TranslateBatchFn,
  options: TranslateOptions = {},
  isCancelled: () => boolean = () => false,
  onProgress?: (pairs: ExcerptPair[], phase: 'mt' | 'ai' | 'done') => void,
): Promise<ExcerptPair[]> {
  const paragraphs = text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  if (!paragraphs.length) return [];
  const plan = paragraphs.map(p => pieces(p));
  // Preserve top-to-bottom paragraph order for unique chunks.
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const parts of plan) {
    for (const part of parts) {
      if (!seen.has(part)) {
        seen.add(part);
        unique.push(part);
      }
    }
  }

  const reuseCache = options.reuseCache ?? true;
  const aiAvailable = options.aiAvailable ?? true;
  const aiAnswers = reuseCache ? await lookupPersistentCache(unique, language, options.cache) : new Map<string, string>();
  const mtAnswers = new Map<string, string>();

  const buildSnapshot = (): ExcerptPair[] =>
    paragraphs.map((source, idx) => {
      const parts = plan[idx];
      if (parts.every(p => aiAnswers.has(p))) {
        return { source, translation: parts.map(p => aiAnswers.get(p)!).join(' '), stage: 'ai' };
      }
      if (parts.some(p => aiAnswers.has(p) || mtAnswers.has(p))) {
        return {
          source,
          translation: parts.map(p => aiAnswers.get(p) ?? mtAnswers.get(p) ?? p).join(' '),
          stage: 'mt',
        };
      }
      return { source, translation: source, stage: 'original' };
    });

  if (aiAnswers.size > 0 && !isCancelled()) {
    onProgress?.(buildSnapshot(), 'mt');
  }

  const pending = unique.filter(s => !aiAnswers.has(s));
  if (!pending.length || isCancelled()) {
    const done = buildSnapshot();
    onProgress?.(done, 'done');
    return done;
  }

  const savePromises: Promise<void>[] = [];

  const mtTask = options.fastTranslate
    ? translateTextChunks(
        pending,
        language,
        options.fastTranslate,
        { concurrency: 4, maxBatchChars: maxFastBatchChars, maxBatchItems: maxFastBatchItems },
        () => isCancelled() || pending.every(s => aiAnswers.has(s)),
        (batch, values) => {
          if (isCancelled()) return;
          let updated = false;
          batch.forEach((src, idx) => {
            const val = values[idx];
            if (val && !aiAnswers.has(src)) {
              mtAnswers.set(src, val);
              updated = true;
            }
          });
          if (updated) onProgress?.(buildSnapshot(), 'mt');
        },
      )
    : Promise.resolve({ results: new Map<string, string>(), warning: '', fatal: null, completedBatches: 0 });

  const aiTask = aiAvailable
    ? translateTextChunks(
        pending,
        language,
        translate,
        options,
        isCancelled,
        (batch, values) => {
          if (isCancelled()) return;
          const entries: { source: string; translation: string }[] = [];
          batch.forEach((src, idx) => {
            const val = values[idx];
            if (val) {
              aiAnswers.set(src, val);
              entries.push({ source: src, translation: val });
            }
          });
          if (entries.length && options.cache && reuseCache) {
            savePromises.push(options.cache.save(entries, language).catch(() => {}));
          }
          if (entries.length) onProgress?.(buildSnapshot(), 'ai');
        },
      )
    : Promise.resolve({ results: new Map<string, string>(), warning: '', fatal: null, completedBatches: 0 });

  const [mtRes, aiRes] = await Promise.all([mtTask, aiTask]);
  await Promise.allSettled(savePromises);

  const anyTranslated = aiAnswers.size > 0 || mtAnswers.size > 0;
  if (!anyTranslated) {
    if (aiAvailable && aiRes.fatal) throw aiRes.fatal;
    if (!aiAvailable && mtRes.fatal) throw mtRes.fatal;
  }

  const finalPairs = buildSnapshot();
  onProgress?.(finalPairs, 'done');
  return finalPairs;
}

export async function translateExcerptPairs(
  text: string,
  language: string,
  translate: TranslateBatchFn,
  options: TranslateOptions = {},
  isCancelled: () => boolean = () => false,
): Promise<{ source: string; translation: string }[]> {
  const pairs = await translateExcerptProgressive(text, language, translate, options, isCancelled);
  return pairs.map(({ source, translation }) => ({ source, translation }));
}

export async function translateExcerptParallel(
  text: string,
  language: string,
  translate: TranslateBatchFn,
  options: TranslateOptions = {},
  isCancelled: () => boolean = () => false,
): Promise<string> {
  const pairs = await translateExcerptPairs(text, language, translate, options, isCancelled);
  if (!pairs.length) return text;
  return pairs.map(p => p.translation).join('\n\n');
}

export class PageTranslation {
  private token = 0;
  private patches = new Map<Text, Patch>();
  private bilingualLines = new Map<Element, BilingualPatch>();
  private aiCache = new Map<string, string>();
  private mtCache = new Map<string, string>();
  private applying = false;

  get isApplying() { return this.applying; }

  restore() {
    ++this.token;
    this.applying = true;
    try {
      for (const p of this.patches.values()) {
        if (p.node.data === p.output) p.node.data = p.source;
      }
      for (const b of this.bilingualLines.values()) {
        b.line.remove();
      }
    } finally {
      this.applying = false;
    }
    this.patches.clear();
    this.bilingualLines.clear();
  }

  clear() {
    this.restore();
    this.aiCache.clear();
    this.mtCache.clear();
  }

  private pruneDetached() {
    for (const [node, patch] of this.patches) {
      if (!node.isConnected || node.data !== patch.output) {
        this.patches.delete(node);
      }
    }
    for (const [host, patch] of this.bilingualLines) {
      if (!host.isConnected || !patch.line.isConnected || collectOwnReadableText(host).text !== patch.source) {
        patch.line.remove();
        this.bilingualLines.delete(host);
      }
    }
  }

  hasProse(doc: Document, language?: string): boolean {
    const roots = readingRoots(doc);
    return roots.length > 0 && collectTextNodes(roots, language).nodes.length > 0;
  }

  hasUntranslated(doc: Document, style: TranslationStyle = 'replace', language?: string): boolean {
    const roots = readingRoots(doc);
    if (!roots.length) return false;
    this.pruneDetached();
    if (style === 'bilingual') {
      const { blocks } = collectBlocks(roots, language);
      return blocks.some(b => !this.bilingualLines.has(b.host));
    }
    const { nodes } = collectTextNodes(roots, language);
    return nodes.some(n => !this.patches.has(n));
  }

  ownsNode(node: Node | null): boolean {
    if (!node) return false;
    if (node.nodeType === 3 && this.patches.has(node as Text)) return true;
    const el = node.nodeType === 1 ? node as Element : node.parentElement;
    return !!el?.closest('[data-rh-translation="1"]');
  }

  async apply(
    doc: Document,
    language: string,
    translate: TranslateBatchFn,
    progress: (done: number, total: number, stage?: TranslationStage) => void,
    options: TranslateOptions = {},
  ) {
    if (options.incremental) {
      ++this.token;
      this.pruneDetached();
    } else {
      this.restore();
    }

    const token = this.token;
    const roots = readingRoots(doc);
    if (!roots.length) throw new Error('当前没有可翻译的正文。');

    const style: TranslationStyle = options.style ?? 'replace';
    const reuseCache = options.reuseCache ?? true;
    const aiAvailable = options.aiAvailable ?? true;
    const valid = () => this.token === token && roots.some(r => r.isConnected);

    if (style === 'bilingual') {
      return this.runBilingual(doc, roots, language, translate, progress, options, reuseCache, aiAvailable, valid);
    }
    return this.runReplace(roots, language, translate, progress, options, reuseCache, aiAvailable, valid);
  }

  private cacheKey(language: string, source: string) {
    return `${language}\u0000${source}`;
  }

  private rememberAi(language: string, source: string, value: string) {
    const k = this.cacheKey(language, source);
    this.aiCache.set(k, value);
    if (this.aiCache.size > 1200) this.aiCache.delete(this.aiCache.keys().next().value!);
  }

  private rememberMt(language: string, source: string, value: string) {
    const k = this.cacheKey(language, source);
    this.mtCache.set(k, value);
    if (this.mtCache.size > 1200) this.mtCache.delete(this.mtCache.keys().next().value!);
  }

  private resolveMemory(unique: string[], language: string, reuseCache: boolean) {
    const aiAnswers = new Map<string, string>();
    const mtAnswers = new Map<string, string>();
    const missingAi: string[] = [];
    for (const s of unique) {
      const k = this.cacheKey(language, s);
      const aiHit = reuseCache ? this.aiCache.get(k) : undefined;
      if (aiHit !== undefined) {
        aiAnswers.set(s, aiHit);
      } else {
        missingAi.push(s);
        const mtHit = this.mtCache.get(k);
        if (mtHit !== undefined) mtAnswers.set(s, mtHit);
      }
    }
    return { aiAnswers, mtAnswers, missingAi };
  }

  private async runTwoStage(
    unique: string[],
    language: string,
    translate: TranslateBatchFn,
    options: TranslateOptions,
    reuseCache: boolean,
    aiAvailable: boolean,
    valid: () => boolean,
    hasActiveTargets: () => boolean,
    onAnswersUpdated: (aiAnswers: Map<string, string>, mtAnswers: Map<string, string>, stage: TranslationStage) => void,
  ) {
    const { aiAnswers, mtAnswers, missingAi } = this.resolveMemory(unique, language, reuseCache);
    if (reuseCache && options.cache && missingAi.length) {
      const diskHits = await lookupPersistentCache(missingAi, language, options.cache);
      for (const [src, val] of diskHits) {
        aiAnswers.set(src, val);
        this.rememberAi(language, src, val);
      }
    }
    if (!valid()) return null;

    onAnswersUpdated(aiAnswers, mtAnswers, 'cache');

    const pendingAi = unique.filter(s => !aiAnswers.has(s));
    if (!pendingAi.length || !hasActiveTargets()) {
      return { warning: '', fatal: null as unknown };
    }

    const pendingMt = pendingAi.filter(s => !mtAnswers.has(s));
    const savePromises: Promise<void>[] = [];

    const mtPromise = options.fastTranslate && pendingMt.length
      ? translateTextChunks(
          pendingMt,
          language,
          options.fastTranslate,
          { concurrency: 4, maxBatchChars: maxFastBatchChars, maxBatchItems: maxFastBatchItems },
          () => !hasActiveTargets() || pendingMt.every(s => aiAnswers.has(s)),
          (batch, values) => {
            if (!valid()) return;
            let changed = false;
            batch.forEach((src, i) => {
              const val = values[i];
              if (val && !aiAnswers.has(src)) {
                mtAnswers.set(src, val);
                this.rememberMt(language, src, val);
                changed = true;
              }
            });
            if (changed) onAnswersUpdated(aiAnswers, mtAnswers, 'mt');
          },
        )
      : Promise.resolve({ results: new Map<string, string>(), warning: '', fatal: null as unknown, completedBatches: 0 });

    const aiPromise = aiAvailable
      ? translateTextChunks(
          pendingAi,
          language,
          translate,
          options,
          () => !hasActiveTargets(),
          (batch, values) => {
            if (!valid()) return;
            const toPersist: { source: string; translation: string }[] = [];
            batch.forEach((src, i) => {
              const val = values[i];
              if (!val) return;
              aiAnswers.set(src, val);
              if (reuseCache) this.rememberAi(language, src, val);
              toPersist.push({ source: src, translation: val });
            });
            if (toPersist.length && options.cache && reuseCache) {
              savePromises.push(options.cache.save(toPersist, language).catch(() => {}));
            }
            if (toPersist.length) onAnswersUpdated(aiAnswers, mtAnswers, 'ai');
          },
        )
      : Promise.resolve({ results: new Map<string, string>(), warning: '', fatal: null as unknown, completedBatches: 0 });

    const [mtRes, aiRes] = await Promise.all([mtPromise, aiPromise]);
    await Promise.allSettled(savePromises);
    if (!valid()) return null;

    if (aiAvailable) {
      if (aiRes.fatal) {
        const msg = aiRes.fatal instanceof Error ? aiRes.fatal.message : String(aiRes.fatal);
        // If MT already painted content, degrade gracefully to a warning instead of failing the page.
        if (mtAnswers.size > 0 || aiAnswers.size > 0) {
          return { warning: mtAnswers.size > 0 && aiAnswers.size === 0 ? `AI 精翻未完成（${msg}），当前显示快速机翻。` : msg, fatal: aiRes.fatal };
        }
        return { warning: msg, fatal: aiRes.fatal };
      }
      return { warning: aiRes.warning, fatal: null };
    }

    if (mtRes.fatal) {
      const msg = mtRes.fatal instanceof Error ? mtRes.fatal.message : String(mtRes.fatal);
      return { warning: msg, fatal: mtRes.fatal };
    }
    return { warning: mtRes.warning, fatal: null };
  }

  private async runReplace(
    roots: Element[],
    language: string,
    translate: TranslateBatchFn,
    progress: (done: number, total: number, stage?: TranslationStage) => void,
    options: TranslateOptions,
    reuseCache: boolean,
    aiAvailable: boolean,
    valid: () => boolean,
  ) {
    const skip = options.incremental ? new Set(this.patches.keys()) : undefined;
    const { nodes, truncated } = collectTextNodes(roots, options.incremental || options.fastTranslate ? language : undefined, skip);
    if (!nodes.length) {
      if (options.incremental && this.patches.size > 0) {
        return { count: this.patches.size, evaluated: this.patches.size, truncated: false, warning: '' };
      }
      throw new Error(truncated ? '此段正文过长，请选取一部分文字询问 AI。' : '此页没有可翻译的正文。请打开仓库简介、README 或更新说明。');
    }

    const entries = nodes.map(node => ({ node, source: node.data, parts: pieces(node.data.trim()) }));
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      for (const p of entry.parts) {
        if (!seen.has(p)) {
          seen.add(p);
          unique.push(p);
        }
      }
    }

    const stageByNode = new Map<Text, TranslationStage>();
    let evaluatedCount = 0;
    let changedCount = 0;

    const canTouch = (entry: typeof entries[number]) => {
      if (!roots.some(r => r.contains(entry.node))) return false;
      const existing = this.patches.get(entry.node);
      return existing ? entry.node.data === existing.output : entry.node.data === entry.source;
    };

    const render = (aiAnswers: Map<string, string>, mtAnswers: Map<string, string>, stage: TranslationStage) => {
      this.applying = true;
      try {
        for (const entry of entries) {
          const { node, source, parts } = entry;
          const prevStage = stageByNode.get(node);
          if (prevStage === 'ai' || !canTouch(entry)) continue;

          const allAi = parts.every(s => aiAnswers.has(s));
          const hasAnyMtOrAi = parts.every(s => aiAnswers.has(s) || mtAnswers.has(s));
          if (!allAi && !hasAnyMtOrAi) continue;

          const nextStage: TranslationStage = allAi ? 'ai' : 'mt';
          if (prevStage === 'mt' && nextStage === 'mt') continue;

          const body = parts.map(s => aiAnswers.get(s) ?? mtAnswers.get(s) ?? s).join(' ');
          const output = (source.match(/^\s*/)?.[0] || '') + body + (source.match(/\s*$/)?.[0] || '');

          if (!prevStage) {
            evaluatedCount++;
            if (output !== source) changedCount++;
          } else if (this.patches.get(node)?.output === source && output !== source) {
            changedCount++;
          }

          if (node.data !== output) node.data = output;
          stageByNode.set(node, nextStage);
          this.patches.set(node, { node, source, output, stage: nextStage });
        }
      } finally {
        this.applying = false;
      }
      const doneCount = aiAvailable
        ? unique.filter(s => aiAnswers.has(s)).length || unique.filter(s => mtAnswers.has(s)).length
        : unique.filter(s => mtAnswers.has(s) || aiAnswers.has(s)).length;
      progress(doneCount, unique.length, stage);
    };

    const hasActiveTargets = () =>
      valid() && entries.some(e => stageByNode.get(e.node) !== 'ai' && canTouch(e));

    const outcome = await this.runTwoStage(
      unique,
      language,
      translate,
      options,
      reuseCache,
      aiAvailable,
      valid,
      hasActiveTargets,
      render,
    );
    if (!outcome || !valid()) return null;

    if (outcome.fatal && evaluatedCount === 0) throw outcome.fatal;
    if (evaluatedCount === 0 && outcome.warning) {
      throw new Error('没有收到完整译文。请在翻译设置中检查模型或机翻设置后重试。');
    }
    return evaluatedCount ? { count: changedCount, evaluated: evaluatedCount, truncated, warning: outcome.warning } : null;
  }

  private async runBilingual(
    doc: Document,
    roots: Element[],
    language: string,
    translate: TranslateBatchFn,
    progress: (done: number, total: number, stage?: TranslationStage) => void,
    options: TranslateOptions,
    reuseCache: boolean,
    aiAvailable: boolean,
    valid: () => boolean,
  ) {
    const skip = options.incremental ? new Set(this.bilingualLines.keys()) : undefined;
    const { blocks, truncated } = collectBlocks(roots, options.incremental || options.fastTranslate ? language : undefined, skip);
    if (!blocks.length) {
      if (options.incremental && this.bilingualLines.size > 0) {
        return { count: this.bilingualLines.size, evaluated: this.bilingualLines.size, truncated: false, warning: '' };
      }
      throw new Error(truncated ? '此段正文过长，请选取一部分文字询问 AI。' : '此页没有可翻译的正文。请打开仓库简介、README 或更新说明。');
    }

    const entries = blocks.map(b => ({ ...b, parts: pieces(b.source) }));
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      for (const p of entry.parts) {
        if (!seen.has(p)) {
          seen.add(p);
          unique.push(p);
        }
      }
    }

    const stageByHost = new Map<Element, TranslationStage>();
    let evaluatedCount = 0;
    let changedCount = 0;

    const ready = (entry: typeof entries[number]) =>
      roots.some(r => r.contains(entry.host)) && entry.host.isConnected;

    const render = (aiAnswers: Map<string, string>, mtAnswers: Map<string, string>, stage: TranslationStage) => {
      this.applying = true;
      try {
        for (const entry of entries) {
          const prevStage = stageByHost.get(entry.host);
          if (prevStage === 'ai' || !ready(entry)) continue;

          const allAi = entry.parts.every(s => aiAnswers.has(s));
          const hasAnyMtOrAi = entry.parts.every(s => aiAnswers.has(s) || mtAnswers.has(s));
          if (!allAi && !hasAnyMtOrAi) continue;

          const nextStage: TranslationStage = allAi ? 'ai' : 'mt';
          if (prevStage === 'mt' && nextStage === 'mt') continue;

          const output = entry.parts.map(s => aiAnswers.get(s) ?? mtAnswers.get(s) ?? s).join(' ').trim();
          if (!prevStage) evaluatedCount++;

          const existing = this.bilingualLines.get(entry.host);
          if (output && output !== entry.source) {
            if (existing && existing.line.isConnected) {
              existing.line.textContent = output;
              existing.line.setAttribute('data-rh-stage', nextStage);
              existing.stage = nextStage;
            } else {
              const line = doc.createElement('span');
              line.className = 'rh-bilingual-line';
              line.setAttribute('data-rh-translation', '1');
              line.setAttribute('data-rh-stage', nextStage);
              line.textContent = output;
              if (entry.placement === 'after') entry.host.after(line);
              else if (entry.placement === 'before-nested' && entry.anchor && entry.anchor.parentElement === entry.host) entry.anchor.before(line);
              else entry.host.append(line);
              this.bilingualLines.set(entry.host, { host: entry.host, line, source: entry.source, stage: nextStage });
              changedCount++;
            }
          }
          stageByHost.set(entry.host, nextStage);
        }
      } finally {
        this.applying = false;
      }
      const doneCount = aiAvailable
        ? unique.filter(s => aiAnswers.has(s)).length || unique.filter(s => mtAnswers.has(s)).length
        : unique.filter(s => mtAnswers.has(s) || aiAnswers.has(s)).length;
      progress(doneCount, unique.length, stage);
    };

    const hasActiveTargets = () =>
      valid() && entries.some(e => stageByHost.get(e.host) !== 'ai' && ready(e));

    const outcome = await this.runTwoStage(
      unique,
      language,
      translate,
      options,
      reuseCache,
      aiAvailable,
      valid,
      hasActiveTargets,
      render,
    );
    if (!outcome || !valid()) return null;

    if (outcome.fatal && evaluatedCount === 0) throw outcome.fatal;
    if (evaluatedCount === 0 && outcome.warning) {
      throw new Error('没有收到完整译文。请在翻译设置中检查模型或机翻设置后重试。');
    }
    return evaluatedCount ? { count: changedCount, evaluated: evaluatedCount, truncated, warning: outcome.warning } : null;
  }

  isCurrent(doc: Document) {
    const roots = readingRoots(doc);
    if (!roots.length) return false;
    for (const p of this.patches.values()) {
      if (roots.some(r => r.contains(p.node)) && p.node.data === p.output) return true;
    }
    for (const b of this.bilingualLines.values()) {
      if (roots.some(r => r.contains(b.line)) && b.line.isConnected) return true;
    }
    return false;
  }
}
