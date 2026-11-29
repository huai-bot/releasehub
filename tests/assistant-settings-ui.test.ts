import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import AssistantSettings from '../src/components/AssistantSettings.svelte';
import { emptyModel } from '../src/lib/assistant';
import { createPreviewSnapshot } from '../src/lib/preview';

const native = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn(() => true) }));
vi.mock('@tauri-apps/api/core', () => native);

const endpoint = 'https://models.example.test/v1';
const savedEndpoint = `${endpoint}/chat/completions`;
let target: HTMLDivElement;
let component: ReturnType<typeof mount>;

async function settle() {
  for (let count = 0; count < 10; count++) { await Promise.resolve(); flushSync(); }
}
function field<T extends HTMLElement>(selector: string) { return target.querySelector<T>(selector)!; }
function button(text: string) {
  return [...target.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === text)!;
}
async function edit(selector: string, value: string) {
  const element = field<HTMLInputElement | HTMLSelectElement>(selector);
  element.value = value;
  element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  await settle();
}
function deferred() {
  let resolve!: (models: string[]) => void;
  const promise = new Promise<string[]>(callback => { resolve = callback; });
  return { promise, resolve };
}
async function open(preview = false) {
  const onclose = vi.fn(), onmodelchange = vi.fn();
  component = mount(AssistantSettings, { target, props: {
    settings: createPreviewSnapshot().settings, preview, onsave: async () => true, onclose, onmodelchange,
  } });
  await settle();
  return { onclose, onmodelchange };
}

let queuedInvoke: unknown[] = [];
function queueModelReplies(...values: unknown[]) {
  queuedInvoke = [...values];
}
function modelCalls() {
  return native.invoke.mock.calls.filter(([name]) => name !== 'assistant_cache_stats' && name !== 'assistant_cache_clear');
}
beforeEach(() => {
  queuedInvoke = [];
  native.invoke.mockReset(); native.isTauri.mockClear();
  native.invoke.mockImplementation(async (name: string) => {
    if (name === 'assistant_cache_stats') return { count: 0 };
    if (name === 'assistant_cache_clear') return undefined;
    const next = queuedInvoke.shift();
    if (next instanceof Error || typeof next === 'string' && next.includes('未提供')) return Promise.reject(next);
    if (next && typeof next === 'object' && '__reject' in next) return Promise.reject((next as { __reject: unknown }).__reject);
    return next;
  });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  target = document.createElement('div'); document.body.append(target);
});
afterEach(async () => { await unmount(component); target.remove(); });

describe('translation model settings', () => {
  it('fetches on demand before a first model is set, and saves the exact selected ID', async () => {
    queueModelReplies(emptyModel, ['custom', 'local:latest'], { endpoint: savedEndpoint, model: 'custom', credentialConfigured: false });
    const { onclose, onmodelchange } = await open();
    expect(button('读取模型列表').disabled).toBe(true);
    await edit('#assistant-endpoint', endpoint);
    expect(modelCalls()).toHaveLength(1);
    expect(field<HTMLInputElement>('#assistant-model-name').value).toBe('');
    button('读取模型列表').click(); await settle();
    expect(modelCalls()[1]).toEqual(['assistant_list_models', { endpoint, credential: null }]);
    expect(modelCalls()).toHaveLength(2);
    const picker = field<HTMLSelectElement>('#assistant-model-picker');
    expect(picker.value).toBe('');
    expect([...picker.options].map(option => option.textContent)).toEqual(['请选择模型', 'custom', 'local:latest', '手动填写模型名称']);
    await edit('#assistant-model-picker', 'model:custom');
    expect(target.querySelector('#assistant-model-name')).toBeNull();
    button('保存设置').click(); await settle();
    expect(modelCalls()[2]).toEqual(['assistant_save_config', { endpoint, model: 'custom', credential: null }]);
    expect(onmodelchange).toHaveBeenCalledOnce();
    expect(onclose).toHaveBeenCalledOnce();
  });

  it('keeps manual entry when the provider has no directory', async () => {
    queueModelReplies(emptyModel, { __reject: '服务未提供模型目录（/models），可手动填写模型名称。' }, { endpoint: savedEndpoint, model: 'unlisted-model', credentialConfigured: false });
    await open();
    await edit('#assistant-endpoint', endpoint);
    button('读取模型列表').click(); await settle();
    expect(field('[role="alert"]').textContent).toContain('未提供模型目录');
    expect(target.querySelector('#assistant-model-picker')).toBeNull();
    await edit('#assistant-model-name', 'unlisted-model');
    button('保存设置').click(); await settle();
    expect(modelCalls()[2]).toEqual(['assistant_save_config', { endpoint, model: 'unlisted-model', credential: null }]);
  });

  it('retains an unlisted current model and offers manual entry when the list exists', async () => {
    queueModelReplies({ endpoint: savedEndpoint, model: 'existing-custom', credentialConfigured: false }, ['listed-model']);
    await open();
    button('读取模型列表').click(); await settle();
    expect(field<HTMLSelectElement>('#assistant-model-picker').value).toBe('custom');
    expect(field<HTMLInputElement>('#assistant-model-name').value).toBe('existing-custom');
    await edit('#assistant-model-picker', 'model:listed-model');
    expect(target.querySelector('#assistant-model-name')).toBeNull();
    await edit('#assistant-model-picker', 'custom');
    expect(field<HTMLInputElement>('#assistant-model-name').value).toBe('listed-model');
  });

  it('drops an unsaved key and ignores stale directory results when the endpoint changes', async () => {
    const previous = deferred(), next = deferred();
    const nextEndpoint = 'http://127.0.0.1:1234/v1';
    queueModelReplies({ endpoint: savedEndpoint, model: 'existing-custom', credentialConfigured: true }, [], previous.promise, next.promise);
    await open();
    field<HTMLInputElement>('.confirmation-check input').click(); await settle();
    button('读取模型列表').click(); await settle();
    expect(modelCalls()[1]).toEqual(['assistant_list_models', { endpoint: savedEndpoint, credential: '' }]);
    expect(field('[role="status"]').textContent).toContain('未返回可选模型');
    field<HTMLInputElement>('.confirmation-check input').click(); await settle();
    await edit('#assistant-credential', 'draft-fixture-key');
    button('读取模型列表').click(); await settle();
    expect(modelCalls()[2]).toEqual(['assistant_list_models', { endpoint: savedEndpoint, credential: 'draft-fixture-key' }]);
    await edit('#assistant-endpoint', nextEndpoint);
    expect(field<HTMLInputElement>('#assistant-credential').value).toBe('');
    expect(target.querySelector('.confirmation-check')).toBeNull();
    button('读取模型列表').click(); await settle();
    expect(modelCalls()[3]).toEqual(['assistant_list_models', { endpoint: nextEndpoint, credential: null }]);
    next.resolve(['new-model']); await settle();
    previous.resolve(['old-model']); await settle();
    expect([...field<HTMLSelectElement>('#assistant-model-picker').options].map(option => option.textContent)).toContain('new-model');
    expect(target.textContent).not.toContain('old-model');
  });

  it('shows labeled browser examples without accessing native configuration or the network', async () => {
    await open(true);
    expect(field('label[for="assistant-preview-model"]').textContent).toBe('选择模型（示例）');
    expect(field('#assistant-preview-hint').textContent).toContain('未连接服务');
    await edit('#assistant-preview-model', 'example-chat-large');
    expect(field<HTMLSelectElement>('#assistant-preview-model').value).toBe('example-chat-large');
    expect(button('读取模型列表')).toBeUndefined();
    expect(native.invoke).not.toHaveBeenCalled();
    expect(native.isTauri).not.toHaveBeenCalled();
  });

  it('saves style, default-show, cache-reuse and concurrency translation settings', async () => {
    const onsave = vi.fn(async () => true);
    component = mount(AssistantSettings, {
      target,
      props: {
        settings: createPreviewSnapshot().settings,
        preview: true,
        onsave,
        onclose: () => {},
        onmodelchange: () => {},
      },
    });
    await settle();
    const toggles = [...target.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    expect(toggles).toHaveLength(3);
    expect(toggles[0].getAttribute('aria-checked')).toBe('true');
    expect(toggles[1].getAttribute('aria-checked')).toBe('true');
    expect(field<HTMLSelectElement>('#assistant-style').value).toBe('replace');
    expect(field<HTMLSelectElement>('#assistant-machine-engine').value).toBe('auto');
    expect(field<HTMLSelectElement>('#assistant-concurrency').value).toBe('4');
    await edit('#assistant-style', 'bilingual');
    await edit('#assistant-machine-engine', 'microsoft');
    toggles[0].click();
    toggles[1].click();
    await edit('#assistant-concurrency', '2');
    button('保存设置').click();
    await settle();
    expect(onsave).toHaveBeenCalledWith({
      translationLanguage: '简体中文',
      assistantFloating: true,
      translationDefaultShow: false,
      translationStyle: 'bilingual',
      translationMachineEngine: 'microsoft',
      translationReuseCache: false,
      translationConcurrency: 2,
    });
  });

  it('displays local translation cache count and clears it on click', async () => {
    native.invoke.mockImplementation(async (name: string) => {
      if (name === 'assistant_get_config') return emptyModel;
      if (name === 'assistant_cache_stats') return { count: 14 };
      if (name === 'assistant_cache_clear') return undefined;
      return undefined;
    });
    const oncacheclear = vi.fn();
    component = mount(AssistantSettings, {
      target,
      props: {
        settings: createPreviewSnapshot().settings,
        preview: false,
        onsave: async () => true,
        onclose: () => {},
        onmodelchange: () => {},
        oncacheclear,
      },
    });
    await settle();
    expect(target.textContent).toContain('本地译文缓存（14 条）');
    button('清空缓存').click();
    await settle();
    expect(native.invoke.mock.calls.some(([name]) => name === 'assistant_cache_clear')).toBe(true);
    expect(oncacheclear).toHaveBeenCalledOnce();
    expect(target.textContent).toContain('本地译文缓存（0 条）');
  });
});
