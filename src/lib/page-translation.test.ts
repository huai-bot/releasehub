import {afterEach, describe, expect, it, vi} from 'vitest';
import {PageTranslation, pageContext, translateExcerptParallel} from './page-translation';
import {TranslationError} from './assistant';
const setPage = (html: string) => { document.body.innerHTML = `<main id="main-content">${html}</main>`; };
afterEach(() => document.body.replaceChildren());
describe('active page translation', () => {
  it('retains links, code, local notes and hidden text; switches back without a new request', async () => {
    setPage('<p class="repo-description">  Fix crashes </p><div class="release-markdown"><p><a href="#">Details</a> <code>npm ci</code></p><p hidden>private</p></div><p class="local-note repo-description">private note</p>');
    const link = document.querySelector('a'), html = document.body.innerHTML;
    expect(pageContext(document)).toBe('Fix crashes\nDetails');
    const session = new PageTranslation(), fn = vi.fn(async (texts: string[]) => texts.map(s => s === 'Details' ? '<img src=x>' : '修复崩溃'));
    await session.apply(document, '简体中文', fn, () => {});
    expect(document.querySelector('a')).toBe(link); expect(link?.textContent).toBe('<img src=x>'); expect(document.querySelector('img')).toBeNull();
    session.restore(); expect(document.body.innerHTML).toBe(html);
    await session.apply(document, '简体中文', fn, () => {}); expect(fn).toHaveBeenCalledTimes(1);
  });
  it('keeps completed paragraphs visible when a later request is denied, without replaying it', async () => {
    setPage('<article class="release-markdown">'+ Array.from({length:31}, (_,i)=>`<p>Test ${i%30} ${'a'.repeat(220)}</p>`).join('') + '</article>');
    const html = document.body.innerHTML, session = new PageTranslation(); let calls = 0;
    const result = await session.apply(document,'English', async texts => {
      calls++; expect(texts.length).toBeLessThanOrEqual(8); expect(texts.join('').length).toBeLessThanOrEqual(1000);
      if (calls === 2) { expect(document.querySelector('p')?.textContent).toMatch(/^t:/); throw new Error('服务拒绝授权'); }
      return texts.map(s => 't:' + s);
    }, () => {}, { concurrency: 1 });
    expect(calls).toBe(2); expect(result?.warning).toBe('服务拒绝授权');
    expect(document.querySelector('p')?.textContent).toMatch(/^t:/); expect(document.querySelector('p:nth-child(20)')?.textContent).toMatch(/^Test/);
    session.restore(); expect(document.body.innerHTML).toBe(html);
  });
  it('runs read-frog style batches concurrently up to 4 workers and reuses persistent cache for static titles', async () => {
    setPage('<article class="release-markdown"><h2 class="feed-summary">ReleaseHub</h2>' + Array.from({length: 16}, (_, i) => `<p>Entry ${i} ${'b'.repeat(240)}</p>`).join('') + '</article>');
    const session = new PageTranslation();
    const saved: { source: string; translation: string }[] = [];
    const lookup = vi.fn(async (texts: string[]) => texts.map(s => (s === 'ReleaseHub' ? '追新桌面端' : null)));
    const save = vi.fn(async (entries: { source: string; translation: string }[]) => { saved.push(...entries); });
    let active = 0, peak = 0;
    const sent: string[] = [];
    const result = await session.apply(document, '简体中文', async (texts) => {
      sent.push(...texts);
      expect(texts.length).toBeLessThanOrEqual(8);
      expect(texts.join('').length).toBeLessThanOrEqual(1000);
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      active--;
      return texts.map(s => '译:' + s);
    }, () => {}, { concurrency: 4, reuseCache: true, cache: { lookup, save } });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(sent).not.toContain('ReleaseHub');
    expect(document.querySelector('h2')?.textContent).toBe('追新桌面端');
    expect(saved).toHaveLength(16);
    expect(result?.evaluated).toBe(17);
    expect(result?.count).toBe(17);
    expect(session.isCurrent(document)).toBe(true);
  });
  it('renders bilingual translations line-by-line and restores original DOM cleanly', async () => {
    setPage('<p class="repo-description">Fast manager</p><p class="feed-body collapsed">Long feed summary</p><div class="game-copy"><span>Action Game</span></div><div class="release-markdown"><p>Added feature <code>cli</code></p></div>');
    const html = document.body.innerHTML;
    const session = new PageTranslation();
    await session.apply(document, '简体中文', async texts => texts.map(s => `译:${s}`), () => {}, { style: 'bilingual' });
    expect(document.querySelector('.repo-description')?.textContent).toContain('Fast manager');
    expect(document.querySelector('.repo-description .rh-bilingual-line')?.textContent).toBe('译:Fast manager');
    expect(document.querySelector('.feed-body.collapsed + .rh-bilingual-line')?.textContent).toBe('译:Long feed summary');
    expect(document.querySelector('.game-copy > span + .rh-bilingual-line')?.textContent).toBe('译:Action Game');
    expect(document.querySelector('.release-markdown code')?.textContent).toBe('cli');
    expect(session.hasUntranslated(document, 'bilingual')).toBe(false);
    session.restore();
    expect(document.body.innerHTML).toBe(html);
  });
  it('recovers from a capped model on long GitHub feed rows without discarding completed titles', async () => {
    const body = 'Fix codec routing and improve build status. '.repeat(45);
    setPage(`<button class="feed-summary">New release</button><p class="feed-body">${body}</p>`);
    const html = document.body.innerHTML, session = new PageTranslation();
    const translated = await session.apply(document,'简体中文',async texts => {
      if (texts.join('').length > 580) throw new TranslationError('output_limit','模型达到输出上限，回复未完成。');
      return texts.map(() => '已翻译');
    }, () => {});
    expect(translated?.count).toBe(2); expect(document.querySelector('.feed-body')?.textContent).toContain('已翻译');
    session.restore(); expect(document.body.innerHTML).toBe(html);
  });
  it('translates long reader excerpts in parallel batches while preserving paragraphs', async () => {
    const longText = Array.from({length: 6}, (_, i) => `Paragraph ${i} ${'c'.repeat(400)}`).join('\n\n');
    let peak = 0, active = 0;
    const translated = await translateExcerptParallel(longText, '简体中文', async texts => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return texts.map(s => `译:${s.slice(0, 11)}`);
    }, { concurrency: 4 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(translated.split('\n\n')).toHaveLength(6);
    expect(translated).toContain('译:Paragraph 0');
  });
  it('discards a slow reply after restoring or navigating away', async () => {
    setPage('<p class="repo-description">Original</p>'); const session = new PageTranslation(); let resolve!: (t:string[])=>void;
    const run = session.apply(document,'日本語', () => new Promise(r => resolve = r), () => {}); session.restore(); resolve(['Other']);
    expect(await run).toBeNull(); expect(document.body.textContent).toBe('Original');
  });

  it('paints fast machine translation first and progressively upgrades top-to-bottom as AI packets arrive', async () => {
    setPage('<div class="release-markdown"><p id="bottom">Bottom item</p><p id="top">Top item</p></div>');
    const topEl = document.getElementById('top')!;
    const bottomEl = document.getElementById('bottom')!;
    topEl.getBoundingClientRect = () => ({ top: 20, bottom: 44, left: 10, right: 300, width: 290, height: 24, x: 10, y: 20, toJSON: () => ({}) } as DOMRect);
    bottomEl.getBoundingClientRect = () => ({ top: 520, bottom: 544, left: 10, right: 300, width: 290, height: 24, x: 10, y: 520, toJSON: () => ({}) } as DOMRect);

    let finishAiFirst!: (v: string[]) => void;
    let finishAiSecond!: (v: string[]) => void;
    const aiOrder: string[][] = [];
    const session = new PageTranslation();

    const run = session.apply(
      document,
      '简体中文',
      (texts) => {
        aiOrder.push(texts);
        return new Promise<string[]>(resolve => {
          if (aiOrder.length === 1) finishAiFirst = resolve;
          else finishAiSecond = resolve;
        });
      },
      () => {},
      {
        concurrency: 1,
        maxBatchItems: 1,
        fastTranslate: async (texts) => texts.map(s => `机翻:${s}`),
      },
    );

    await new Promise(resolve => setTimeout(resolve, 15));
    // Machine translation is already on screen for both items while AI is still running!
    expect(topEl.textContent).toBe('机翻:Top item');
    expect(bottomEl.textContent).toBe('机翻:Bottom item');
    // Visual sorting placed topEl before bottomEl despite reverse DOM order!
    expect(aiOrder[0]).toEqual(['Top item']);

    finishAiFirst(['AI精翻:Top item']);
    await new Promise(resolve => setTimeout(resolve, 15));
    // Top item upgraded to AI while bottom item still displays MT!
    expect(topEl.textContent).toBe('AI精翻:Top item');
    expect(bottomEl.textContent).toBe('机翻:Bottom item');

    finishAiSecond(['AI精翻:Bottom item']);
    await run;
    expect(bottomEl.textContent).toBe('AI精翻:Bottom item');

    session.restore();
    expect(topEl.textContent).toBe('Top item');
    expect(bottomEl.textContent).toBe('Bottom item');
  });

  it('translates both detail panel and main content simultaneously and supports incremental passes', async () => {
    document.body.innerHTML = `
      <main id="main-content"><p class="update-notes">Fixed crash on startup</p></main>
      <aside class="detail-panel"><p data-translate="prose">Portable archive manager</p></aside>
    `;
    const session = new PageTranslation();
    const fn = vi.fn(async (texts: string[]) => texts.map(s => `译:${s}`));
    await session.apply(document, '简体中文', fn, () => {});
    expect(document.querySelector('.update-notes')?.textContent).toBe('译:Fixed crash on startup');
    expect(document.querySelector('[data-translate="prose"]')?.textContent).toBe('译:Portable archive manager');

    // Append dynamic async content without resetting existing translations
    const extra = document.createElement('p');
    extra.className = 'repo-description';
    extra.textContent = 'Newly loaded README summary';
    document.querySelector('#main-content')!.append(extra);

    await session.apply(document, '简体中文', fn, () => {}, { incremental: true });
    expect(document.querySelector('.update-notes')?.textContent).toBe('译:Fixed crash on startup');
    expect(extra.textContent).toBe('译:Newly loaded README summary');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[1][0]).toEqual(['Newly loaded README summary']);
  });
});
