import { env, pipeline, type TranslationPipeline } from '@huggingface/transformers';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.useWasmCache = true;

interface TranslateWorkerRequest {
  id: string;
  text: string;
  sourceLanguage: string;
  targetLanguage: string;
}

interface ProgressEventPayload {
  status?: string;
  file?: string;
  progress?: number;
}

const pipelineCache = new Map<string, Promise<TranslationPipeline>>();

function postWorkerMessage(payload: Record<string, unknown>): void {
  (globalThis as unknown as { postMessage: (message: unknown) => void }).postMessage(payload);
}

async function getTranslatorPipeline(
  modelId: string,
  requestId: string
): Promise<TranslationPipeline> {
  const existing = pipelineCache.get(modelId);
  if (existing) return existing;

  const loadingPromise = pipeline('translation', modelId, {
    dtype: 'q8',
    progress_callback: (info: ProgressEventPayload) => {
      if (typeof info?.progress === 'number') {
        postWorkerMessage({
          id: requestId,
          type: 'progress',
          file: info.file,
          progress: Math.round(info.progress),
        });
      }
    },
  }).catch((err) => {
    pipelineCache.delete(modelId);
    throw err;
  });

  pipelineCache.set(modelId, loadingPromise);
  return loadingPromise;
}

async function runSingleModel(
  modelId: string,
  text: string,
  requestId: string
): Promise<string> {
  const translator = await getTranslatorPipeline(modelId, requestId);
  const output = await translator(text, { max_new_tokens: 512 });
  const translated = Array.isArray(output) ? output[0]?.translation_text : undefined;
  if (!translated) {
    throw new Error(`No translation returned by model ${modelId}.`);
  }
  return translated;
}

async function translateWithOpusMt(
  text: string,
  source: string,
  target: string,
  requestId: string
): Promise<string> {
  const directModel = `Xenova/opus-mt-${source}-${target}`;
  try {
    return await runSingleModel(directModel, text, requestId);
  } catch (directError) {
    if (source !== 'en' && target !== 'en') {
      const toEnglish = `Xenova/opus-mt-${source}-en`;
      const fromEnglish = `Xenova/opus-mt-en-${target}`;
      const englishText = await runSingleModel(toEnglish, text, requestId);
      return await runSingleModel(fromEnglish, englishText, requestId);
    }
    throw directError;
  }
}

globalThis.addEventListener('message', async (event: MessageEvent<TranslateWorkerRequest>) => {
  const { id, text, sourceLanguage, targetLanguage } = event.data;
  try {
    const translatedText = await translateWithOpusMt(text, sourceLanguage, targetLanguage, id);
    postWorkerMessage({ id, type: 'complete', text: translatedText });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    postWorkerMessage({ id, type: 'error', error: message });
  }
});
