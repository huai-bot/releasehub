<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { dispatch, watchReader, type ReaderBounds } from '../lib/bridge';
  import { handoffMessage } from '../lib/external-handoff';
  import { githubLinkTarget, readableError, safeGithubUrl } from '../lib/ui';
  import type { MachineEngine, Theme, TranslationStyle } from '../lib/types';
  import Icon from './Icon.svelte';

  import { isTauri } from '@tauri-apps/api/core';
  import { lookupTranslationCache, readModel, saveTranslationCache, translateBatch, translateExcerpt, translateFast } from '../lib/assistant';
  import { clampConcurrency, translateExcerptProgressive, type ExcerptPair } from '../lib/page-translation';

  let {
    url,
    theme,
    preview,
    externalDownloaderName = null,
    targetLanguage = '简体中文',
    defaultShow = false,
    translationStyle = 'replace',
    machineEngine = 'auto',
    reuseCache = true,
    concurrency = 4,
    onclose,
  }: {
    url: string;
    theme: Theme;
    preview: boolean;
    externalDownloaderName?: string | null;
    targetLanguage?: string;
    defaultShow?: boolean;
    translationStyle?: TranslationStyle;
    machineEngine?: MachineEngine;
    reuseCache?: boolean;
    concurrency?: number;
    onclose: () => void;
  } = $props();

  let translated = $state(false), translating = $state(false), stageHint = $state('');
  let translationPairs = $state<ExcerptPair[]>([]), clipped = $state(false);
  let revision = 0, lastText = '', lastLanguage = '', lastStyle: TranslationStyle = 'replace', manualOriginal = false;

  const cacheAdapter = {
    lookup: (texts: string[], language: string) => lookupTranslationCache(texts, language).catch(() => texts.map(() => null)),
    save: (entries: { source: string; translation: string }[], language: string) => saveTranslationCache(entries, language).catch(() => {}),
  };

  async function checkCapabilities(auto: boolean) {
    if (!isTauri()) return { ai: !auto, mt: false };
    let ai = false;
    try {
      const config = await readModel();
      ai = !!(config.endpoint && config.model);
    } catch {
      ai = false;
    }
    return { ai, mt: machineEngine !== 'off' };
  }

  async function maybeAutoTranslate() {
    const caps = await checkCapabilities(true);
    if (!caps.ai && !caps.mt) return;
    if (!disposed && !closing && opened && !manualOriginal && !translated && !translating) {
      await toggleTranslation(true);
    }
  }

  async function toggleTranslation(auto = false) {
    if (preview || !opened) return;
    if (translated && !auto && !translating) {
      ++revision;
      manualOriginal = true;
      await dispatch('reader_visible', { id, visible: true });
      translated = false;
      stageHint = '';
      return;
    }
    if (translating) return;

    const token = ++revision;
    translating = true; notice = ''; stageHint = '正在读取正文…';
    const current = () => token === revision && !closing && !disposed;
    let hidePromise: Promise<void> | null = null;

    const showTranslatedSurface = () => {
      if (!current()) return Promise.resolve();
      if (!hidePromise) {
        hidePromise = (async () => {
          await dispatch('reader_visible', { id, visible: false });
          if (!current() && !closing && !disposed) {
            await dispatch('reader_visible', { id, visible: true });
            return;
          }
          translated = true;
        })();
      }
      return hidePromise;
    };

    try {
      if (!auto) manualOriginal = false;
      const caps = await checkCapabilities(auto);
      if (!caps.ai && !caps.mt) {
        throw new Error('请先开启快速机翻或在翻译设置中连接 AI 模型。');
      }
      const excerpt = await dispatch('reader_excerpt', { id });
      if (!current()) return;

      const activeStyle: TranslationStyle = translationStyle === 'bilingual' ? 'bilingual' : 'replace';
      clipped = excerpt.truncated;

      if (lastText === excerpt.text && lastLanguage === targetLanguage && lastStyle === activeStyle && translationPairs.length > 0) {
        await showTranslatedSurface();
        stageHint = '';
        return;
      }

      const fastFn = caps.mt
        ? (texts: string[], target: string) => translateFast(texts, target, machineEngine)
        : undefined;
      const aiFn = (texts: string[], target: string) =>
        texts.length === 1 ? translateExcerpt(texts[0], target).then(r => [r]) : translateBatch(texts, target);

      const finalPairs = await translateExcerptProgressive(
        excerpt.text,
        targetLanguage,
        aiFn,
        {
          concurrency: clampConcurrency(concurrency),
          reuseCache,
          cache: cacheAdapter,
          fastTranslate: fastFn,
          aiAvailable: caps.ai,
        },
        () => !current(),
        (pairs, phase) => {
          if (!current()) return;
          translationPairs = pairs;
          const aiDone = pairs.filter(p => p.stage === 'ai').length;
          const mtDone = pairs.filter(p => p.stage === 'mt').length;
          if (phase === 'mt' && caps.ai) {
            stageHint = `机翻已上屏 · AI 精翻 ${aiDone}/${pairs.length}`;
          } else if (phase === 'ai') {
            stageHint = `AI 精翻 ${aiDone}/${pairs.length}`;
          } else if (phase === 'done') {
            stageHint = caps.ai && aiDone > 0 ? 'AI 译文' : mtDone > 0 ? '快速机翻' : '';
          }
          if (aiDone > 0 || mtDone > 0) {
            void showTranslatedSurface();
          }
        },
      );

      if (!current()) return;
      translationPairs = finalPairs;
      lastText = excerpt.text;
      lastLanguage = targetLanguage;
      lastStyle = activeStyle;
      await showTranslatedSurface();
    } catch (reason) {
      if (current()) {
        notice = readableError(reason);
        if (hidePromise && !translated) {
          await dispatch('reader_visible', { id, visible: true }).catch(() => {});
        }
      }
    } finally {
      if (current()) translating = false;
    }
  }

  function invalidateTranslation() {
    ++revision; translating = false; stageHint = '';
    const restore = translated; translated = false; translationPairs = []; lastText = '';
    if (restore && opened) void dispatch('reader_visible', { id, visible: true }).catch(reason => notice = readableError(reason));
  }

  let dialog: HTMLDialogElement;
  let viewport: HTMLDivElement;
  let title = $state('GitHub 原文');
  let loading = $state(true);
  let error = $state('');
  let notice = $state('');
  let externalUrl = $state('');
  const id = crypto.randomUUID();
  let downloadUrl = $state('');
  type DownloadMethod = 'internal' | 'external';
  let downloading = $state<DownloadMethod | null>(null);
  const externalReceipts = new SvelteMap<string, string>();
  const externalReceipt = $derived(externalReceipts.get(downloadUrl));

  function attachmentName(address: string): string {
    try { return decodeURIComponent(new URL(address).pathname.split('/').at(-1) ?? '') || '发行附件'; }
    catch { return '发行附件'; }
  }
  let disposed = false;
  let opened = false;
  let opening: Promise<void> = Promise.resolve();
  let timeout: ReturnType<typeof setTimeout>;
  let closing = false;
  let returnFocus: HTMLElement | null = null;

  function bounds(): ReaderBounds {
    const rect = viewport.getBoundingClientRect();
    return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
  }
  function waitForPage() {
    clearTimeout(timeout); loading = true;
    timeout = setTimeout(() => { if (!disposed && loading) { loading = false; notice = '网页响应较慢，可在浏览器中继续。'; } }, 20000);
  }
  async function open() {
    error = ''; notice = ''; externalUrl = ''; downloadUrl = ''; waitForPage();
    if (preview) { loading = false; return; }
    try { await dispatch('reader_open', { id, url, theme, bounds: bounds() }); opened = true; }
    catch (reason) { clearTimeout(timeout); loading = false; error = readableError(reason); }
  }
  async function leave() {
    if (closing) return;
    closing = true;
    await opening;
    try {
      if (opened) await dispatch('reader_close', { id });
      opened = false; onclose();
      return true;
    } catch (reason) { notice = readableError(reason); closing = false; return false; }
  }
  async function downloadAsset(method: DownloadMethod) {
    const selected = downloadUrl;
    const downloader = externalDownloaderName;
    if (!selected || downloading || (method === 'external' && (!downloader || externalReceipts.has(selected)))) return;
    downloading = method;
    notice = '正在核对 GitHub 发行附件…';
    try {
      if (method === 'external' && downloader) {
        const receipt = await dispatch('send_external_release_link', { url: selected, confirmed: true });
        if (!disposed) {
          externalReceipts.set(selected, handoffMessage(downloader, receipt.status));
          if (downloadUrl === selected) notice = `发行附件：${attachmentName(selected)}`;
        }
      } else {
        const record = await dispatch('download_release_link', { url: selected });
        if (!disposed && downloadUrl === selected) {
          downloadUrl = '';
          notice = record.status === 'completed' ? `${record.fileName} 已在下载中心。` : `${record.fileName} 已加入下载队列，可在下载中心查看。`;
        }
      }
    } catch (reason) { if (!disposed && downloadUrl === selected) notice = readableError(reason); }
    finally { downloading = null; }
  }
  async function external() {
    if (preview) return;
    try {
      if (externalUrl || !opened) await dispatch('open_url', { url: externalUrl || url });
      else await dispatch('reader_external', { id });
    } catch (reason) { notice = readableError(reason); }
  }
  onMount(() => {
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    let unlisten: (() => void) | undefined;
    let observer: ResizeObserver | undefined;
    let frame = 0;
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { if (opened && !disposed && !closing) void dispatch('reader_resize', { id, bounds: bounds() }).catch(reason => notice = readableError(reason)); });
    };
    opening = (async () => {
      if (!preview) {
        unlisten = await watchReader(event => {
          if (disposed || event.id !== id) return;
          if (event.phase === 'title') title = event.value || 'GitHub 原文';
          if (event.phase === 'loading') { invalidateTranslation(); notice = ''; externalUrl = ''; downloadUrl = ''; waitForPage(); }
          if (event.phase === 'ready') {
            clearTimeout(timeout); loading = false;
            if (defaultShow && !manualOriginal && !translated && !translating) void maybeAutoTranslate();
          }
          if (event.phase === 'blocked') { downloadUrl = ''; externalUrl = safeGithubUrl(event.value) || ''; notice = externalUrl ? '此账号操作请在浏览器中继续。' : '此链接不属于 GitHub，可从浏览器中的原页继续。'; }
          if (event.phase === 'download') {
            const selected = githubLinkTarget(event.value);
            downloadUrl = selected?.kind === 'asset' ? selected.url : '';
            externalUrl = downloadUrl;
            notice = downloadUrl ? `发行附件：${attachmentName(downloadUrl)}` : '此下载不是可识别的 GitHub 发行附件，请在浏览器中继续。';
          }
          if (event.phase === 'closed') { opened = false; onclose(); }
        });
      }
      if (disposed || closing) return;
      await tick(); await open();
      if (!disposed && !closing && opened) {
        observer = new ResizeObserver(resize); observer.observe(viewport); window.addEventListener('resize',resize); resize();
      }
    })().catch(reason => { error = readableError(reason); loading = false; });
    return () => {
      disposed = true; clearTimeout(timeout); observer?.disconnect(); cancelAnimationFrame(frame); window.removeEventListener('resize',resize);
      void opening.finally(() => { unlisten?.(); if (opened) void dispatch('reader_close', { id }).catch(() => {}); });
      dialog.close(); if (returnFocus?.isConnected) returnFocus.focus({preventScroll:true});
    };
  });
</script>

<dialog class="reader" bind:this={dialog} aria-label="GitHub 原文" oncancel={event => { event.preventDefault(); void leave(); }}>
  <header class="reader-bar">
    <button class="reader-key" onclick={() => void leave()}><Icon name="chevronRight" class="back" size={16} />返回</button>
    <strong title={title}>{title}</strong>
    {#if loading}<span class="reader-light" role="status" aria-label="正在加载"></span>{/if}
    <button class="reader-key lang-key" class:selected={translated} aria-pressed={translated} title={`将当前正文译成${targetLanguage}`} disabled={preview || loading || !!error || (translating && !translated)} onclick={() => void toggleTranslation(false)}><Icon name={translating ? 'loader' : 'translate'} class={translating ? 'spinning' : ''} size={15} />{translated ? '返回原文' : translating ? '正在翻译…' : '翻译正文'}</button>
    <button class="reader-key" disabled={preview} onclick={() => void external()}><Icon name="external" size={15} />在浏览器打开</button>
  </header>
  {#if notice}
    <div class="reader-notice">
      <span role="status">{notice}</span>
      {#if downloadUrl}
        <div class="reader-notice-actions">
          {#if externalDownloaderName}
            <button class="reader-key" disabled={Boolean(downloading || externalReceipt)} onclick={() => void downloadAsset('external')}><Icon name={downloading === 'external' ? 'loader' : 'external'} class={downloading === 'external' ? 'spinning' : ''} size={14} />{downloading === 'external' ? '正在发送' : `发送到 ${externalDownloaderName}`}</button>
          {/if}
          <button class="reader-key" disabled={Boolean(downloading)} onclick={() => void downloadAsset('internal')}><Icon name={downloading === 'internal' ? 'loader' : 'download'} class={downloading === 'internal' ? 'spinning' : ''} size={14} />{downloading === 'internal' ? '正在核对' : externalDownloaderName ? '内置下载' : '在追新下载'}</button>
        </div>
        {#if externalReceipt}<p class="reader-receipt" role="status">{externalReceipt}</p>{/if}
      {/if}
    </div>
  {/if}
  <div class="reader-body" bind:this={viewport} aria-busy={loading}>
    {#if error}<div class="empty-state"><p role="alert">{error}</p><button class="reader-key" onclick={() => { opening = open(); }}>重试</button></div>
    {:else if translated}<article class="translated-article" class:bilingual={translationStyle === 'bilingual'} aria-label="正文译文"><header><h2>{title}</h2><span>{targetLanguage} · {translationStyle === 'bilingual' ? '双语对照' : '译文'}{#if stageHint} · {stageHint}{/if}</span></header>{#if clipped}<p class="field-hint">原页较长，已展示前 48,000 字符的正文译文。</p>{/if}{#if translationStyle === 'bilingual'}{#each translationPairs as pair}<div class="bilingual-pair"><p class="bilingual-source">{pair.source}</p><p class="bilingual-target">{pair.translation}</p></div>{/each}{:else}{#each translationPairs as pair}<p class="reader-paragraph" data-stage={pair.stage}>{pair.translation}</p>{/each}{/if}</article>
    {:else if preview}<div class="empty-state"><p>桌面版会在这里显示 GitHub 原文。</p></div>{/if}
  </div>
</dialog>

<style>
  dialog.reader { position:fixed; inset:0; margin:auto; width:calc(100vw - 32px); max-width:1440px; height:calc(100vh - 32px); max-height:none; padding:0; overflow:hidden; border:none; border-radius:var(--r-card); background:var(--neu-bg); color:var(--text); font-variant-numeric:tabular-nums; }
  .reader[open] { display:flex; flex-direction:column; }
  .reader-bar { display:flex; align-items:center; gap:20px; flex:none; padding:16px 24px; }
  .reader-bar strong { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--heading); font-size:15px; }
  .reader-key { flex:none; display:inline-flex; align-items:center; justify-content:center; gap:7px; min-height:36px; padding:8px 15px; border:0; border-radius:var(--r-key); background:var(--neu-bg); color:var(--text); font:600 13px/1.5 var(--font-ui); box-shadow:var(--raise); transition:transform 200ms var(--spring-soft),box-shadow 160ms ease,color 160ms ease; }
  .reader-key:hover:not(:disabled) { transform:translateY(-1px); }
  .reader-key:active:not(:disabled) { transform:translateY(1px); box-shadow:var(--inset); color:var(--cobalt); transition-duration:120ms; }
  .reader-key:focus-visible { outline:2px solid var(--cobalt); outline-offset:3px; }
  .reader-key:disabled { color:var(--muted); box-shadow:none; }
  .reader-light { width:8px; height:8px; flex:none; border-radius:50%; background:var(--cobalt); }
  .reader-bar :global(.back) { transform:rotate(180deg); }
  .reader-notice { display:flex; flex-wrap:wrap; align-items:center; gap:7px 12px; flex:none; padding:4px 24px 14px; font-size:13px; color:var(--subtle); }
  .reader-notice > span { flex:1 1 180px; min-width:0; overflow-wrap:anywhere; }
  .reader-notice-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:8px; min-width:0; max-width:100%; margin-inline-start:auto; }
  .reader-notice-actions button { min-width:0; max-width:100%; white-space:normal; overflow-wrap:anywhere; }
  .reader-notice-actions :global(svg) { flex:none; }
  .reader-receipt { flex-basis:100%; margin:0; line-height:1.5; overflow-wrap:anywhere; }
  .reader-body { flex:1; min-height:0; margin:0 16px 18px; background:var(--neu-bg); border-radius:var(--r-card); }
  .reader-body .empty-state { height:100%; }
  .reader-key.selected { color:var(--cobalt); box-shadow:var(--inset); }
  .translated-article { height:100%; overflow:auto; overscroll-behavior:contain; padding:20px clamp(18px,6vw,84px); color:var(--text); }
  .translated-article header,.translated-article>p,.bilingual-pair { max-width:74ch; margin:0 auto 0.9em; }
  .translated-article header span { font-size:12px; color:var(--subtle); }
  .translated-article p { white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.8; margin:0; }
  .reader-paragraph { margin:0 auto 0.95em !important; }
  .bilingual-pair { padding-bottom:0.85em; border-bottom:1px solid var(--hairline); }
  .bilingual-source { color:var(--subtle); font-size:0.95em; }
  .bilingual-target { margin-top:0.35em !important; padding-left:0.75em; border-left:1px solid color-mix(in srgb,var(--cobalt) 42%,transparent); color:var(--text); }
  .reader-body [role="alert"] { color:var(--danger); }
  @media (prefers-reduced-motion:reduce) { .reader-key:is(:hover,:active):not(:disabled) { transform:none; } }
  @media (forced-colors:active) { .reader-key, dialog.reader { border:1px solid ButtonText; } .reader-light { background:Highlight; } }
</style>
