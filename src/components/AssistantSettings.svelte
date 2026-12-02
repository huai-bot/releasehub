<script lang="ts">
  import { onMount } from 'svelte';
  import type { MachineEngine, Settings, TranslationStyle } from '../lib/types';
  import { clearTranslationCache, emptyModel, languages, listModels, readModel, readTranslationCacheStats, saveModel } from '../lib/assistant';
  import { clampConcurrency } from '../lib/page-translation';
  import { readableError } from '../lib/ui';
  import Modal from './Modal.svelte';
  import Toggle from './Toggle.svelte';

  let { settings, preview, modelOnly = false, onsave, onclose, onmodelchange, oncacheclear }: { settings: Settings; preview: boolean; modelOnly?: boolean; onsave: (changes: Partial<Settings>) => Promise<boolean>; onclose: () => void; onmodelchange: () => void; oncacheclear?: () => void } = $props();
  let language = $state('简体中文'), floating = $state(true), defaultShow = $state(true);
  let style = $state<TranslationStyle>('replace'), machineEngine = $state<MachineEngine>('auto');
  let reuseCache = $state(true), concurrency = $state(4);
  let cacheCount = $state(0), clearingCache = $state(false);
  let endpoint = $state(''), model = $state(''), credential = $state('');
  let current = $state({...emptyModel}), loading = $state(true), busy = $state(false), failed = $state(false), error = $state(''), clearKey = $state(false);
  let models = $state<string[]>([]), listing = $state(false), customModel = $state(true);
  let catalogStatus = $state(''), catalogError = $state('');
  let savedKeyAtAddress = $derived(current.credentialConfigured && endpoint.trim() === current.endpoint);
  const previewModels = ['example-chat-small', 'example-chat-large'];
  let catalogRevision = 0;
  let alive = true;

  async function load() {
    loading = true; failed = false; error = '';
    try {
      if (!preview) {
        const [result, stats] = await Promise.all([
          readModel(),
          modelOnly ? Promise.resolve({ count: 0 }) : readTranslationCacheStats().catch(() => ({ count: 0 })),
        ]);
        if (alive) { current = result; endpoint = result.endpoint; model = result.model; cacheCount = stats.count; }
      }
    } catch (reason) {
      if (alive) { failed = true; error = readableError(reason); }
    } finally {
      if (alive) loading = false;
    }
  }

  onMount(() => {
    language = settings.translationLanguage ?? '简体中文';
    floating = settings.assistantFloating ?? true;
    defaultShow = settings.translationDefaultShow ?? true;
    style = settings.translationStyle === 'bilingual' ? 'bilingual' : 'replace';
    machineEngine = settings.translationMachineEngine ?? 'auto';
    reuseCache = settings.translationReuseCache ?? true;
    concurrency = clampConcurrency(settings.translationConcurrency);
    void load();
    return () => { alive = false; credential = ''; };
  });

  async function clearCache() {
    if (preview || clearingCache || busy) return;
    clearingCache = true;
    error = '';
    try {
      await clearTranslationCache();
      if (alive) cacheCount = 0;
      oncacheclear?.();
    } catch (reason) {
      if (alive) error = readableError(reason);
    } finally {
      if (alive) clearingCache = false;
    }
  }

  function resetCatalog() {
    catalogRevision += 1;
    models = []; listing = false; customModel = true;
    catalogStatus = ''; catalogError = '';
  }

  function changeEndpoint(value: string) {
    if (value.trim() !== endpoint.trim()) {
      credential = ''; clearKey = false;
      resetCatalog();
    }
    endpoint = value;
  }

  function changeCredential(value: string) {
    if (value !== credential) resetCatalog();
    credential = value;
  }

  async function fetchModels() {
    if (preview || loading || failed || busy || listing || !endpoint.trim()) return;
    resetCatalog();
    const revision = catalogRevision;
    listing = true;
    try {
      const result = await listModels(endpoint.trim(), clearKey ? '' : credential || undefined);
      if (!alive || revision !== catalogRevision) return;
      models = result;
      customModel = !result.length || (!!model && !result.includes(model));
      catalogStatus = result.length ? `服务返回 ${result.length} 个模型。并非所有模型都支持对话。` : '服务未返回可选模型，可手动填写模型名称。';
    } catch (reason) {
      if (alive && revision === catalogRevision) catalogError = readableError(reason);
    } finally {
      if (alive && revision === catalogRevision) listing = false;
    }
  }

  function pickModel(value: string) {
    customModel = value === 'custom';
    if (!customModel) model = value.slice('model:'.length);
  }

  async function save(event: SubmitEvent) {
    event.preventDefault(); if (busy || loading) return; error = '';
    if (!preview && !failed && !!endpoint.trim() !== !!model.trim()) { error = '请同时填写服务地址和模型名称，或同时留空以断开连接。'; return; }
    busy = true;
    try {
      if (!preview && !failed && (endpoint.trim() !== current.endpoint || model.trim() !== current.model || credential || clearKey)) {
        current = await saveModel(endpoint.trim(), model.trim(), clearKey ? '' : credential || undefined);
        endpoint = current.endpoint; model = current.model; credential = ''; clearKey = false; onmodelchange();
      }
      const prefsChanged = !modelOnly && (language !== (settings.translationLanguage ?? '简体中文')
        || floating !== (settings.assistantFloating ?? true)
        || defaultShow !== (settings.translationDefaultShow ?? true)
        || style !== (settings.translationStyle === 'bilingual' ? 'bilingual' : 'replace')
        || machineEngine !== (settings.translationMachineEngine ?? 'auto')
        || reuseCache !== (settings.translationReuseCache ?? true)
        || concurrency !== clampConcurrency(settings.translationConcurrency));
      if (prefsChanged && !await onsave({
        translationLanguage: language,
        assistantFloating: floating,
        translationDefaultShow: defaultShow,
        translationStyle: style,
        translationMachineEngine: machineEngine,
        translationReuseCache: reuseCache,
        translationConcurrency: concurrency,
      })) throw new Error('阅读偏好未能保存，请重试。');
      onclose();
    } catch (reason) { error = readableError(reason); } finally { busy = false; }
  }
</script>

<Modal title={modelOnly ? '模型设置' : '翻译设置'} onclose={() => { if (!busy) onclose(); }}>
  <form class="modal-form assistant-settings" onsubmit={save}>
    {#if !modelOnly}
    <div class="pref-line"><label for="assistant-language">译成</label><select id="assistant-language" bind:value={language} disabled={busy}>{#each languages as l}<option value={l}>{l}</option>{/each}</select></div>
    <div class="pref-line">
      <label for="assistant-style">显示样式</label>
      <select id="assistant-style" bind:value={style} disabled={busy}>
        <option value="replace">替换原文</option>
        <option value="bilingual">双语对照（分行显示）</option>
      </select>
    </div>
    <div class="pref-line">
      <label for="assistant-machine-engine">快速机翻</label>
      <select id="assistant-machine-engine" bind:value={machineEngine} disabled={busy}>
        <option value="auto">自动（谷歌 / 微软互备）</option>
        <option value="google">谷歌翻译</option>
        <option value="microsoft">微软翻译</option>
        <option value="off">关闭（仅用 AI）</option>
      </select>
    </div>
    <div class="pref-line"><span>默认显示译文</span><Toggle label="默认显示译文" checked={defaultShow} disabled={busy} onchange={() => defaultShow = !defaultShow} /></div>
    <div class="pref-line"><span>复用已译缓存</span><Toggle label="复用已译缓存" checked={reuseCache} disabled={busy} onchange={() => reuseCache = !reuseCache} /></div>
    {#if !preview}
      <div class="pref-line cache-line"><span>本地译文缓存（{cacheCount} 条）</span><button type="button" class="text-button" disabled={busy || clearingCache || cacheCount === 0} onclick={() => void clearCache()}>{clearingCache ? '正在清空…' : '清空缓存'}</button></div>
    {/if}
    <div class="pref-line">
      <label for="assistant-concurrency">AI 翻译并发</label>
      <select id="assistant-concurrency" bind:value={concurrency} disabled={busy}>
        <option value={1}>1（稳定优先）</option>
        <option value={2}>2（平衡）</option>
        <option value={3}>3（较快）</option>
        <option value={4}>4（最快，推荐）</option>
      </select>
    </div>
    <div class="pref-line"><span>显示悬浮助手</span><Toggle label="显示悬浮助手" checked={floating} disabled={busy} onchange={() => floating = !floating} /></div>
    <p class="hint pref-hint">开启「快速机翻」后，页面会按从上到下顺序先用谷歌或微软极速机翻上屏，AI 译文按分包返回后再逐段无缝替换，浏览上方时下方也能先看机翻。</p>
    <h3>AI 精翻与提问模型</h3>
    <p class="hint">连接模型后可对机翻结果做 AI 精翻替换，也可在悬浮助手中直接提问；未连接模型时仍可使用快速机翻。</p>
    {:else}
      <p class="hint">使用支持 OpenAI 兼容工具调用的模型。此连接也供追新的阅读助手使用。</p>
    {/if}
    <fieldset class="model-fields" disabled={preview || loading || busy || failed}>
      <label for="assistant-endpoint">服务地址<input id="assistant-endpoint" type="url" value={endpoint} oninput={(event) => changeEndpoint(event.currentTarget.value)} placeholder="http://127.0.0.1:11434/v1" spellcheck="false" autocomplete="off" maxlength="1024" /></label>
      <label for="assistant-credential">API 密钥 <span>本地服务可留空</span><input id="assistant-credential" type="password" value={credential} oninput={(event) => changeCredential(event.currentTarget.value)} disabled={clearKey} autocomplete="new-password" maxlength="1024" placeholder={savedKeyAtAddress ? '已保存 · 留空保留' : '输入服务提供的密钥'} /></label>
      {#if savedKeyAtAddress}<label class="confirmation-check"><input type="checkbox" checked={clearKey} onchange={(event) => { clearKey = event.currentTarget.checked; credential = ''; resetCatalog(); }} />移除已存密钥</label>{/if}
      {#if !preview}
        <div class="model-choice">
          <div class="catalog-head">
            <label for={models.length ? 'assistant-model-picker' : 'assistant-model-name'}>{models.length ? '选择模型' : '模型名称'}</label>
            <button type="button" class="text-button catalog-action" disabled={listing || !endpoint.trim()} onclick={() => void fetchModels()}>{listing ? '正在读取…' : '读取模型列表'}</button>
          </div>
          {#if models.length}
            <select id="assistant-model-picker" value={customModel ? 'custom' : model ? `model:${model}` : ''} onchange={(event) => pickModel(event.currentTarget.value)} aria-describedby="assistant-catalog-status">
              <option value="" disabled>请选择模型</option>
              {#each models as id (id)}<option value={`model:${id}`}>{id}</option>{/each}
              <option value="custom">手动填写模型名称</option>
            </select>
          {/if}
          {#if !models.length || customModel}
            {#if models.length}<label for="assistant-model-name">自定义模型名称</label>{/if}
            <input id="assistant-model-name" bind:value={model} placeholder="填写服务中显示的模型名" spellcheck="false" autocomplete="off" maxlength="128" aria-describedby="assistant-catalog-status" />
          {/if}
          <p id="assistant-catalog-status" class="hint" role="status">{listing ? '正在向服务读取模型列表…' : catalogError ? '也可直接填写模型名称。' : catalogStatus || '可读取服务的模型列表，也可手动填写。'}</p>
          {#if catalogError}<p class="catalog-error" role="alert">{catalogError}</p>{/if}
        </div>
      {/if}
    </fieldset>
    {#if preview}
      <div class="model-choice preview-models">
        <label for="assistant-preview-model">选择模型（示例）</label>
        <select id="assistant-preview-model" aria-describedby="assistant-preview-hint" disabled={busy}>
          {#each previewModels as id}<option value={id}>{id}</option>{/each}
        </select>
        <p id="assistant-preview-hint" class="hint">界面预览 · 下列模型为示例，未连接服务。</p>
      </div>
    {/if}
    {#if loading}<p class="field-hint" role="status">正在读取本机配置…</p>{/if}
    {#if error}<p class="field-error" role="alert">{error} {#if failed}<button type="button" class="text-button" onclick={load}>重新读取</button>{/if}</p>{/if}
    <div class="modal-footer"><button type="button" class="button secondary" disabled={busy} onclick={onclose}>取消</button><button type="submit" class="button primary" disabled={busy || loading}>{busy ? '正在保存…' : '保存设置'}</button></div>
  </form>
</Modal>

<style>
  .assistant-settings { padding-top: 8px; }
  .pref-line { display: flex; align-items: center; justify-content: space-between; gap: 18px; margin: 6px 0 12px; font-size: 14px; }
  .pref-line select { min-width: 9rem; }
  .pref-hint { margin: 2px 0 14px; }
  .assistant-settings h3 { margin: 20px 0 4px; padding-top: 14px; border-top: 1px solid var(--hairline); font-size: 15px; }
  .hint, .model-fields label span, .catalog-error { color: var(--muted); font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }
  .model-fields { display: grid; gap: 12px; margin: 14px 0 0; padding: 0; border: 0; min-width: 0; }
  .model-fields > label:not(.confirmation-check) { display: grid; grid-template-columns: auto 1fr; align-items: baseline; gap: 4px 8px; font-size: 13px; }
  .model-fields > label > input:not([type='checkbox']) { grid-column: 1/-1; }
  .model-fields input:not([type='checkbox']), .model-choice select { min-width: 0; width: 100%; font-size: 13px; }
  .model-fields label span { font-weight: 400; }
  .model-fields .confirmation-check { margin-top: 0; }
  .model-choice { display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px; min-width: 0; font-size: 13px; }
  .catalog-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 1px 12px; }
  .catalog-action { min-height: 26px; }
  .catalog-error { color: var(--danger); }
  .preview-models { margin-top: 12px; }
</style>
