import {
  LocalEndpointsConfig,
  MetadataVariant,
  ProducerEditPlan,
  ScriptArtifactPayload,
  ScriptScene,
  SharedProjectContext,
  StoryBibleMetadata,
  TimelineClip,
} from '../../src/shared/contracts';
import { composeSceneContextNotes } from '../../src/shared/projectContext';
import { loadDb } from '../core/storage';

export interface EndpointProbeResult {
  key: 'llm' | 'tts' | 'image' | 'stt' | 'audio';
  backend: string;
  url: string;
  configured: boolean;
  online: boolean;
  capable: boolean;
  statusText: string;
  lastError?: string;
  detectedModels?: string[];
  checkedAt: string;
}

const PROBE_CACHE_TTL_MS = 15_000;
let probeCache: { signature: string; cachedAtMs: number; results: EndpointProbeResult[] } | null = null;

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 1500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function cleanBaseUrl(raw: string): string {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Некоректний URL локального сервера: "${trimmed}". Вкажіть повну адресу з http:// або https:// (наприклад http://127.0.0.1:11434).`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Непідтримуваний протокол URL "${parsed.protocol}" для локального сервера. Дозволено лише http:// або https://.`);
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

async function readUpstreamJsonSafely<T>(res: Response, serviceLabel: string): Promise<T> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error(`${serviceLabel} повернув порожню відповідь (HTTP ${res.status}).`);
  }
  if (contentType.includes('text/html') || /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 140);
    throw new Error(
      `${serviceLabel}: UNEXPECTED_CONTENT_TYPE — отримано HTML (${contentType || 'text/html'}, HTTP ${res.status}) замість JSON: ${snippet}`
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 140);
    throw new Error(`${serviceLabel} повернув не-JSON відповідь (HTTP ${res.status}): ${snippet}`);
  }
}

export function validateImagePayloadBuffer(buffer: Buffer, contentType?: string, label = 'Image provider'): string {
  if (!buffer || buffer.length === 0) {
    throw new Error(`${label}: EMPTY_BUFFER — отримано порожнє зображення.`);
  }
  const lowMime = String(contentType || '').toLowerCase();
  const head = buffer.toString('utf8', 0, Math.min(128, buffer.length)).trimStart();
  if (lowMime.includes('text/html') || /^<!doctype\s+html/i.test(head) || /^<html[\s>]/i.test(head)) {
    throw new Error(`${label}: UNEXPECTED_CONTENT_TYPE — отримано HTML замість зображення: ${head.slice(0, 120)}`);
  }
  if (lowMime.includes('application/json') || (head.startsWith('{') && head.includes('"error"'))) {
    throw new Error(`${label}: UNEXPECTED_CONTENT_TYPE — отримано JSON замість зображення: ${head.slice(0, 120)}`);
  }
  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp =
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP';
  if (!isPng && !isJpeg && !isWebp) {
    throw new Error(`${label}: DECODING_ERROR — файл не має валідної сигнатури PNG/JPEG/WEBP.`);
  }
  return isJpeg ? 'image/jpeg' : isWebp ? 'image/webp' : 'image/png';
}

function isLoopbackUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/i.test(url);
}

function formatOfflineReason(url: string, detail: string): string {
  if (isLoopbackUrl(url)) {
    return `Офлайн (${detail}). У хмарному середовищі 127.0.0.1 вказує на сам контейнер, а не на ваш ПК — запустіть сервер локально або підключіть публічний URL/тунель.`;
  }
  return `Офлайн (${detail})`;
}

async function probeHttpEndpoint(url: string, timeoutMs = 1300): Promise<{ ok: boolean; status: number; detail: string; bodyText?: string }> {
  const res = await fetchWithTimeout(url, {}, timeoutMs);
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const bodyText = await res.text().catch(() => '');
  const looksLikeHtml404 = contentType.includes('text/html') && (res.status >= 400 || /not found|404/i.test(bodyText));

  if (!res.ok || res.status >= 400 || looksLikeHtml404) {
    return {
      ok: false,
      status: res.status,
      detail: `HTTP ${res.status}${looksLikeHtml404 ? ' (HTML error/404 page)' : ''}`,
      bodyText,
    };
  }
  return { ok: true, status: res.status, detail: `HTTP ${res.status}`, bodyText };
}

function modelMatchesConfigured(configuredName: string, detectedModels: string[]): boolean {
  if (!configuredName.trim() || detectedModels.length === 0) return false;
  const target = configuredName.trim().toLowerCase();
  const targetBase = target.split(':')[0];
  return detectedModels.some((m) => {
    const candidate = m.trim().toLowerCase();
    return candidate === target || candidate.split(':')[0] === targetBase;
  });
}

export async function getCachedOrFreshProbes(
  config?: LocalEndpointsConfig,
  forceRefresh = false
): Promise<EndpointProbeResult[]> {
  const cfg = config || loadDb().settings.routing.localEndpoints;
  const signature = JSON.stringify(cfg);
  if (
    !forceRefresh &&
    probeCache &&
    probeCache.signature === signature &&
    Date.now() - probeCache.cachedAtMs < PROBE_CACHE_TTL_MS
  ) {
    return probeCache.results;
  }
  const results = await probeLocalEndpoints(cfg);
  probeCache = { signature, cachedAtMs: Date.now(), results };
  return results;
}

export async function probeLocalEndpoints(config?: LocalEndpointsConfig): Promise<EndpointProbeResult[]> {
  const cfg = config || loadDb().settings.routing.localEndpoints;
  const now = new Date().toISOString();

  const probes: Array<Promise<EndpointProbeResult>> = [
    (async (): Promise<EndpointProbeResult> => {
      let base = '';
      try {
        base = cleanBaseUrl(cfg.llmBaseUrl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Некоректний URL LLM';
        return {
          key: 'llm',
          backend: cfg.llmBackend,
          url: String(cfg.llmBaseUrl || '').trim(),
          configured: true,
          online: false,
          capable: false,
          statusText: msg,
          lastError: msg,
          checkedAt: now,
        };
      }
      if (!base) {
        return {
          key: 'llm',
          backend: cfg.llmBackend,
          url: '',
          configured: false,
          online: false,
          capable: false,
          statusText: 'URL не вказано',
          lastError: 'URL локального LLM не задано',
          checkedAt: now,
        };
      }
      try {
        if (cfg.llmBackend === 'ollama') {
          const probe = await probeHttpEndpoint(`${base}/api/tags`, 1400);
          if (!probe.ok) throw new Error(probe.detail);
          const data = JSON.parse(probe.bodyText || '{}') as { models?: Array<{ name: string }> };
          const names = (data.models || []).map((m) => m.name);
          const hasConfigured = modelMatchesConfigured(cfg.llmModelName, names);
          const capable = names.length > 0 && hasConfigured;
          const statusText = !names.length
            ? `Ollama доступний, але немає жодної завантаженої моделі (потрібна ${cfg.llmModelName})`
            : !hasConfigured
              ? `Ollama активний (${names.length} мод.), але "${cfg.llmModelName}" не знайдено`
              : `Ollama активний (${names.length} моделей, "${cfg.llmModelName}" готова)`;
          return {
            key: 'llm',
            backend: cfg.llmBackend,
            url: base,
            configured: true,
            online: true,
            capable,
            statusText,
            lastError: capable ? undefined : statusText,
            detectedModels: names,
            checkedAt: now,
          };
        }
        const probe = await probeHttpEndpoint(`${base}/v1/models`, 1400);
        if (!probe.ok) throw new Error(probe.detail);
        const data = JSON.parse(probe.bodyText || '{}') as { data?: Array<{ id: string }> };
        const names = (data.data || []).map((m) => m.id);
        const capable = names.length > 0;
        return {
          key: 'llm',
          backend: cfg.llmBackend,
          url: base,
          configured: true,
          online: true,
          capable,
          statusText: capable
            ? `OpenAI-сумісний сервер активний (${names.length} моделей)`
            : 'OpenAI-сумісний сервер доступний, але список моделей порожній',
          lastError: capable ? undefined : 'Сервер не повернув жодної активної моделі в /v1/models',
          detectedModels: names,
          checkedAt: now,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'немає з’єднання';
        const reason = formatOfflineReason(base, msg);
        return {
          key: 'llm',
          backend: cfg.llmBackend,
          url: base,
          configured: true,
          online: false,
          capable: false,
          statusText: reason,
          lastError: reason,
          checkedAt: now,
        };
      }
    })(),
    (async (): Promise<EndpointProbeResult> => {
      if (cfg.ttsBackend === 'local_wav') {
        return {
          key: 'tts',
          backend: cfg.ttsBackend,
          url: 'FFmpeg built-in',
          configured: true,
          online: true,
          capable: true,
          statusText: 'Вбудований FFmpeg WAV Synth активний (лише тонові таймінг-доріжки)',
          checkedAt: now,
        };
      }
      const base = cleanBaseUrl(cfg.ttsBaseUrl);
      if (!base) {
        return {
          key: 'tts',
          backend: cfg.ttsBackend,
          url: '',
          configured: false,
          online: false,
          capable: false,
          statusText: 'URL локального TTS не вказано',
          lastError: 'URL локального TTS не задано',
          checkedAt: now,
        };
      }
      try {
        const paths = cfg.ttsBackend === 'piper_http' ? ['/voices', '/'] : ['/v1/models', '/health', '/'];
        let lastDetail = 'Сервер не відповів';
        for (const p of paths) {
          const probe = await probeHttpEndpoint(`${base}${p}`, 1200);
          if (probe.ok || (cfg.ttsBackend === 'piper_http' && probe.status === 405)) {
            return {
              key: 'tts',
              backend: cfg.ttsBackend,
              url: base,
              configured: true,
              online: true,
              capable: true,
              statusText: `Локальний TTS доступний (${cfg.ttsBackend})`,
              checkedAt: now,
            };
          }
          lastDetail = probe.detail;
        }
        const reason = formatOfflineReason(base, lastDetail);
        return {
          key: 'tts',
          backend: cfg.ttsBackend,
          url: base,
          configured: true,
          online: false,
          capable: false,
          statusText: reason,
          lastError: reason,
          checkedAt: now,
        };
      } catch (err) {
        const reason = formatOfflineReason(base, err instanceof Error ? err.message : 'немає з’єднання');
        return {
          key: 'tts',
          backend: cfg.ttsBackend,
          url: base,
          configured: true,
          online: false,
          capable: false,
          statusText: reason,
          lastError: reason,
          checkedAt: now,
        };
      }
    })(),
    (async (): Promise<EndpointProbeResult> => {
      if (cfg.imageBackend === 'local_procedural') {
        return {
          key: 'image',
          backend: cfg.imageBackend,
          url: 'FFmpeg built-in',
          configured: true,
          online: true,
          capable: true,
          statusText: 'Вбудований локальний процедурний рендер сцен активний',
          checkedAt: now,
        };
      }
      const base = cleanBaseUrl(cfg.imageBaseUrl);
      if (!base) {
        return {
          key: 'image',
          backend: cfg.imageBackend,
          url: '',
          configured: false,
          online: false,
          capable: false,
          statusText: 'URL локального Image сервера не вказано',
          lastError: 'URL локального Image сервера не задано',
          checkedAt: now,
        };
      }
      try {
        const probePath =
          cfg.imageBackend === 'comfyui'
            ? '/system_stats'
            : cfg.imageBackend === 'automatic1111'
              ? '/sdapi/v1/sd-models'
              : '/health';
        const probe = await probeHttpEndpoint(`${base}${probePath}`, 1200);
        if (!probe.ok) {
          const reason = formatOfflineReason(base, probe.detail);
          return {
            key: 'image',
            backend: cfg.imageBackend,
            url: base,
            configured: true,
            online: false,
            capable: false,
            statusText: reason,
            lastError: reason,
            checkedAt: now,
          };
        }
        return {
          key: 'image',
          backend: cfg.imageBackend,
          url: base,
          configured: true,
          online: true,
          capable: true,
          statusText: `Локальний Image сервер активний (${cfg.imageBackend})`,
          checkedAt: now,
        };
      } catch (err) {
        const reason = formatOfflineReason(base, err instanceof Error ? err.message : 'немає з’єднання');
        return {
          key: 'image',
          backend: cfg.imageBackend,
          url: base,
          configured: true,
          online: false,
          capable: false,
          statusText: reason,
          lastError: reason,
          checkedAt: now,
        };
      }
    })(),
    (async (): Promise<EndpointProbeResult> => {
      if (cfg.sttBackend === 'script_sync') {
        return {
          key: 'stt',
          backend: cfg.sttBackend,
          url: 'Built-in deterministic sync',
          configured: true,
          online: true,
          capable: true,
          statusText: 'Детермінована синхронізація зі сценарієм активна',
          checkedAt: now,
        };
      }
      const base = cleanBaseUrl(cfg.sttBaseUrl);
      if (!base) {
        return {
          key: 'stt',
          backend: cfg.sttBackend,
          url: '',
          configured: false,
          online: false,
          capable: false,
          statusText: 'URL локального Whisper STT не вказано',
          lastError: 'URL локального STT не задано',
          checkedAt: now,
        };
      }
      try {
        const paths = cfg.sttBackend === 'faster_whisper_http' ? ['/health', '/v1/models'] : ['/health', '/'];
        let lastDetail = 'Сервер не відповів';
        for (const p of paths) {
          const probe = await probeHttpEndpoint(`${base}${p}`, 1200);
          if (probe.ok) {
            return {
              key: 'stt',
              backend: cfg.sttBackend,
              url: base,
              configured: true,
              online: true,
              capable: true,
              statusText: `Локальний Whisper STT активний (${cfg.sttBackend})`,
              checkedAt: now,
            };
          }
          lastDetail = probe.detail;
        }
        const reason = formatOfflineReason(base, lastDetail);
        return {
          key: 'stt',
          backend: cfg.sttBackend,
          url: base,
          configured: true,
          online: false,
          capable: false,
          statusText: reason,
          lastError: reason,
          checkedAt: now,
        };
      } catch (err) {
        const reason = formatOfflineReason(base, err instanceof Error ? err.message : 'немає з’єднання');
        return {
          key: 'stt',
          backend: cfg.sttBackend,
          url: base,
          configured: true,
          online: false,
          capable: false,
          statusText: reason,
          lastError: reason,
          checkedAt: now,
        };
      }
    })(),
    (async (): Promise<EndpointProbeResult> => {
      if (cfg.audioBackend === 'local_synth') {
        return {
          key: 'audio',
          backend: cfg.audioBackend,
          url: 'FFmpeg built-in',
          configured: true,
          online: true,
          capable: true,
          statusText: 'Вбудований локальний FFmpeg аудіосинтез активний',
          checkedAt: now,
        };
      }
      const base = cleanBaseUrl(cfg.audioBaseUrl);
      if (!base) {
        return {
          key: 'audio',
          backend: cfg.audioBackend,
          url: '',
          configured: false,
          online: false,
          capable: false,
          statusText: 'URL ACE-Step не вказано',
          lastError: 'URL ACE-Step не задано',
          checkedAt: now,
        };
      }
      try {
        const probe = await probeHttpEndpoint(`${base}/`, 1200);
        if (!probe.ok) {
          const reason = formatOfflineReason(base, probe.detail);
          return {
            key: 'audio',
            backend: cfg.audioBackend,
            url: base,
            configured: true,
            online: false,
            capable: false,
            statusText: reason,
            lastError: reason,
            checkedAt: now,
          };
        }
        return {
          key: 'audio',
          backend: cfg.audioBackend,
          url: base,
          configured: true,
          online: true,
          capable: true,
          statusText: 'ACE-Step сервер активний',
          checkedAt: now,
        };
      } catch (err) {
        const reason = formatOfflineReason(base, err instanceof Error ? err.message : 'немає з’єднання');
        return {
          key: 'audio',
          backend: cfg.audioBackend,
          url: base,
          configured: true,
          online: false,
          capable: false,
          statusText: reason,
          lastError: reason,
          checkedAt: now,
        };
      }
    })(),
  ];

  const results = await Promise.all(probes);
  probeCache = { signature: JSON.stringify(cfg), cachedAtMs: Date.now(), results };
  return results;
}

function resolveLocalLlmModelName(configuredName: string, requestedModelId?: string): string {
  const fallback = configuredName || 'qwen2.5:7b-instruct';
  if (!requestedModelId || requestedModelId === 'local-qwen-instruct') return fallback;
  if (requestedModelId === 'local-deepseek-distill') return 'deepseek-r1-distill-qwen-7b';
  if (requestedModelId === 'local-llama-open') return 'llama3.2-3b-instruct';
  return requestedModelId;
}

export async function callLocalLlmText(params: {
  systemInstruction: string;
  prompt: string;
  jsonMode?: boolean;
  modelId?: string;
}): Promise<{ text: string; modelUsed: string; modelVersion: string }> {
  const cfg = loadDb().settings.routing.localEndpoints;
  const base = cleanBaseUrl(cfg.llmBaseUrl);
  if (!base) {
    throw new Error('Локальний LLM endpoint не налаштовано (Ollama / llama.cpp / LM Studio).');
  }
  const model = resolveLocalLlmModelName(cfg.llmModelName, params.modelId);

  if (cfg.llmBackend === 'ollama') {
    const res = await fetchWithTimeout(
      `${base}/api/chat`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          format: params.jsonMode ? 'json' : undefined,
          messages: [
            { role: 'system', content: params.systemInstruction },
            { role: 'user', content: params.prompt },
          ],
        }),
      },
      60000
    );
    if (!res.ok) {
      throw new Error(`Ollama повернув помилку HTTP ${res.status}`);
    }
    const data = await readUpstreamJsonSafely<{ message?: { content?: string }; model?: string }>(res, 'Ollama');
    const text = data.message?.content?.trim();
    if (!text) throw new Error('Ollama повернув порожню відповідь.');
    return {
      text,
      modelUsed: `Ollama (${data.model || model})`,
      modelVersion: data.model || model,
    };
  }

  // OpenAI-compatible (LM Studio, llama.cpp server, vLLM)
  const res = await fetchWithTimeout(
    `${base}/v1/chat/completions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0.7,
        response_format: params.jsonMode ? { type: 'json_object' } : undefined,
        messages: [
          { role: 'system', content: params.systemInstruction },
          { role: 'user', content: params.prompt },
        ],
      }),
    },
    60000
  );
  if (!res.ok) {
    throw new Error(`Локальний OpenAI-сумісний LLM повернув HTTP ${res.status}`);
  }
  const data = await readUpstreamJsonSafely<{
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
  }>(res, 'Local OpenAI-Compat LLM');
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Локальний LLM повернув порожню відповідь.');
  return {
    text,
    modelUsed: `Local OpenAI-Compat (${data.model || model})`,
    modelVersion: data.model || model,
  };
}

export function parseJsonSafely<T>(raw: string): T {
  const cleaned = String(raw || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  if (!cleaned) {
    throw new Error('Локальний AI повернув порожній текст замість JSON.');
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const objStart = cleaned.indexOf('{');
    const objEnd = cleaned.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        return JSON.parse(cleaned.slice(objStart, objEnd + 1)) as T;
      } catch {
        // try array below
      }
    }
    const arrStart = cleaned.indexOf('[');
    const arrEnd = cleaned.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      try {
        return JSON.parse(cleaned.slice(arrStart, arrEnd + 1)) as T;
      } catch {
        // fall through
      }
    }
    throw new Error(`Локальний AI повернув некоректний JSON (${cleaned.slice(0, 100)}).`);
  }
}

export async function generateLocalStory(params: {
  idea: string;
  genre: string;
  audience: string;
  language: string;
  narrativeStyle: string;
  targetDurationMin: number;
  modelId?: string;
}): Promise<ScriptArtifactPayload> {
  const targetMinutes = Math.max(1, Math.min(30, Math.round(Number(params.targetDurationMin) || 3)));
  const targetScenesCount = Math.max(3, Math.min(10, Math.round(targetMinutes * 1.5)));
  const res = await callLocalLlmText({
    jsonMode: true,
    modelId: params.modelId,
    systemInstruction:
      'You are an expert YouTube showrunner. Return valid JSON matching {"concept": string, "structureNotes": string, "analysisSummary": string, "storyBible": {"atmosphere": string, "visualStyle": string, "lightingRules": string, "cameraRules": string, "characters": [{"id": string, "name": string, "role": string, "visualDescription": string, "clothingAndFeatures": string}], "locations": [{"id": string, "name": string, "visualCharacteristics": string, "timeOfDay": string, "lightingAndWeather": string}]}, "scenes": [{"title": string, "whatHappens": string, "characterIds": string[], "locationId": string, "timeAndLighting": string, "continuityFromPrev": string, "continuityToNext": string, "narration": string, "visualPrompt": string, "audioCue": string, "estimatedDurationSec": number}]}. Preserve character/location continuity across scenes.',
    prompt: `Створи концепцію та сценарій для YouTube мовою "${params.language}".
Ідея: ${params.idea}
Жанр: ${params.genre}
Аудиторія: ${params.audience}
Стиль: ${params.narrativeStyle}
Кількість сцен: ${targetScenesCount} (~${targetMinutes} хв, драматургія: Гачок -> Ескалація -> Кульмінація -> Розв’язка).
Опиши персонажів (зовнішність, одяг, деталі) та локації (освітлення, час доби) у storyBible та прив'яжи кожну сцену.
Поверни виключно JSON.`,
  });

  const parsed = parseJsonSafely<{
    concept?: string;
    structureNotes?: string;
    analysisSummary?: string;
    storyBible?: Partial<StoryBibleMetadata>;
    scenes?: Array<{
      title?: string;
      whatHappens?: string;
      characterIds?: string[];
      locationId?: string;
      timeAndLighting?: string;
      continuityFromPrev?: string;
      continuityToNext?: string;
      narration?: string;
      visualPrompt?: string;
      audioCue?: string;
      estimatedDurationSec?: number;
    }>;
  }>(res.text);

  const rawScenes = Array.isArray(parsed.scenes) ? parsed.scenes.filter((s) => s && String(s.narration || '').trim()) : [];
  if (rawScenes.length === 0) {
    throw new Error('Локальний AI повернув сценарій без валідних сцен. Перевірте промпт або модель.');
  }

  const storyBible: StoryBibleMetadata | undefined = parsed.storyBible
    ? {
        atmosphere: String(parsed.storyBible.atmosphere || params.narrativeStyle).trim(),
        visualStyle: String(parsed.storyBible.visualStyle || 'Cinematic 35mm, consistent palette').trim(),
        lightingRules: String(parsed.storyBible.lightingRules || '').trim(),
        cameraRules: String(parsed.storyBible.cameraRules || '').trim(),
        characters: Array.isArray(parsed.storyBible.characters)
          ? parsed.storyBible.characters.map((c, idx) => ({
              id: String(c.id || `char_${idx + 1}`).trim(),
              name: String(c.name || `Персонаж ${idx + 1}`).trim(),
              role: String(c.role || 'Учасник подій').trim(),
              visualDescription: String(c.visualDescription || '').trim(),
              clothingAndFeatures: String(c.clothingAndFeatures || '').trim(),
            }))
          : [],
        locations: Array.isArray(parsed.storyBible.locations)
          ? parsed.storyBible.locations.map((l, idx) => ({
              id: String(l.id || `loc_${idx + 1}`).trim(),
              name: String(l.name || `Локація ${idx + 1}`).trim(),
              visualCharacteristics: String(l.visualCharacteristics || '').trim(),
              timeOfDay: String(l.timeOfDay || '').trim(),
              lightingAndWeather: String(l.lightingAndWeather || '').trim(),
            }))
          : [],
      }
    : undefined;

  const scenes: ScriptScene[] = rawScenes.map((s, idx) => ({
    id: `scene_${idx + 1}`,
    index: idx + 1,
    title: String(s.title || `Сцена ${idx + 1}`).trim(),
    narration: String(s.narration || '').trim(),
    visualPrompt: String(s.visualPrompt || s.title || '').trim(),
    audioCue: String(s.audioCue || 'Атмосферний фоновий супровід').trim(),
    estimatedDurationSec: Math.max(4, Math.min(180, Math.round(Number(s.estimatedDurationSec) || 15))),
    voiceoverEnabled: true,
    whatHappens: s.whatHappens ? String(s.whatHappens).trim() : undefined,
    characterIds: Array.isArray(s.characterIds) ? s.characterIds.map(String) : undefined,
    locationId: s.locationId ? String(s.locationId) : undefined,
    timeAndLighting: s.timeAndLighting ? String(s.timeAndLighting).trim() : undefined,
    continuityFromPrev: s.continuityFromPrev ? String(s.continuityFromPrev).trim() : undefined,
    continuityToNext: s.continuityToNext ? String(s.continuityToNext).trim() : undefined,
  }));

  return {
    idea: params.idea,
    concept: String(parsed.concept || params.idea).trim(),
    genre: params.genre,
    audience: params.audience,
    language: params.language,
    narrativeStyle: params.narrativeStyle,
    targetDurationMin: targetMinutes,
    structureNotes: String(parsed.structureNotes || 'Гачок -> Ескалація -> Кульмінація -> Фінал').trim(),
    analysisSummary: String(parsed.analysisSummary || '').trim(),
    storyBible,
    scenes,
    modelUsed: res.modelUsed,
    modelVersion: res.modelVersion,
  };
}

export async function rewriteLocalScene(params: {
  scene: ScriptScene;
  genre: string;
  language: string;
  instruction: string;
  modelId?: string;
}): Promise<{ scene: ScriptScene; modelUsed: string; modelVersion: string }> {
  const res = await callLocalLlmText({
    jsonMode: true,
    modelId: params.modelId,
    systemInstruction:
      'Return valid JSON: {"title": string, "narration": string, "visualPrompt": string, "audioCue": string, "estimatedDurationSec": number}.',
    prompt: `Перепиши одну сцену (${params.genre}, мова: ${params.language}).
Інструкція: ${params.instruction}
Поточна сцена: ${JSON.stringify(params.scene)}`,
  });
  const parsed = parseJsonSafely<Partial<ScriptScene>>(res.text);
  return {
    scene: {
      ...params.scene,
      title: parsed.title || params.scene.title,
      narration: parsed.narration || params.scene.narration,
      visualPrompt: parsed.visualPrompt || params.scene.visualPrompt,
      audioCue: parsed.audioCue || params.scene.audioCue,
      estimatedDurationSec: Math.max(4, Math.round(parsed.estimatedDurationSec || params.scene.estimatedDurationSec)),
    },
    modelUsed: res.modelUsed,
    modelVersion: res.modelVersion,
  };
}

export async function analyzeLocalScript(params: {
  scenes: ScriptScene[];
  genre: string;
  language: string;
  modelId?: string;
}): Promise<{ analysis: string; modelUsed: string; modelVersion: string }> {
  const fullText = params.scenes.map((s) => `[${s.index}. ${s.title}]\n${s.narration}`).join('\n\n');
  const res = await callLocalLlmText({
    jsonMode: false,
    modelId: params.modelId,
    systemInstruction: 'Ти редактор YouTube-сценаріїв. Дай структурований чесний розбір.',
    prompt: `Проаналізуй сценарій (${params.genre}, ${params.language}): гачок, темп, емоційну динаміку та чіткість для озвучення.\n\n${fullText}`,
  });
  return { analysis: res.text, modelUsed: res.modelUsed, modelVersion: res.modelVersion };
}

export async function generateLocalMetadata(params: {
  script: ScriptArtifactPayload;
  language: string;
  modelId?: string;
}): Promise<{
  variants: MetadataVariant[];
  tags: string[];
  hashtags: string[];
  keywords: string[];
  category: string;
  modelUsed: string;
  modelVersion: string;
}> {
  const summary = params.script.scenes.map((s) => `${s.title}: ${s.narration.slice(0, 120)}`).join('\n');
  const res = await callLocalLlmText({
    jsonMode: true,
    modelId: params.modelId,
    systemInstruction:
      'Return valid JSON: {"variants": [{"label": string, "title": string, "description": string}], "tags": string[], "hashtags": string[], "keywords": string[], "category": string}. Never promise views.',
    prompt: `Створи 3 варіанти метаданих YouTube мовою "${params.language}". Жанр: ${params.script.genre}. Ідея: ${params.script.idea}.\nСцени:\n${summary}`,
  });
  const parsed = parseJsonSafely<{
    variants: Array<{ label: string; title: string; description: string }>;
    tags: string[];
    hashtags: string[];
    keywords: string[];
    category: string;
  }>(res.text);
  return {
    variants: (parsed.variants || []).map((v, i) => ({
      id: `var_${i + 1}`,
      label: v.label || `Варіант ${i + 1}`,
      title: v.title,
      description: v.description,
    })),
    tags: parsed.tags || [],
    hashtags: parsed.hashtags || [],
    keywords: parsed.keywords || [],
    category: parsed.category || 'Entertainment',
    modelUsed: res.modelUsed,
    modelVersion: res.modelVersion,
  };
}

export async function generateLocalAnalyticsInsights(params: {
  channelStatsSummary: string;
  language: string;
  modelId?: string;
}): Promise<{ recommendations: string[]; modelUsed: string; modelVersion: string }> {
  const res = await callLocalLlmText({
    jsonMode: true,
    modelId: params.modelId,
    systemInstruction: 'Return valid JSON object: {"recommendations": string[]}.',
    prompt: `На основі реальної статистики каналу сформулюй 4 аналітичні припущення-рекомендації мовою "${params.language}":\n${params.channelStatsSummary}`,
  });
  const parsed = parseJsonSafely<{ recommendations: string[] }>(res.text);
  return {
    recommendations: parsed.recommendations || [],
    modelUsed: res.modelUsed,
    modelVersion: res.modelVersion,
  };
}

export interface VisualDirectorPromptItem {
  sceneIndex: number;
  directorPrompt: string;
  sceneGoal?: string;
  charactersNote: string;
  locationNote: string;
  timeAndLightingNote?: string;
  atmosphereNote: string;
  continuityNote?: string;
  referenceCharacterIds?: string[];
  referenceLocationId?: string;
  referenceImageFileId?: string;
  consistencySeed?: number;
}

export function buildDeterministicVisualDirectorPrompts(params: {
  script: ScriptArtifactPayload;
  styleBible: string;
  sharedContext?: SharedProjectContext;
}): { items: VisualDirectorPromptItem[]; summary: string; modelUsed: string; modelVersion: string } {
  const { script, styleBible, sharedContext } = params;
  const items: VisualDirectorPromptItem[] = script.scenes.map((scene) => {
    const composed = composeSceneContextNotes(scene, sharedContext);
    const effectiveStyle = styleBible?.trim() || sharedContext?.visualStyleBible.stylePrompt || '';
    const directorPrompt =
      effectiveStyle && !composed.directorPrompt.startsWith(effectiveStyle)
        ? `${effectiveStyle}. ${composed.directorPrompt}`
        : composed.directorPrompt;
    return {
      sceneIndex: scene.index,
      directorPrompt,
      sceneGoal: composed.sceneGoal,
      charactersNote: composed.charactersNote,
      locationNote: composed.locationNote,
      timeAndLightingNote: composed.timeAndLightingNote,
      atmosphereNote: composed.atmosphereNote,
      continuityNote: composed.continuityNote,
      referenceCharacterIds: composed.referenceCharacterIds,
      referenceLocationId: composed.referenceLocationId,
      referenceImageFileId: composed.referenceImageFileId,
      consistencySeed: composed.consistencySeed,
    };
  });

  const charCount = sharedContext?.characters.length || 0;
  const locCount = sharedContext?.locations.length || 0;
  return {
    items,
    summary: `Visual Director зі спільного контексту проєкту (${script.genre}, ${charCount} персонажів, ${locCount} локацій) сформував узгоджені промпти для ${items.length} сцен із фіксацією seed та Style Bible.`,
    modelUsed: 'Creator OS Deterministic Visual Director',
    modelVersion: '2.0-context-aware',
  };
}

export async function generateLocalVisualDirectorPrompts(params: {
  script: ScriptArtifactPayload;
  styleBible: string;
  sharedContext?: SharedProjectContext;
  modelId?: string;
}): Promise<{ items: VisualDirectorPromptItem[]; summary: string; modelUsed: string; modelVersion: string }> {
  const detBase = buildDeterministicVisualDirectorPrompts(params);
  const charText = (params.sharedContext?.characters || [])
    .map((c) => `${c.id} (${c.name}): ${c.visualDescription}; clothing: ${c.clothingAndFeatures}`)
    .join('\n');
  const locText = (params.sharedContext?.locations || [])
    .map((l) => `${l.id} (${l.name}): ${l.visualCharacteristics}; ${l.timeOfDay}, ${l.lightingAndWeather}`)
    .join('\n');
  const sceneList = params.script.scenes
    .map(
      (s) =>
        `#${s.index} "${s.title}": action="${s.whatHappens || s.title}", narration="${s.narration.slice(0, 150)}", visualCue="${s.visualPrompt}", audio="${s.audioCue}"`
    )
    .join('\n');

  const res = await callLocalLlmText({
    jsonMode: true,
    modelId: params.modelId,
    systemInstruction:
      'You are Visual Director Agent. Read the shared project characters, locations, lighting, and scenes. Return valid JSON: {"summary": string, "items": [{"sceneIndex": number, "directorPrompt": string, "charactersNote": string, "locationNote": string, "timeAndLightingNote": string, "atmosphereNote": string, "continuityNote": string}]}. Keep character appearance/clothing and location details strictly consistent across scenes. Never output generic unrelated backgrounds.',
    prompt: `Style Bible: ${params.styleBible}
Genre: ${params.script.genre}
Characters:\n${charText || 'From concept'}
Locations:\n${locText || 'From scenes'}
Scenes:\n${sceneList}`,
  });

  const parsed = parseJsonSafely<{
    summary: string;
    items: VisualDirectorPromptItem[];
  }>(res.text);

  const mergedItems = detBase.items.map((baseItem) => {
    const aiItem = (parsed.items || []).find((i) => i.sceneIndex === baseItem.sceneIndex);
    if (!aiItem) return baseItem;
    return {
      ...baseItem,
      directorPrompt: aiItem.directorPrompt || baseItem.directorPrompt,
      charactersNote: aiItem.charactersNote || baseItem.charactersNote,
      locationNote: aiItem.locationNote || baseItem.locationNote,
      timeAndLightingNote: aiItem.timeAndLightingNote || baseItem.timeAndLightingNote,
      atmosphereNote: aiItem.atmosphereNote || baseItem.atmosphereNote,
      continuityNote: aiItem.continuityNote || baseItem.continuityNote,
    };
  });

  return {
    summary: parsed.summary || detBase.summary,
    items: mergedItems,
    modelUsed: res.modelUsed,
    modelVersion: res.modelVersion,
  };
}

export function buildDeterministicEditPlan(params: {
  script?: ScriptArtifactPayload;
  clips: TimelineClip[];
  subtitlesEnabled: boolean;
  genre?: string;
  sharedContext?: SharedProjectContext;
}): ProducerEditPlan {
  const visualClips = params.clips
    .filter((c) => c.track === 'video' || c.track === 'images')
    .sort((a, b) => a.startSec - b.startSec);

  const motions = ['zoom_in', 'pan_right', 'zoom_out', 'pan_left'] as const;
  const scenes = visualClips.map((vc, idx) => {
    const scIndex = vc.sceneIndex ?? idx + 1;
    const scriptScene = params.script?.scenes.find((s) => s.index === scIndex);
    const contextUnit = params.sharedContext?.scenes.find((s) => s.sceneIndex === scIndex);
    const motionTreatment = vc.motionTreatment || motions[idx % motions.length];
    const transition = vc.transition || (idx === 0 ? 'fade' : 'crossfade');
    const continuitySummary = contextUnit
      ? `${contextUnit.whoAppears.map((c) => c.name).join(', ') || 'Кадр'} · ${contextUnit.whereItHappens?.name || scriptScene?.title || vc.label} · ${contextUnit.continuityToNext}`
      : undefined;
    return {
      sceneIndex: scIndex,
      title: scriptScene?.title || vc.label,
      startSec: vc.startSec,
      durationSec: vc.durationSec,
      visualLabel: vc.label,
      transition,
      motionTreatment,
      animationNote:
        vc.track === 'video'
          ? `Оригінальний рух відеокліпу${continuitySummary ? ` (${continuitySummary})` : ''}`
          : `Кінематографічний рух камери (${motionTreatment})${continuitySummary ? ` · ${continuitySummary}` : ''}`,
      narrationSyncNote: scriptScene
        ? `Синхронізовано з голосом сцени #${scriptScene.index} (${vc.durationSec.toFixed(1)} с)`
        : `Доріжка тривалістю ${vc.durationSec.toFixed(1)} с`,
      musicAmbienceCue: scriptScene?.audioCue || 'Стримана атмосферна підкладка нижче голосу (-12 dB)',
      sfxCue: idx === 0 ? 'М’який вступний акцент' : 'Акуратний перехідний акцент на стику сцен',
      pacingNote: idx === 0 ? 'Гачок і занурення' : idx === visualClips.length - 1 ? 'Завершальний акцент' : 'Плавний розвиток ритму',
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    reasoningModelUsed: 'Creator OS Rule-Based Timeline Director',
    reasoningModelVersion: '2.0-context-aware',
    overallPacing: `Ритм адаптовано під жанр «${params.genre || params.script?.genre || 'Документальний'}» (${scenes.length} сцен)`,
    storyMood: params.sharedContext?.story.atmosphere || params.script?.narrativeStyle || 'Збалансована оповідь із чіткою дикцією',
    audioMixStrategy: 'Пріоритет розбірливості голосу (100%), музика/атмосфера 25–35%, м’які Fade In/Out',
    subtitlesSynced: params.subtitlesEnabled,
    scenes,
  };
}

export async function generateLocalProducerEditPlan(params: {
  script?: ScriptArtifactPayload;
  clips: TimelineClip[];
  subtitlesEnabled: boolean;
  genre?: string;
  sharedContext?: SharedProjectContext;
  modelId?: string;
}): Promise<ProducerEditPlan> {
  const basePlan = buildDeterministicEditPlan(params);
  const sceneSummary = basePlan.scenes
    .map((s) => `Scene ${s.sceneIndex} (${s.durationSec}s): ${s.title} — ${s.animationNote}`)
    .join('\n');

  const res = await callLocalLlmText({
    jsonMode: true,
    modelId: params.modelId,
    systemInstruction:
      'You are AI Producer Reasoning & EditPlanProvider. Return JSON: {"overallPacing": string, "storyMood": string, "audioMixStrategy": string, "scenes": [{"sceneIndex": number, "transition": "fade"|"crossfade"|"none", "motionTreatment": "zoom_in"|"zoom_out"|"pan_left"|"pan_right"|"static", "animationNote": string, "musicAmbienceCue": string, "sfxCue": string, "pacingNote": string}]}.',
    prompt: `Сформуй продуманий Edit Plan для відео. Жанр: ${params.genre || params.script?.genre || 'Story'}.
Атмосфера: ${params.sharedContext?.story.atmosphere || ''}.
Субтитри: ${params.subtitlesEnabled ? 'увімкнено' : 'вимкнено'}.
Сцени:\n${sceneSummary}`,
  });

  const parsed = parseJsonSafely<{
    overallPacing?: string;
    storyMood?: string;
    audioMixStrategy?: string;
    scenes?: Array<Partial<ProducerEditPlan['scenes'][number]>>;
  }>(res.text);

  const mergedScenes = basePlan.scenes.map((baseScene) => {
    const aiScene = parsed.scenes?.find((s) => s.sceneIndex === baseScene.sceneIndex);
    if (!aiScene) return baseScene;
    return {
      ...baseScene,
      transition: aiScene.transition || baseScene.transition,
      motionTreatment: aiScene.motionTreatment || baseScene.motionTreatment,
      animationNote: aiScene.animationNote || baseScene.animationNote,
      musicAmbienceCue: aiScene.musicAmbienceCue || baseScene.musicAmbienceCue,
      sfxCue: aiScene.sfxCue || baseScene.sfxCue,
      pacingNote: aiScene.pacingNote || baseScene.pacingNote,
    };
  });

  return {
    ...basePlan,
    reasoningModelUsed: res.modelUsed,
    reasoningModelVersion: res.modelVersion,
    overallPacing: parsed.overallPacing || basePlan.overallPacing,
    storyMood: parsed.storyMood || basePlan.storyMood,
    audioMixStrategy: parsed.audioMixStrategy || basePlan.audioMixStrategy,
    scenes: mergedScenes,
  };
}

export async function synthesizeLocalEndpointTts(params: {
  text: string;
  voiceName: string;
  speed: number;
  backend: 'piper_http' | 'kokoro_http' | 'qwen3_tts_http';
  baseUrl: string;
}): Promise<{ buffer: Buffer; mimeType: string; providerLabel: string; modelVersion: string }> {
  const base = cleanBaseUrl(params.baseUrl);
  if (!base) {
    throw new Error(`URL для локального TTS (${params.backend}) не вказано.`);
  }

  if (params.backend === 'kokoro_http') {
    const res = await fetchWithTimeout(
      `${base}/v1/audio/speech`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'kokoro',
          input: params.text,
          voice: params.voiceName || 'af_heart',
          speed: params.speed || 1.0,
          response_format: 'wav',
        }),
      },
      45000
    );
    if (!res.ok) throw new Error(`Kokoro TTS HTTP ${res.status}`);
    const contentType = res.headers.get('content-type') || 'audio/wav';
    const arr = await res.arrayBuffer();
    if (arr.byteLength === 0) throw new Error('Kokoro повернув порожній аудіофайл.');
    return {
      buffer: Buffer.from(arr),
      mimeType: contentType.split(';')[0].trim() || 'audio/wav',
      providerLabel: 'Kokoro-82M (Local HTTP)',
      modelVersion: 'kokoro-82m-local',
    };
  }

  if (params.backend === 'qwen3_tts_http') {
    const res = await fetchWithTimeout(
      `${base}/v1/audio/speech`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen3-tts',
          input: params.text,
          voice: params.voiceName || 'default',
          speed: params.speed || 1.0,
          response_format: 'wav',
        }),
      },
      60000
    );
    if (!res.ok) throw new Error(`Qwen3-TTS HTTP ${res.status}`);
    const contentType = res.headers.get('content-type') || 'audio/wav';
    const arr = await res.arrayBuffer();
    if (arr.byteLength === 0) throw new Error('Qwen3-TTS повернув порожній аудіофайл.');
    return {
      buffer: Buffer.from(arr),
      mimeType: contentType.split(';')[0].trim() || 'audio/wav',
      providerLabel: 'Qwen3-TTS (Local HTTP)',
      modelVersion: 'qwen3-tts-local',
    };
  }

  // Piper HTTP server (rhasspy/piper http_server expects POST / with { text, voice } or ?text=...)
  const res = await fetchWithTimeout(
    `${base}/`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: params.text,
        voice: params.voiceName,
        length_scale: params.speed ? Number((1 / params.speed).toFixed(2)) : 1.0,
      }),
    },
    45000
  );
  if (!res.ok) throw new Error(`Piper TTS HTTP ${res.status}`);
  const contentType = res.headers.get('content-type') || 'audio/wav';
  const arr = await res.arrayBuffer();
  if (arr.byteLength === 0) throw new Error('Piper повернув порожній WAV-файл.');
  return {
    buffer: Buffer.from(arr),
    mimeType: contentType.split(';')[0].trim() || 'audio/wav',
    providerLabel: `Piper TTS (${params.voiceName || 'local'})`,
    modelVersion: params.voiceName || 'piper-local',
  };
}

export async function generateLocalEndpointImage(params: {
  prompt: string;
  styleBible: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  backend: 'comfyui' | 'automatic1111' | 'diffusers_http';
  baseUrl: string;
  seed?: number;
  referenceImageBase64?: string;
}): Promise<{ buffer: Buffer; mimeType: string; modelUsed: string; modelVersion: string; seedUsed: number }> {
  const base = cleanBaseUrl(params.baseUrl);
  if (!base) throw new Error(`URL для локальної генерації зображень (${params.backend}) не вказано.`);

  const [width, height] =
    params.aspectRatio === '9:16' ? [768, 1344] : params.aspectRatio === '1:1' ? [1024, 1024] : [1280, 720];
  const fullPrompt = `${params.styleBible ? `${params.styleBible}. ` : ''}${params.prompt}`;
  const seedUsed = typeof params.seed === 'number' && params.seed > 0 ? Math.floor(params.seed) : Math.floor(Math.random() * 1_000_000_000);

  if (params.backend === 'automatic1111') {
    const endpoint = params.referenceImageBase64 ? `${base}/sdapi/v1/img2img` : `${base}/sdapi/v1/txt2img`;
    const bodyPayload: Record<string, unknown> = {
      prompt: fullPrompt,
      negative_prompt: 'watermark, text overlay, blurry, inconsistent anatomy, random unrelated background',
      seed: seedUsed,
      width,
      height,
      steps: 20,
    };
    if (params.referenceImageBase64) {
      bodyPayload.init_images = [`data:image/png;base64,${params.referenceImageBase64}`];
      bodyPayload.denoising_strength = 0.62;
    }
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      },
      90000
    );
    if (!res.ok) throw new Error(`Automatic1111 HTTP ${res.status}`);
    const data = await readUpstreamJsonSafely<{ images?: string[] }>(res, 'Automatic1111');
    const b64 = data.images?.[0];
    if (!b64) throw new Error('Automatic1111 не повернув зображення.');
    const buf = Buffer.from(b64, 'base64');
    const verifiedMime = validateImagePayloadBuffer(buf, 'image/png', 'Automatic1111');
    return {
      buffer: buf,
      mimeType: verifiedMime,
      modelUsed: params.referenceImageBase64 ? 'SDXL / Automatic1111 img2img (Local)' : 'SDXL / Automatic1111 (Local)',
      modelVersion: 'a1111-local',
      seedUsed,
    };
  }

  if (params.backend === 'diffusers_http') {
    const res = await fetchWithTimeout(
      `${base}/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: fullPrompt,
          width,
          height,
          seed: seedUsed,
          referenceImageBase64: params.referenceImageBase64,
        }),
      },
      90000
    );
    if (!res.ok) throw new Error(`Diffusers HTTP ${res.status}`);
    const ct = res.headers.get('content-type') || '';
    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);
    const verifiedMime = validateImagePayloadBuffer(buf, ct, 'Diffusers HTTP');
    return {
      buffer: buf,
      mimeType: verifiedMime,
      modelUsed: 'Hugging Face Diffusers (Local HTTP)',
      modelVersion: 'diffusers-local',
      seedUsed,
    };
  }

  // ComfyUI simple API workflow (requires ComfyUI running locally)
  const workflow = {
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed: seedUsed,
        steps: 4,
        cfg: 1.0,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'flux1-schnell-fp8.safetensors' } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: fullPrompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, watermark, text', clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'CreatorOS', images: ['8', 0] } },
  };

  const queueRes = await fetchWithTimeout(
    `${base}/prompt`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow }),
    },
    10000
  );
  if (!queueRes.ok) throw new Error(`ComfyUI HTTP ${queueRes.status}`);
  const queueJson = await readUpstreamJsonSafely<{ prompt_id?: string }>(queueRes, 'ComfyUI');
  if (!queueJson.prompt_id) throw new Error('ComfyUI не повернув prompt_id.');

  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const histRes = await fetchWithTimeout(`${base}/history/${queueJson.prompt_id}`, {}, 4000);
    if (!histRes.ok) continue;
    const hist = await readUpstreamJsonSafely<Record<string, any>>(histRes, 'ComfyUI History');
    const entry = hist[queueJson.prompt_id];
    const imgInfo = entry?.outputs?.['9']?.images?.[0];
    if (imgInfo?.filename) {
      const viewRes = await fetchWithTimeout(
        `${base}/view?filename=${encodeURIComponent(imgInfo.filename)}&subfolder=${encodeURIComponent(imgInfo.subfolder || '')}&type=${encodeURIComponent(imgInfo.type || 'output')}`,
        {},
        10000
      );
      if (viewRes.ok) {
        const ct = viewRes.headers.get('content-type') || '';
        const arr = await viewRes.arrayBuffer();
        const buf = Buffer.from(arr);
        const verifiedMime = validateImagePayloadBuffer(buf, ct, 'ComfyUI');
        return {
          buffer: buf,
          mimeType: verifiedMime,
          modelUsed: 'ComfyUI FLUX.1-schnell (Local)',
          modelVersion: 'flux1-schnell-comfyui',
          seedUsed,
        };
      }
    }
  }
  throw new Error('Таймаут очікування генерації у ComfyUI.');
}

export async function transcribeWithLocalWhisper(params: {
  buffer: Buffer;
  filename: string;
  language: string;
  backend: 'faster_whisper_http' | 'whisper_cpp_http';
  baseUrl: string;
}): Promise<{ text: string; modelUsed: string; modelVersion: string }> {
  const base = cleanBaseUrl(params.baseUrl);
  if (!base) throw new Error('URL локального Whisper STT сервера не вказано.');

  const form = new FormData();
  const uint8 = new Uint8Array(params.buffer);
  form.append('file', new Blob([uint8], { type: 'audio/wav' }), params.filename || 'audio.wav');
  form.append('language', params.language.toLowerCase().includes('укр') ? 'uk' : 'en');

  const endpoint =
    params.backend === 'whisper_cpp_http' ? `${base}/inference` : `${base}/v1/audio/transcriptions`;
  const res = await fetchWithTimeout(endpoint, { method: 'POST', body: form }, 60000);
  if (!res.ok) throw new Error(`Локальний Whisper STT HTTP ${res.status}`);
  const data = await readUpstreamJsonSafely<{ text?: string }>(res, 'Local Whisper STT');
  if (!data.text) throw new Error('Локальний Whisper повернув порожній текст.');
  return {
    text: data.text.trim(),
    modelUsed: params.backend === 'whisper_cpp_http' ? 'whisper.cpp (Local HTTP)' : 'Faster-Whisper (Local HTTP)',
    modelVersion: params.backend,
  };
}
