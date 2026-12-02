<script lang="ts">
  import { isTauri } from '@tauri-apps/api/core';
  import { onMount, untrack } from 'svelte';
  import {
    askModel,
    lookupTranslationCache,
    modelChangedEvent,
    readModel,
    saveTranslationCache,
    settingsEvent,
    translateBatch,
    translateFast,
  } from '../lib/assistant';
  import { clampConcurrency, pageContext, PageTranslation } from '../lib/page-translation';
  import type { MachineEngine, Settings, TranslationStyle } from '../lib/types';
  import { readableError } from '../lib/ui';
  import AssistantSettings from './AssistantSettings.svelte';
  import Icon from './Icon.svelte';

  let {
    page,
    preview,
    blocked = false,
    settings,
    onsave,
  }: {
    page: string;
    preview: boolean;
    blocked?: boolean;
    settings: Settings;
    onsave: (changes: Partial<Settings>) => Promise<boolean>;
  } = $props();

  const language = $derived(settings.translationLanguage ?? '简体中文');
  const defaultShow = $derived(settings.translationDefaultShow ?? true);
  const style = $derived<TranslationStyle>(settings.translationStyle === 'bilingual' ? 'bilingual' : 'replace');
  const machineEngine = $derived<MachineEngine>(settings.translationMachineEngine ?? 'auto');
  const reuseCache = $derived(settings.translationReuseCache ?? true);
  const concurrency = $derived(clampConcurrency(settings.translationConcurrency));
  const cacheAdapter = { lookup: lookupTranslationCache, save: saveTranslationCache };
  const reader = new PageTranslation();

  let dockEl = $state<HTMLDivElement>();
  let open = $state(false), configuring = $state(false), question = $state(''), withContext = $state(true);
  let modelOnly = $state(false);
  let answer = $state(''), asking = $state(false), askError = $state('');
  let translated = $state(false), translating = $state(false), progress = $state(''), translationError = $state('');
  let manualOriginal = $state(false), modelReady = $state(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingIncremental = false;

  const canAutoRun = $derived(page !== 'agent' && (preview || isTauri()) && (modelReady || machineEngine !== 'off'));

  function clearTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function pageReset() {
    clearTimer();
    pendingIncremental = false;
    reader.restore();
    translated = false; translating = false; progress = ''; translationError = '';
  }

  async function refreshModelState() {
    if (preview || !isTauri()) { modelReady = false; return; }
    try {
      const c = await readModel();
      modelReady = !!(c.endpoint && c.model);
    } catch {
      modelReady = false;
    }
  }

  function scheduleAuto(delay = 80, incremental = true) {
    clearTimer();
    if (blocked || settings.assistantFloating === false || (!preview && !isTauri())) return;
    if (translating) {
      pendingIncremental = true;
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      if (blocked || settings.assistantFloating === false || manualOriginal || !canAutoRun) return;
      if (translating) {
        pendingIncremental = true;
        return;
      }
      if ((defaultShow || translated) && reader.hasUntranslated(document, style, language)) {
        void translatePage(true, incremental);
      }
    }, delay);
  }

  $effect(() => { if (blocked || settings.assistantFloating === false) untrack(pageReset); });
  $effect(() => {
    void page;
    untrack(() => {
      manualOriginal = false;
      translationError = '';
      scheduleAuto(40, true);
    });
  });
  $effect(() => {
    void language; void style; void machineEngine; void reuseCache;
    untrack(() => {
      pageReset();
      scheduleAuto(40, false);
    });
  });
  $effect(() => {
    if (defaultShow && canAutoRun && !manualOriginal && !blocked && settings.assistantFloating !== false) {
      untrack(() => scheduleAuto(40, true));
    }
  });

  onMount(() => {
    void refreshModelState().then(() => {
      if (defaultShow && !manualOriginal) scheduleAuto(30, false);
    });
    const showSettings = (event: Event) => { modelOnly = (event as CustomEvent<{ modelOnly?: boolean }>).detail?.modelOnly === true; configuring = true; };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !configuring && open) open = false; };
    const isInternalNode = (node: Node | null) => {
      if (!node) return false;
      if (reader.ownsNode(node)) return true;
      const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
      return !!(el && (dockEl?.contains(el) || el.closest('dialog.modal-backdrop, dialog.reader')));
    };
    const ownMutation = (records: MutationRecord[]) =>
      records.length > 0 &&
      records.every(r =>
        isInternalNode(r.target) ||
        ([...r.addedNodes, ...r.removedNodes].length > 0 &&
          [...r.addedNodes, ...r.removedNodes].every(n => isInternalNode(n)))
      );

    const observer = new MutationObserver((records) => {
      if (reader.isApplying || ownMutation(records)) return;
      if (!manualOriginal && canAutoRun && (defaultShow || translated)) {
        scheduleAuto(90, true);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    window.addEventListener(settingsEvent, showSettings);
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimer();
      observer.disconnect();
      window.removeEventListener(settingsEvent, showSettings);
      window.removeEventListener('keydown', onKey);
      reader.restore();
    };
  });

  async function ensureTranslationReady(openSettingsIfMissing: boolean) {
    if (preview) return { ai: true, mt: machineEngine !== 'off' };
    try {
      const c = await readModel();
      modelReady = !!(c.endpoint && c.model);
    } catch {
      modelReady = false;
    }
    const mt = machineEngine !== 'off';
    if (!modelReady && !mt) {
      if (openSettingsIfMissing) configuring = true;
      return null;
    }
    return { ai: modelReady, mt };
  }

  async function ensureModelOnly(openSettingsIfMissing: boolean) {
    if (preview) return true;
    const c = await readModel();
    modelReady = !!(c.endpoint && c.model);
    if (!modelReady && openSettingsIfMissing) configuring = true;
    return modelReady;
  }

  function changedModel() {
    window.dispatchEvent(new Event(modelChangedEvent));
    reader.clear();
    pageReset();
    askError = '';
    translationError = '';
    void refreshModelState().then(() => {
      if (defaultShow && !manualOriginal) scheduleAuto(30, false);
    });
  }

  function clearedCache() {
    reader.clear();
    pageReset();
    if (defaultShow && !manualOriginal && canAutoRun) scheduleAuto(40, false);
  }

  async function openPanel() {
    open = !open;
    if (!open || preview) return;
    try {
      await refreshModelState();
    } catch (e) {
      askError = readableError(e);
    }
  }

  async function translatePage(auto = false, incremental = false) {
    if (blocked || settings.assistantFloating === false) return;
    if (translating) {
      if (auto) pendingIncremental = true;
      return;
    }
    if (auto && !reader.hasUntranslated(document, style, language)) return;
    translationError = '';
    try {
      const ready = await ensureTranslationReady(!auto);
      if (!ready) return;
      translating = true;
      progress = ready.mt ? '正在快速机翻…' : '正在准备译文…';

      const fastFn = ready.mt
        ? (texts: string[], target: string) =>
            preview
              ? Promise.resolve(texts.map(s => `【机翻】${s}`))
              : translateFast(texts, target, machineEngine)
        : undefined;

      const aiFn = (texts: string[], target: string) =>
        preview
          ? Promise.resolve(texts.map(s => `【示例译文】${s}`))
          : translateBatch(texts, target);

      const result = await reader.apply(
        document,
        language,
        aiFn,
        (done, total, stage) => {
          translated = reader.isCurrent(document) || translated;
          if (stage === 'mt' && ready.ai) {
            progress = `机翻已上屏 · AI 精翻 0/${total}…`;
          } else if (stage === 'ai') {
            progress = `AI 精翻 ${done}/${total}…`;
          } else {
            progress = `正在翻译 ${done}/${total}…`;
          }
        },
        {
          concurrency,
          style,
          reuseCache,
          cache: preview ? undefined : cacheAdapter,
          fastTranslate: fastFn,
          aiAvailable: ready.ai,
          incremental,
        },
      );
      if (result) {
        translated = true;
        if (result.warning) translationError = result.warning;
        else if (result.truncated) translationError = '页面很长，已翻译前部主要内容。';
      }
    } catch (e) {
      if (!auto || !translated) translationError = readableError(e);
    } finally {
      translating = false;
      progress = '';
      if (pendingIncremental && !manualOriginal && !blocked && (defaultShow || translated)) {
        pendingIncremental = false;
        if (reader.hasUntranslated(document, style, language)) {
          scheduleAuto(50, true);
        }
      } else {
        pendingIncremental = false;
      }
    }
  }

  function showOriginal() {
    manualOriginal = true;
    pageReset();
  }

  async function ask(e: SubmitEvent) {
    e.preventDefault();
    if (asking || !question.trim()) return;
    askError = ''; answer = '';
    try {
      if (!await ensureModelOnly(true)) return;
      const context = withContext ? pageContext(document) : '';
      asking = true;
      answer = preview ? `【示例回复】当前为浏览器预览模式。问题：${question.trim()}` : await askModel(question.trim(), context || undefined);
    } catch (err) {
      askError = readableError(err);
    } finally {
      asking = false;
    }
  }
</script>
{#if !blocked && page !== 'agent' && (settings.assistantFloating ?? true)}
  <div class="assistant-dock" bind:this={dockEl}>
    {#if open}
      <section class="assistant-panel" aria-label="阅读助手">
        <header><span class="assistant-mark"><Icon name="agent" size={16} /></span><h2>阅读助手</h2><button type="button" class="icon-button" aria-label="翻译设置" onclick={() => { modelOnly = false; configuring = true; }}><Icon name="settings" size={16} /></button><button type="button" class="icon-button" aria-label="关闭阅读助手" onclick={() => open = false}><Icon name="close" size={16} /></button></header>
        <div class="reader-controls"><span><Icon name="translate" size={15} />{language} · {style === 'bilingual' ? '双语' : '替换'}</span><div class="view-switch" role="group" aria-label="正文语言"><button type="button" class:active={!translated && !translating} onclick={showOriginal}>原文</button><button type="button" class:active={translated || translating} disabled={translating} onclick={() => { manualOriginal = false; void translatePage(false, false); }}>译文</button></div></div>
        {#if progress}<p class="hint" role="status">{progress}</p>{/if}
        {#if translationError}<p class="error-banner" role="alert">{translationError}</p>{/if}
        {#if answer}<div class="reply"><strong>AI 回复</strong><p>{answer}</p></div>{/if}
        {#if askError}<p class="error-banner" role="alert">{askError}</p>{/if}
        <form onsubmit={ask}><label for="assistant-question">问问 AI</label><textarea id="assistant-question" rows="3" bind:value={question} placeholder="询问当前页面的介绍、说明或功能…" maxlength="4000"></textarea><div class="send-line"><label><input type="checkbox" bind:checked={withContext} />附上当前正文</label><button type="submit" class="button primary small" disabled={asking || !question.trim()}>{asking ? '正在思考…' : '发送'}</button></div></form>
      </section>
    {/if}
    <button type="button" class="assistant-trigger" class:active={open || translated} aria-label="打开阅读助手" aria-expanded={open} onclick={() => void openPanel()}><Icon name="agent" size={20} /></button>
  </div>
{/if}
{#if configuring && !blocked}<AssistantSettings {settings} {preview} {modelOnly} {onsave} onmodelchange={changedModel} oncacheclear={clearedCache} onclose={() => { configuring = false; modelOnly = false; }} />{/if}
<style>
  .assistant-dock{position:fixed;right:24px;bottom:22px;z-index:55;display:flex;flex-direction:column;align-items:flex-end;gap:14px;pointer-events:none}.assistant-dock>*{pointer-events:auto}.assistant-trigger,.assistant-panel,.view-switch button{background:var(--neu-bg);color:var(--text)}.assistant-trigger{display:grid;place-items:center;width:46px;height:46px;border:0;border-radius:50%;box-shadow:var(--raise);transition:transform 200ms var(--spring),box-shadow 160ms}.assistant-trigger:hover{transform:translateY(-2px)}.assistant-trigger.active,.assistant-trigger:active{color:var(--cobalt);box-shadow:var(--inset)}.assistant-panel{width:min(346px,calc(100vw - 32px));max-height:calc(100dvh - 114px);overflow:auto;overscroll-behavior:contain;border-radius:var(--r-card);box-shadow:var(--raise);border:1px solid var(--hairline);padding:18px 20px 19px;animation:arrive 200ms var(--spring-soft)}.assistant-panel header,.reader-controls,.send-line,.reader-controls>span,.view-switch{display:flex;align-items:center}.assistant-panel header{gap:8px}.assistant-mark{display:grid;place-items:center;color:var(--subtle)}.assistant-panel h2{flex:1;font-size:17px;line-height:1.4}.assistant-panel .icon-button{height:30px;width:30px}.reader-controls,.send-line{justify-content:space-between;gap:10px}.reader-controls{margin:14px 0 16px;padding-bottom:14px;border-bottom:1px solid var(--hairline)}.reader-controls>span{gap:7px;color:var(--subtle);font-size:13px}.view-switch{gap:4px}.view-switch button{padding:6px 12px;border-radius:var(--r-key);font:inherit;font-size:13px}.view-switch button.active{color:var(--cobalt);box-shadow:var(--inset-sm);opacity:1}.assistant-panel form>label,.reply strong{font-size:13px;font-weight:600}.assistant-panel textarea{width:100%;min-height:64px;margin:7px 0 10px;resize:vertical;font:inherit;font-size:14px}.send-line label{display:flex;gap:6px;align-items:center;font-size:12px;color:var(--subtle)}.reply{border-bottom:1px solid var(--hairline);padding-bottom:14px;margin-bottom:14px}.reply p{margin-top:6px;white-space:pre-wrap;font-size:14px;line-height:1.6}.assistant-dock .hint,.assistant-dock .error-banner{margin-bottom:12px;font-size:13px}
</style>
