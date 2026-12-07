import { afterEach, describe, expect, it } from 'vitest';
import {
  TranslationUnavailableError,
  bcp47Primary,
  clearTranslationCache,
  isOnDeviceTranslatorAvailable,
  translateOnDevice,
  translationCacheKey,
} from './translate';

afterEach(() => {
  clearTranslationCache();
  delete (globalThis as { Translator?: unknown }).Translator;
  delete (globalThis as { LanguageDetector?: unknown }).LanguageDetector;
  delete (globalThis as { translation?: unknown }).translation;
});

describe('translate helpers', () => {
  it('extracts the primary BCP-47 language', () => {
    expect(bcp47Primary('en-US')).toBe('en');
    expect(bcp47Primary('zh_CN')).toBe('zh');
  });

  it('builds a local-only cache key', () => {
    expect(translationCacheKey('hola', 'en', 'es')).toBe('es:en:hola');
  });

  it('reports the Translator API as missing by default', () => {
    expect(isOnDeviceTranslatorAvailable()).toBe(false);
  });

  it('refuses to translate when no on-device API exists', async () => {
    await expect(translateOnDevice('bonjour')).rejects.toBeInstanceOf(TranslationUnavailableError);
  });

  it('translates locally via mocked on-device APIs and caches', async () => {
    let createCount = 0;
    (globalThis as Record<string, unknown>).LanguageDetector = class {
      static create() {
        return {
          detect: async () => [{ detectedLanguage: 'es' }],
        };
      }
    };
    (globalThis as Record<string, unknown>).Translator = class {
      static availability() {
        return 'available';
      }
      static create() {
        createCount += 1;
        return {
          translate: async (text: string) => `EN:${text}`,
        };
      }
    };

    const first = await translateOnDevice('hola', 'en');
    const second = await translateOnDevice('hola', 'en');
    expect(first).toEqual({
      text: 'EN:hola',
      sourceLanguage: 'es',
      targetLanguage: 'en',
      skipped: false,
    });
    expect(second.text).toBe('EN:hola');
    expect(createCount).toBe(1);
  });

  it('skips translation when source already matches the target language', async () => {
    (globalThis as Record<string, unknown>).LanguageDetector = class {
      static create() {
        return {
          detect: async () => [{ detectedLanguage: 'en' }],
        };
      }
    };
    (globalThis as Record<string, unknown>).Translator = class {
      static create() {
        throw new Error('should not create a translator');
      }
    };

    const result = await translateOnDevice('hello', 'en-US');
    expect(result.skipped).toBe(true);
    expect(result.text).toBe('hello');
  });
});
