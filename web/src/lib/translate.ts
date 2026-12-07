export class TranslationUnavailableError extends Error {
  constructor(message = 'On-device translation is not available in this browser.') {
    super(message);
    this.name = 'TranslationUnavailableError';
  }
}

type TranslatorLike = {
  translate: (text: string) => Promise<string>;
};

const cache = new Map<string, string>();

export function bcp47Primary(tag: string): string {
  return (tag || 'en').split(/[-_]/)[0].toLowerCase();
}

export function defaultTargetLanguage(): string {
  if (typeof navigator === 'undefined' || !navigator.language) return 'en';
  return bcp47Primary(navigator.language);
}

export function isOnDeviceTranslatorAvailable(): boolean {
  const g = globalThis as Record<string, unknown>;
  const translator = g.Translator;
  const translation = g.translation as { createTranslator?: unknown } | undefined;
  return typeof translator === 'function' || typeof translation?.createTranslator === 'function';
}

export function translationCacheKey(text: string, target: string, source: string): string {
  return `${source}:${target}:${text}`;
}

export function clearTranslationCache(): void {
  cache.clear();
}

async function detectSourceLanguage(text: string): Promise<string> {
  const Detector = (
    globalThis as {
      LanguageDetector?: {
        create: () => Promise<{
          detect: (input: string) => Promise<Array<{ detectedLanguage?: string; language?: string }>>;
        }>;
      };
    }
  ).LanguageDetector;

  if (!Detector?.create) {
    throw new TranslationUnavailableError(
      'This browser cannot detect language on-device. Try Chrome with Translator enabled.'
    );
  }

  const detector = await Detector.create();
  const results = await detector.detect(text);
  const top = results?.[0];
  const lang = top?.detectedLanguage || top?.language;
  if (!lang || lang === 'und') {
    throw new TranslationUnavailableError('Could not detect the message language on-device.');
  }
  return bcp47Primary(lang);
}

async function createTranslator(sourceLanguage: string, targetLanguage: string): Promise<TranslatorLike> {
  const g = globalThis as {
    Translator?: {
      availability?: (opts: {
        sourceLanguage: string;
        targetLanguage: string;
      }) => Promise<string>;
      create: (opts: { sourceLanguage: string; targetLanguage: string }) => Promise<TranslatorLike>;
    };
    translation?: {
      createTranslator: (opts: {
        sourceLanguage: string;
        targetLanguage: string;
      }) => Promise<TranslatorLike>;
    };
  };

  if (g.Translator?.create) {
    const availability = g.Translator.availability
      ? await g.Translator.availability({ sourceLanguage, targetLanguage })
      : 'available';
    if (availability === 'unavailable') {
      throw new TranslationUnavailableError(
        `No on-device model for ${sourceLanguage} → ${targetLanguage}.`
      );
    }
    return g.Translator.create({ sourceLanguage, targetLanguage });
  }

  if (g.translation?.createTranslator) {
    return g.translation.createTranslator({ sourceLanguage, targetLanguage });
  }

  throw new TranslationUnavailableError();
}

export async function translateOnDevice(
  text: string,
  targetLanguage = defaultTargetLanguage()
): Promise<{
  text: string;
  sourceLanguage: string;
  targetLanguage: string;
  skipped: boolean;
}> {
  if (!text.trim()) {
    const target = bcp47Primary(targetLanguage);
    return { text, sourceLanguage: target, targetLanguage: target, skipped: true };
  }

  if (!isOnDeviceTranslatorAvailable()) {
    throw new TranslationUnavailableError(
      'On-device translation needs a browser with the Translator API (for example recent Chrome). Text is never sent to a server.'
    );
  }

  const target = bcp47Primary(targetLanguage);
  const source = await detectSourceLanguage(text);
  if (source === target) {
    return { text, sourceLanguage: source, targetLanguage: target, skipped: true };
  }

  const key = translationCacheKey(text, target, source);
  const cached = cache.get(key);
  if (cached) {
    return { text: cached, sourceLanguage: source, targetLanguage: target, skipped: false };
  }

  const translator = await createTranslator(source, target);
  const translated = await translator.translate(text);
  cache.set(key, translated);
  return { text: translated, sourceLanguage: source, targetLanguage: target, skipped: false };
}
