import { afterEach, describe, expect, it } from 'vitest';
import {
  bcp47Primary,
  clearTranslationCache,
  getTranslationPrefs,
  isBrowserFallbackEnabled,
  isOnDeviceTranslatorAvailable,
  setBrowserFallbackEnabled,
  setBrowserFallbackRunnerForTests,
  translateOnDevice,
  translationCacheKey,
} from './translate';

afterEach(() => {
  clearTranslationCache();
  setBrowserFallbackRunnerForTests(null);
  delete (globalThis as { Translator?: unknown }).Translator;
  delete (globalThis as { LanguageDetector?: unknown }).LanguageDetector;
  delete (globalThis as { translation?: unknown }).translation;
  delete (globalThis as { localStorage?: unknown }).localStorage;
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

  it('reports an unavailable native Translator API', async () => {
    await expect(translateOnDevice('bonjour')).rejects.toThrow(
      'Your browser does not support its on-device Translator API.'
    );
  });

  it('reports when the native language detector is missing', async () => {
    (globalThis as Record<string, unknown>).Translator = class {
      static create() {
        return { translate: async (text: string) => text };
      }
    };

    await expect(translateOnDevice('bonjour')).rejects.toThrow(
      'This browser does not support on-device language detection required for translation.'
    );
  });

  it('translates with mocked native APIs and caches the result', async () => {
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

  it('keeps browser fallback disabled by default and persists toggle in localStorage', () => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    (globalThis as Record<string, unknown>).window = {
      dispatchEvent: () => true,
    };

    expect(isBrowserFallbackEnabled()).toBe(false);
    expect(getTranslationPrefs().browserFallbackEnabled).toBe(false);

    setBrowserFallbackEnabled(true);
    expect(isBrowserFallbackEnabled()).toBe(true);
  });

  it('uses local eld detection and browser fallback runner when allowFallback is true', async () => {
    let calls = 0;
    const progressUpdates: number[] = [];
    setBrowserFallbackRunnerForTests(async (text, source, target, onProgress) => {
      calls += 1;
      onProgress?.({ file: 'model.onnx', progress: 50 });
      return `[${source}->${target}] ${text}`;
    });

    const first = await translateOnDevice('Hola, ¿cómo estás hoy amigo?', 'en', {
      allowFallback: true,
      onProgress: (p) => {
        if (typeof p.progress === 'number') progressUpdates.push(p.progress);
      },
    });
    const second = await translateOnDevice('Hola, ¿cómo estás hoy amigo?', 'en', {
      allowFallback: true,
    });

    expect(first).toEqual({
      text: '[es->en] Hola, ¿cómo estás hoy amigo?',
      sourceLanguage: 'es',
      targetLanguage: 'en',
      skipped: false,
    });
    expect(second.text).toBe('[es->en] Hola, ¿cómo estás hoy amigo?');
    expect(calls).toBe(1);
    expect(progressUpdates).toEqual([50]);
  });

  it('skips fallback translation when local eld detects the target language', async () => {
    let calls = 0;
    setBrowserFallbackRunnerForTests(async () => {
      calls += 1;
      return 'should not run';
    });

    const result = await translateOnDevice(
      'This message is already written in English for sure.',
      'en',
      { allowFallback: true }
    );

    expect(result.skipped).toBe(true);
    expect(result.sourceLanguage).toBe('en');
    expect(calls).toBe(0);
  });
});
