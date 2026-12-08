export class TranslationUnavailableError extends Error {
  readonly canUseFallback: boolean;

  constructor(
    message = 'On-device translation is not available on this device.',
    options?: { canUseFallback?: boolean }
  ) {
    super(message);
    this.name = 'TranslationUnavailableError';
    this.canUseFallback = Boolean(options?.canUseFallback);
  }
}

export interface TranslationPrefs {
  understoodLanguages: string[];
  autoTranslateRooms: Record<string, boolean>;
  browserFallbackEnabled: boolean;
}

export interface TranslationProgress {
  file?: string;
  progress?: number;
}

export type BrowserFallbackRunner = (
  text: string,
  sourceLanguage: string,
  targetLanguage: string,
  onProgress?: (progress: TranslationProgress) => void
) => Promise<string>;

const PREFS_KEY = 'hushchat:translation_prefs_v1';
const cache = new Map<string, string>();
let fallbackWorker: Worker | null = null;
let requestSeq = 0;
let customFallbackRunner: BrowserFallbackRunner | null = null;

type TranslationApi = {
  create: (options: { sourceLanguage: string; targetLanguage: string }) => Promise<{
    translate: (text: string) => Promise<string>;
  }>;
  availability?: (options: { sourceLanguage: string; targetLanguage: string }) => Promise<string>;
};

type TranslationGlobals = typeof globalThis & {
  Translator?: TranslationApi;
  translation?: { createTranslator: TranslationApi['create'] };
};

export function bcp47Primary(tag: string): string {
  return (tag || 'en').split(/[-_]/)[0].toLowerCase();
}

export function defaultTargetLanguage(): string {
  if (typeof navigator === 'undefined' || !navigator.language) return 'en';
  return bcp47Primary(navigator.language);
}

export function getTranslationPrefs(): TranslationPrefs {
  const defaultLang = defaultTargetLanguage();
  const defaults: TranslationPrefs = {
    understoodLanguages: [defaultLang],
    autoTranslateRooms: {},
    browserFallbackEnabled: false,
  };
  if (typeof localStorage === 'undefined') {
    return defaults;
  }
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed = JSON.parse(raw);
    return {
      understoodLanguages: Array.isArray(parsed.understoodLanguages)
        ? parsed.understoodLanguages.map(bcp47Primary)
        : [defaultLang],
      autoTranslateRooms: parsed.autoTranslateRooms || {},
      browserFallbackEnabled: Boolean(parsed.browserFallbackEnabled),
    };
  } catch {
    return defaults;
  }
}

export function saveTranslationPrefs(next: Partial<TranslationPrefs>): TranslationPrefs {
  const current = getTranslationPrefs();
  const updated: TranslationPrefs = {
    understoodLanguages: next.understoodLanguages
      ? Array.from(new Set(next.understoodLanguages.map(bcp47Primary)))
      : current.understoodLanguages,
    autoTranslateRooms: next.autoTranslateRooms ?? current.autoTranslateRooms,
    browserFallbackEnabled:
      typeof next.browserFallbackEnabled === 'boolean'
        ? next.browserFallbackEnabled
        : current.browserFallbackEnabled,
  };
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(PREFS_KEY, JSON.stringify(updated));
    window.dispatchEvent(new Event('hushchat:translation-prefs-changed'));
  }
  return updated;
}

export function isBrowserFallbackEnabled(): boolean {
  return getTranslationPrefs().browserFallbackEnabled;
}

export function setBrowserFallbackEnabled(enabled: boolean): TranslationPrefs {
  return saveTranslationPrefs({ browserFallbackEnabled: enabled });
}

export function isRoomAutoTranslateEnabled(roomId: string): boolean {
  return Boolean(getTranslationPrefs().autoTranslateRooms[roomId]);
}

export function setRoomAutoTranslate(roomId: string, enabled: boolean): void {
  const current = getTranslationPrefs();
  saveTranslationPrefs({
    autoTranslateRooms: { ...current.autoTranslateRooms, [roomId]: enabled },
  });
}

export function hasNativeBrowserTranslator(): boolean {
  const g = globalThis as TranslationGlobals;
  return Boolean(g.Translator?.create || g.translation?.createTranslator);
}

export function hasNativeLanguageDetector(): boolean {
  const detector = (globalThis as typeof globalThis & {
    LanguageDetector?: { create?: unknown };
  }).LanguageDetector;
  return typeof detector?.create === 'function';
}

export function isOnDeviceTranslatorAvailable(): boolean {
  return hasNativeBrowserTranslator() && hasNativeLanguageDetector();
}

export function isBrowserFallbackSupported(): boolean {
  return typeof Worker !== 'undefined';
}

export function translationCacheKey(text: string, target: string, source: string): string {
  return `${source}:${target}:${text}`;
}

export function clearTranslationCache(): void {
  cache.clear();
}

export function setBrowserFallbackRunnerForTests(runner: BrowserFallbackRunner | null): void {
  customFallbackRunner = runner;
}

async function detectWithLocalEld(text: string): Promise<string> {
  const { eld } = await import('eld/extrasmall');
  const detected = eld.detect(text);
  const lang = detected?.language;
  if (!lang) {
    throw new TranslationUnavailableError('Could not identify the message language on-device.');
  }
  return bcp47Primary(lang);
}

async function detectSourceLanguage(
  text: string,
  options?: { allowFallback?: boolean }
): Promise<string> {
  const Detector = (
    globalThis as {
      LanguageDetector?: {
        create: () => Promise<{
          detect: (input: string) => Promise<Array<{ detectedLanguage?: string; language?: string; confidence?: number }>>;
        }>;
      };
    }
  ).LanguageDetector;

  if (!Detector?.create) {
    if (options?.allowFallback) {
      return detectWithLocalEld(text);
    }
    throw new TranslationUnavailableError(
      'This browser does not support on-device language detection required for translation.',
      { canUseFallback: isBrowserFallbackSupported() }
    );
  }

  const detector = await Detector.create();
  const results = await detector.detect(text);
  const top = results?.[0];
  const lang = top?.detectedLanguage || top?.language;
  if (!lang || lang === 'und' || (top?.confidence ?? 1) < 0.5) {
    if (options?.allowFallback) {
      return detectWithLocalEld(text);
    }
    throw new TranslationUnavailableError('Could not identify the message language on-device.');
  }
  return bcp47Primary(lang);
}

function getFallbackWorker(): Worker {
  if (!isBrowserFallbackSupported()) {
    throw new TranslationUnavailableError(
      'This browser does not support Web Workers needed for the local translation fallback.'
    );
  }
  if (!fallbackWorker) {
    fallbackWorker = new Worker(new URL('./translate.worker.ts', import.meta.url), {
      type: 'module',
    });
  }
  return fallbackWorker;
}

async function runBrowserFallbackWorker(
  text: string,
  sourceLanguage: string,
  targetLanguage: string,
  onProgress?: (progress: TranslationProgress) => void
): Promise<string> {
  if (customFallbackRunner) {
    return customFallbackRunner(text, sourceLanguage, targetLanguage, onProgress);
  }

  const worker = getFallbackWorker();
  const id = `tr-${++requestSeq}`;

  return new Promise<string>((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('message', handleMessage);
      worker.removeEventListener('error', handleError);
    };

    const handleMessage = (
      event: MessageEvent<{
        id?: string;
        type?: 'progress' | 'complete' | 'error';
        file?: string;
        progress?: number;
        text?: string;
        error?: string;
      }>
    ) => {
      const data = event.data;
      if (!data || data.id !== id) return;

      if (data.type === 'progress') {
        onProgress?.({ file: data.file, progress: data.progress });
        return;
      }
      if (data.type === 'complete' && typeof data.text === 'string') {
        cleanup();
        resolve(data.text);
        return;
      }
      if (data.type === 'error') {
        cleanup();
        reject(
          new TranslationUnavailableError(
            data.error ||
              `Could not load a free on-device model for ${sourceLanguage} to ${targetLanguage}.`
          )
        );
      }
    };

    const handleError = (event: ErrorEvent) => {
      cleanup();
      reject(
        new TranslationUnavailableError(
          event.message || 'Local browser translation worker failed to start.'
        )
      );
    };

    worker.addEventListener('message', handleMessage);
    worker.addEventListener('error', handleError);
    worker.postMessage({ id, text, sourceLanguage, targetLanguage });
  });
}

export async function translateOnDevice(
  text: string,
  targetLanguage?: string,
  options?: {
    force?: boolean;
    allowFallback?: boolean;
    onProgress?: (progress: TranslationProgress) => void;
  }
): Promise<{
  text: string;
  sourceLanguage: string;
  targetLanguage: string;
  skipped: boolean;
}> {
  const prefs = getTranslationPrefs();
  const target = bcp47Primary(targetLanguage || defaultTargetLanguage());
  const allowFallback = options?.allowFallback ?? prefs.browserFallbackEnabled;

  if (!text.trim()) {
    return { text, sourceLanguage: target, targetLanguage: target, skipped: true };
  }

  const nativeTranslator =
    (globalThis as TranslationGlobals).Translator?.create ??
    (globalThis as TranslationGlobals).translation?.createTranslator;

  if (!nativeTranslator && !allowFallback) {
    throw new TranslationUnavailableError(
      'Your browser does not support its on-device Translator API.',
      { canUseFallback: isBrowserFallbackSupported() }
    );
  }

  const source = await detectSourceLanguage(text, { allowFallback });

  // Skip if detected language is target or already in user's "understoodLanguages" (unless user clicked manual button)
  if (source === target || (!options?.force && prefs.understoodLanguages.includes(source))) {
    return { text, sourceLanguage: source, targetLanguage: target, skipped: true };
  }

  const key = translationCacheKey(text, target, source);
  const cached = cache.get(key);
  if (cached) {
    return { text: cached, sourceLanguage: source, targetLanguage: target, skipped: false };
  }

  if (nativeTranslator) {
    const globals = globalThis as TranslationGlobals;
    const apiOptions = { sourceLanguage: source, targetLanguage: target };
    let nativeUnavailable = false;
    if (globals.Translator?.availability) {
      const availability = await globals.Translator.availability(apiOptions);
      if (availability === 'unavailable') {
        nativeUnavailable = true;
      }
    }
    if (!nativeUnavailable) {
      const translator = await nativeTranslator(apiOptions);
      const translated = await translator.translate(text);
      cache.set(key, translated);
      return { text: translated, sourceLanguage: source, targetLanguage: target, skipped: false };
    }
    if (!allowFallback) {
      throw new TranslationUnavailableError(
        `Your browser does not have a translation model for ${source} to ${target}.`,
        { canUseFallback: isBrowserFallbackSupported() }
      );
    }
  }

  const translated = await runBrowserFallbackWorker(
    text,
    source,
    target,
    options?.onProgress
  );
  cache.set(key, translated);
  return { text: translated, sourceLanguage: source, targetLanguage: target, skipped: false };
}
