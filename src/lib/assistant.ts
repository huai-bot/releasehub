import { invoke, isTauri } from '@tauri-apps/api/core';
import type { MachineEngine } from './types';

export const languages = ['简体中文', '繁體中文', 'English', '日本語', '한국어'] as const;
export const settingsEvent = 'releasehub:assistant-settings';
export const modelChangedEvent = 'releasehub:assistant-model-changed';
export interface ModelConfig { endpoint: string; model: string; credentialConfigured: boolean }
export const emptyModel: ModelConfig = { endpoint: '', model: '', credentialConfigured: false };

function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) return Promise.reject(new Error('请在桌面版中连接模型。'));
  return invoke<T>(name, args);
}

export const readModel = () => command<ModelConfig>('assistant_get_config');
export const saveModel = (endpoint: string, model: string, credential?: string) =>
  command<ModelConfig>('assistant_save_config', { endpoint, model, credential: credential ?? null });
export const listModels = (endpoint: string, credential?: string) =>
  command<string[]>('assistant_list_models', { endpoint, credential: credential ?? null });
export const askModel = (text: string, context?: string) =>
  command<string>('assistant_ask', { text, context: context || null });

export class TranslationError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

async function translation<T>(name: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await command<T>(name, args);
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' && 'message' in e && typeof e.message === 'string') {
      throw new TranslationError(e.code, e.message);
    }
    throw e;
  }
}

export interface TranslationCacheEntry { source: string; translation: string }
export interface TranslationCacheStats { count: number }

export const translateExcerpt = (text: string, targetLanguage: string) =>
  translation<string>('assistant_translate', { text, targetLanguage });
export const translateBatch = (texts: string[], targetLanguage: string) =>
  translation<string[]>('assistant_translate_batch', { texts, targetLanguage });
export const translateFast = (texts: string[], targetLanguage: string, engine: MachineEngine = 'auto') =>
  translation<string[]>('assistant_translate_fast', { texts, targetLanguage, engine });

export const lookupTranslationCache = (texts: string[], targetLanguage: string): Promise<(string | null)[]> =>
  isTauri()
    ? command<(string | null)[]>('assistant_cache_lookup', { texts, targetLanguage })
    : Promise.resolve(texts.map(() => null));

export const saveTranslationCache = (entries: TranslationCacheEntry[], targetLanguage: string): Promise<void> =>
  isTauri()
    ? command<number>('assistant_cache_save', {
        entries: entries.map(e => ({ source: e.source, translated: e.translation })),
        targetLanguage,
      }).then(() => {})
    : Promise.resolve();

export const readTranslationCacheStats = (): Promise<TranslationCacheStats> =>
  isTauri() ? command<TranslationCacheStats>('assistant_cache_stats') : Promise.resolve({ count: 0 });
export const clearTranslationCache = (): Promise<void> =>
  isTauri() ? command<number>('assistant_cache_clear').then(() => {}) : Promise.resolve();
