import { GoogleGenAI, Type } from '@google/genai';
import {
  MetadataVariant,
  ProducerEditPlan,
  ScriptArtifactPayload,
  ScriptScene,
  SharedProjectContext,
  StoryBibleMetadata,
  TimelineClip,
} from '../../src/shared/contracts';
import { loadDb } from '../core/storage';
import { redactSecrets } from '../core/logger';
import { normalizeTtsAudioBuffer } from '../media/audioNormalizer';
import {
  buildDeterministicEditPlan,
  VisualDirectorPromptItem,
} from './localEndpointAdapter';
import { recordProviderTestOutcome, runWithProviderQuotaRetry } from './providerQueue';

const GEMINI_PROVIDER_ID = 'google_gemini_optional';

let sharedAi: GoogleGenAI | null = null;
let sharedAiKey: string | null = null;
let sharedTtsAi: GoogleGenAI | null = null;
let sharedTtsAiKey: string | null = null;

function normalizeGeminiModelId(requested: string | undefined, defaultModel: string): string {
  const cleaned = String(requested || defaultModel).trim().replace(/^models\//i, '');
  if (!cleaned) return defaultModel;
  if (/^(gemini-1\.5|gemini-2\.0|gemini-pro)/i.test(cleaned)) {
    throw new Error(`Заборонена застаріла модель "${cleaned}". Використовуйте актуальні моделі лінійки Zero-Cost.`);
  }
  return cleaned;
}

export function parseGeminiJsonSafely<T>(rawText: string, label = 'Gemini JSON'): T {
  const raw = String(rawText || '').trim();
  if (!raw) {
    throw new Error(`${label}: AI-провайдер повернув порожню відповідь.`);
  }
  if (/^<!doctype\s+html/i.test(raw) || /^<html[\s>]/i.test(raw)) {
    const snippet = redactSecrets(raw.replace(/\s+/g, ' ').slice(0, 140));
    throw new Error(`${label}: UNEXPECTED_CONTENT_TYPE — отримано HTML-відповідь замість JSON: ${snippet}`);
  }
  const unfenced = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    return JSON.parse(unfenced) as T;
  } catch {
    const objStart = unfenced.indexOf('{');
    const objEnd = unfenced.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        return JSON.parse(unfenced.slice(objStart, objEnd + 1)) as T;
      } catch {
        // try array below
      }
    }
    const arrStart = unfenced.indexOf('[');
    const arrEnd = unfenced.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      try {
        return JSON.parse(unfenced.slice(arrStart, arrEnd + 1)) as T;
      } catch {
        // fall through
      }
    }
    throw new Error(`${label}: AI повернув некоректний JSON-формат. Спробуйте повторити генерацію.`);
  }
}

function assertHostedFreeTierAllowed() {
  const db = loadDb();
  if (!db.settings.routing.allowHostedFreeTier) {
    throw new Error(
      'Опційний хмарний Hosted Free Tier (Gemini) зараз вимкнено в налаштуваннях. Увімкніть його в розділі AI Providers або підключіть локальний сервер (Ollama / Piper / ComfyUI).'
    );
  }
}

function buildSilentPcmWavBuffer(durationSec = 0.4, sampleRate = 16000): Buffer {
  const numSamples = Math.max(1600, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

export async function testGeminiHostedFreeConnection(targetModelId?: string): Promise<{
  ok: boolean;
  configured: boolean;
  reachable: boolean;
  authenticated: boolean;
  modelAvailable: boolean;
  quotaStatus: 'ok' | 'limited' | 'cooldown' | 'exhausted' | 'unknown';
  message: string;
  modelId: string;
}> {
  const normalizedTarget =
    targetModelId === 'gemini-3.8-flash-lite-tts' || targetModelId === 'google_gemini_optional:tts'
      ? 'gemini-3.8-flash-lite-tts'
      : targetModelId === 'gemini-3.5-transcribe' || targetModelId === 'google_gemini_optional:stt'
        ? 'gemini-3.5-transcribe'
        : 'gemini-4-hydrogen';

  const modelId = normalizedTarget;
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const db = loadDb();
  if (!apiKey) {
    const msg = 'GEMINI_API_KEY не налаштовано на сервері.';
    recordProviderTestOutcome({ providerId: GEMINI_PROVIDER_ID, modelId, ok: false, error: msg });
    return {
      ok: false,
      configured: false,
      reachable: false,
      authenticated: false,
      modelAvailable: false,
      quotaStatus: 'unknown',
      message: msg,
      modelId,
    };
  }
  if (!db.settings.routing.allowHostedFreeTier) {
    const msg = 'Hosted Free Tier вимкнено (Strict Local Only). Увімкніть перемикач, щоб тестувати хмарний запит.';
    return {
      ok: false,
      configured: true,
      reachable: false,
      authenticated: false,
      modelAvailable: false,
      quotaStatus: 'unknown',
      message: msg,
      modelId,
    };
  }
  try {
    if (modelId === 'gemini-3.8-flash-lite-tts') {
      const ttsOut = await synthesizeGeminiSpeech({
        text: 'Тест.',
        voiceName: 'Charon',
        style: 'calm neutral test',
        speed: 1.0,
        modelId,
      });
      const normalized = await normalizeTtsAudioBuffer({
        buffer: ttsOut.buffer,
        mimeType: ttsOut.mimeType,
        sourceLabel: `Gemini TTS (${modelId})`,
      });
      recordProviderTestOutcome({ providerId: GEMINI_PROVIDER_ID, modelId, ok: true, httpStatus: 200 });
      return {
        ok: true,
        configured: true,
        reachable: true,
        authenticated: true,
        modelAvailable: true,
        quotaStatus: 'ok',
        message: `Live-тест TTS (${modelId}) успішний: MIME=${ttsOut.mimeType}, нормалізовано WAV ${normalized.wavBuffer.length} байт (${normalized.probe.durationSec.toFixed(2)}с, ${normalized.headerInfo.sampleRate}Hz ${normalized.headerInfo.channels}ch).`,
        modelId,
      };
    }

    if (modelId === 'gemini-3.5-transcribe') {
      const ai = getAiClient();
      const wavBuf = buildSilentPcmWavBuffer(0.4, 16000);
      await runWithProviderQuotaRetry({
        providerId: GEMINI_PROVIDER_ID,
        modelId,
        maxRetries: 0,
        fn: () =>
          ai.models.generateContent({
            model: modelId,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/wav',
                    data: wavBuf.toString('base64'),
                  },
                },
                {
                  text: 'Transcribe speech in uk or return EMPTY if silent.',
                },
              ],
            },
          }),
      });
      recordProviderTestOutcome({ providerId: GEMINI_PROVIDER_ID, modelId, ok: true, httpStatus: 200 });
      return {
        ok: true,
        configured: true,
        reachable: true,
        authenticated: true,
        modelAvailable: true,
        quotaStatus: 'ok',
        message: `Live-тест STT (${modelId}) успішний: endpoint та модель відповіли HTTP 200.`,
        modelId,
      };
    }

    const ai = getAiClient();
    const { value: res } = await runWithProviderQuotaRetry({
      providerId: GEMINI_PROVIDER_ID,
      modelId,
      maxRetries: 0,
      fn: () =>
        ai.models.generateContent({
          model: modelId,
          contents: 'Reply with a single word: OK',
        }),
    });
    const text = (res.text || '').trim();
    recordProviderTestOutcome({ providerId: GEMINI_PROVIDER_ID, modelId, ok: true, httpStatus: 200 });
    return {
      ok: true,
      configured: true,
      reachable: true,
      authenticated: true,
      modelAvailable: true,
      quotaStatus: 'ok',
      message: `Live-тест LLM (${modelId}) успішний (відповідь: "${text.slice(0, 32) || 'OK'}"). Інші моделі (TTS/STT) потребують окремих тестів.`,
      modelId,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Помилка перевірки Gemini';
    const is429 = msg.includes('429') || msg.toLowerCase().includes('cooldown') || msg.toLowerCase().includes('resource_exhausted');
    const isAuth = msg.includes('401') || msg.includes('403') || msg.toLowerCase().includes('api key');
    const isMissingModel = msg.includes('404') || msg.toLowerCase().includes('not found');
    recordProviderTestOutcome({
      providerId: GEMINI_PROVIDER_ID,
      modelId,
      ok: false,
      error: msg,
      httpStatus: is429 ? 429 : isAuth ? 401 : isMissingModel ? 404 : 500,
    });
    return {
      ok: false,
      configured: true,
      reachable: is429,
      authenticated: !isAuth,
      modelAvailable: false,
      quotaStatus: is429 ? 'cooldown' : 'unknown',
      message: msg,
      modelId,
    };
  }
}

function getAiClient(): GoogleGenAI {
  assertHostedFreeTierAllowed();
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY не налаштовано у серверному середовищі.');
  }
  if (!sharedAi || sharedAiKey !== apiKey) {
    sharedAi = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    sharedAiKey = apiKey;
  }
  return sharedAi;
}

function getTtsAiClient(): GoogleGenAI {
  assertHostedFreeTierAllowed();
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY не налаштовано у серверному середовищі.');
  }
  if (!sharedTtsAi || sharedTtsAiKey !== apiKey) {
    sharedTtsAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    sharedTtsAiKey = apiKey;
  }
  return sharedTtsAi;
}

const GENRE_STYLE_DIRECTIVES: Record<string, string> = {
  Містика:
    'Атмосферна, повільна, тривожна оповідь із акцентом на деталях середовища, сенсорних відчуттях (туман, скрип дерева, далекий шепіт), загадкових паузах і наростанні напруги.',
  Жахи:
    'Гострий саспенс, психологічна напруга, різкі контрасти тиші й раптових подій, короткі тривожні речення в кульмінації.',
  Детектив:
    'Аналітична структура: загадка -> факти та докази -> суперечві версії -> логічна розв’язка. Чіткий хронологічний ритм.',
  'Документальні відео':
    'Фактологічна точність, авторитетний документальний тон, хронологічні дати, архівний контекст без вигаданих тверджень.',
  'Освітній контент':
    'Структурована педагогічна подача: гачок питання -> просте пояснення -> аналогія -> практичний висновок.',
  'Науково-популярні матеріали':
    'Інтелектуальний, захопливий науковий сторітелінг із коректною термінологією, поясненням механізмів явищ та масштабними прикладами.',
  Історії:
    'Класична драматургічна арка: експозиція героя, конфлікт, розвиток, кульмінація та емоційний катарсис.',
  'Розважальний контент':
    'Високий темп, жива розмовна лексика, часті зміни фокусу та інтерактивні звернення до глядача.',
  Огляди:
    'Практична об’єктивна структура: перше враження -> ключові характеристики -> плюси та мінуси -> вердикт.',
};

export async function generateStructuredStory(params: {
  idea: string;
  genre: string;
  audience: string;
  language: string;
  narrativeStyle: string;
  targetDurationMin: number;
  modelId?: string;
}): Promise<ScriptArtifactPayload> {
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-4-hydrogen');
  const targetMinutes = Math.max(1, Math.min(30, Math.round(Number(params.targetDurationMin) || 3)));
  const genreDirective =
    GENRE_STYLE_DIRECTIVES[params.genre] ??
    `Адаптуй структуру, лексику, темп та подачу строго під жанр "${params.genre}".`;
  const targetScenesCount = Math.max(3, Math.min(10, Math.round(targetMinutes * 1.5)));

  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: `Створи повноцінну концепцію та структурований сценарій YouTube-відео.
Ідея: ${params.idea}
Жанр: ${params.genre}
Директива жанру: ${genreDirective}
Цільова аудиторія: ${params.audience}
Мова сценарію: ${params.language}
Стиль оповіді: ${params.narrativeStyle}
Орієнтовна тривалість: ${targetMinutes} хв (створи ${targetScenesCount} послідовних сцен, сумарна тривалість приблизно ${targetMinutes * 60} сек; ~130–145 слів дикторського тексту на хвилину).
Обов’язково визнач storyBible (персонажі з їхнім виглядом та одягом, локації з часом доби/освітленням, глобальний візуальний стиль) і для кожної сцени вкажи whatHappens, characterIds, locationId, timeAndLighting, continuityFromPrev, continuityToNext.
Побудуй драматургію як: Гачок (0–15 с) -> Розвиток та ескалація -> Кульмінація -> Розв’язка.`,
        config: {
          systemInstruction:
            'Ти професійний шоураннер і сценарист YouTube. Пиши виразно, без кліше, суворо дотримуючись обраного жанру, мови та формату JSON. Кожна сцена повинна мати непорожній narration, деталізований visualPrompt із посиланням на персонажів та локацію, audioCue та зв’язок із сусідніми сценами.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              concept: { type: Type.STRING },
              structureNotes: { type: Type.STRING },
              analysisSummary: { type: Type.STRING },
              storyBible: {
                type: Type.OBJECT,
                properties: {
                  atmosphere: { type: Type.STRING },
                  visualStyle: { type: Type.STRING },
                  lightingRules: { type: Type.STRING },
                  cameraRules: { type: Type.STRING },
                  characters: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.STRING },
                        name: { type: Type.STRING },
                        role: { type: Type.STRING },
                        visualDescription: { type: Type.STRING },
                        clothingAndFeatures: { type: Type.STRING },
                      },
                      required: ['id', 'name', 'role', 'visualDescription', 'clothingAndFeatures'],
                    },
                  },
                  locations: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.STRING },
                        name: { type: Type.STRING },
                        visualCharacteristics: { type: Type.STRING },
                        timeOfDay: { type: Type.STRING },
                        lightingAndWeather: { type: Type.STRING },
                      },
                      required: ['id', 'name', 'visualCharacteristics', 'timeOfDay', 'lightingAndWeather'],
                    },
                  },
                },
              },
              scenes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    whatHappens: { type: Type.STRING },
                    characterIds: { type: Type.ARRAY, items: { type: Type.STRING } },
                    locationId: { type: Type.STRING },
                    timeAndLighting: { type: Type.STRING },
                    continuityFromPrev: { type: Type.STRING },
                    continuityToNext: { type: Type.STRING },
                    narration: { type: Type.STRING },
                    visualPrompt: { type: Type.STRING },
                    audioCue: { type: Type.STRING },
                    estimatedDurationSec: { type: Type.NUMBER },
                  },
                  required: ['title', 'narration', 'visualPrompt', 'audioCue', 'estimatedDurationSec'],
                },
              },
            },
            required: ['concept', 'structureNotes', 'analysisSummary', 'scenes'],
          },
        },
      }),
  });

  const parsed = parseGeminiJsonSafely<{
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
  }>(response.text ?? '', 'Story Lab (Gemini)');

  const rawScenes = Array.isArray(parsed.scenes) ? parsed.scenes.filter((s) => s && String(s.narration || '').trim()) : [];
  if (rawScenes.length === 0) {
    throw new Error('Gemini повернув сценарій без сцен або з порожнім текстом оповіді.');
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
    modelUsed: 'Gemini 4 Hydrogen (Optional Hosted Free Tier)',
    modelVersion: model,
  };
}

export async function rewriteScriptScene(params: {
  scene: ScriptScene;
  genre: string;
  language: string;
  instruction: string;
  modelId?: string;
}): Promise<ScriptScene> {
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-4-hydrogen');
  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: `Перепиши одну сцену сценарію (${params.genre}, мова: ${params.language}).
Інструкція користувача: ${params.instruction}
Поточна сцена:
Назва: ${params.scene.title}
Текст: ${params.scene.narration}
Візуальний опис: ${params.scene.visualPrompt}
Звуковий опис: ${params.scene.audioCue}`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              narration: { type: Type.STRING },
              visualPrompt: { type: Type.STRING },
              audioCue: { type: Type.STRING },
              estimatedDurationSec: { type: Type.NUMBER },
            },
            required: ['title', 'narration', 'visualPrompt', 'audioCue', 'estimatedDurationSec'],
          },
        },
      }),
  });

  const parsed = parseGeminiJsonSafely<Partial<Omit<ScriptScene, 'id' | 'index'>>>(
    response.text ?? '',
    'Story Lab Rewrite (Gemini)'
  );
  return {
    ...params.scene,
    title: String(parsed.title || params.scene.title).trim(),
    narration: String(parsed.narration || params.scene.narration).trim(),
    visualPrompt: String(parsed.visualPrompt || params.scene.visualPrompt).trim(),
    audioCue: String(parsed.audioCue || params.scene.audioCue).trim(),
    estimatedDurationSec: Math.max(4, Math.min(180, Math.round(Number(parsed.estimatedDurationSec) || params.scene.estimatedDurationSec))),
  };
}

export async function analyzeScriptText(params: {
  scenes: ScriptScene[];
  genre: string;
  language: string;
  modelId?: string;
}): Promise<string> {
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-4-hydrogen');
  const fullText = params.scenes.map((s) => `[${s.index}. ${s.title}]\n${s.narration}`).join('\n\n');
  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: `Проаналізуй цей сценарій (${params.genre}, ${params.language}) за критеріями: гачок на перших 15 секундах, темп оповіді, емоційна динаміка, чіткість для озвучення та конкретні поради для покращення:\n\n${fullText}`,
      }),
  });
  return response.text?.trim() || 'Аналіз не повернув результату.';
}

export async function synthesizeGeminiSpeech(params: {
  text: string;
  voiceName: string;
  style: string;
  speed: number;
  modelId?: string;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const ttsAi = getTtsAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-3.8-flash-lite-tts');
  const allowedVoices = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'];
  const selectedVoice = allowedVoices.includes(params.voiceName) ? params.voiceName : 'Charon';

  const speedHint =
    params.speed < 0.92
      ? 'slow, measured pace'
      : params.speed > 1.08
        ? 'brisk, energetic pace'
        : 'natural steady pace';
  const styleInstruction = `${params.style || 'Atmospheric documentary narrator'}, ${speedHint}`;

  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ttsAi.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: params.text,
                speechMetadata: {
                  style: styleInstruction,
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: selectedVoice },
            },
          },
        },
      }),
  });

  const parts = response.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((p) => Boolean(p?.inlineData?.data));
  const base64Audio = audioPart?.inlineData?.data;
  const mimeType = audioPart?.inlineData?.mimeType || 'audio/L16;codec=pcm;rate=24000';
  if (!base64Audio) {
    throw new Error('Провайдер TTS не повернув аудіодані.');
  }
  return {
    buffer: Buffer.from(base64Audio, 'base64'),
    mimeType,
  };
}

export async function transcribeAudioBuffer(params: {
  buffer: Buffer;
  mimeType: string;
  language: string;
  modelId?: string;
}): Promise<string> {
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-3.5-transcribe');
  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: params.mimeType,
                data: params.buffer.toString('base64'),
              },
            },
            {
              text: `Transcribe this audio accurately in ${params.language}. Return plain text with punctuation.`,
            },
          ],
        },
      }),
  });
  return response.text?.trim() || '';
}

export async function generatePaidGeminiImage(): Promise<{ buffer: Buffer; mimeType: string }> {
  throw new Error(
    'Платний API генерації зображень (gemini-3.1-flash-lite-image) повністю виключено політикою CreatorOS Only Zero-Cost AI. Використовуйте локальний ComfyUI/Diffusers або локальний процедурний рендер.'
  );
}

export async function generateVisualDirectorPromptsWithGemini(params: {
  script: ScriptArtifactPayload;
  styleBible: string;
  sharedContext?: SharedProjectContext;
  modelId?: string;
}): Promise<{ items: VisualDirectorPromptItem[]; summary: string; modelUsed: string; modelVersion: string }> {
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-4-hydrogen');
  const detBase = (await import('./localEndpointAdapter')).buildDeterministicVisualDirectorPrompts(params);
  const charText = (params.sharedContext?.characters || [])
    .map((c) => `${c.id} (${c.name}): ${c.visualDescription}; clothing: ${c.clothingAndFeatures}`)
    .join('\n');
  const locText = (params.sharedContext?.locations || [])
    .map((l) => `${l.id} (${l.name}): ${l.visualCharacteristics}; ${l.timeOfDay}, ${l.lightingAndWeather}`)
    .join('\n');
  const sceneList = params.script.scenes
    .map((s) => `#${s.index} "${s.title}": action="${s.whatHappens || s.title}", narration="${s.narration.slice(0, 160)}", visualCue="${s.visualPrompt}", audio="${s.audioCue}"`)
    .join('\n');

  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: `Analyze the approved Story Lab script, shared characters, recurring locations, events, genre, and atmosphere.
Style Bible: ${params.styleBible}
Genre: ${params.script.genre}
Concept: ${params.script.concept}
Characters:\n${charText || 'From concept'}
Locations:\n${locText || 'From scenes'}
Scenes:\n${sceneList}

Create a rich, scene-specific prompt in English for local diffusion (FLUX.1-schnell / SDXL) preserving character appearance, clothing, location details, and lighting continuity across scenes. Generic unrelated backgrounds are forbidden.`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              items: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    sceneIndex: { type: Type.NUMBER },
                    directorPrompt: { type: Type.STRING },
                    charactersNote: { type: Type.STRING },
                    locationNote: { type: Type.STRING },
                    timeAndLightingNote: { type: Type.STRING },
                    atmosphereNote: { type: Type.STRING },
                    continuityNote: { type: Type.STRING },
                  },
                  required: ['sceneIndex', 'directorPrompt', 'charactersNote', 'locationNote', 'atmosphereNote'],
                },
              },
            },
            required: ['summary', 'items'],
          },
        },
      }),
  });

  const parsed = parseGeminiJsonSafely<{
    summary?: string;
    items?: VisualDirectorPromptItem[];
  }>(response.text ?? '', 'Visual Director (Gemini)');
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
    modelUsed: 'Gemini 4 Hydrogen (Optional Hosted Free Tier)',
    modelVersion: model,
  };
}

export async function generateProducerEditPlanWithGemini(params: {
  script?: ScriptArtifactPayload;
  clips: TimelineClip[];
  subtitlesEnabled: boolean;
  genre?: string;
  sharedContext?: SharedProjectContext;
  modelId?: string;
}): Promise<ProducerEditPlan> {
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-4-hydrogen');
  const basePlan = buildDeterministicEditPlan(params);
  const sceneSummary = basePlan.scenes
    .map((s) => `Scene ${s.sceneIndex} (${s.durationSec}s): ${s.title}`)
    .join('\n');

  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: `Create a structured video Edit Plan for genre "${params.genre || params.script?.genre || 'Story'}". Subtitles enabled: ${params.subtitlesEnabled}.
Scenes:\n${sceneSummary}`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              overallPacing: { type: Type.STRING },
              storyMood: { type: Type.STRING },
              audioMixStrategy: { type: Type.STRING },
              scenes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    sceneIndex: { type: Type.NUMBER },
                    transition: { type: Type.STRING },
                    motionTreatment: { type: Type.STRING },
                    animationNote: { type: Type.STRING },
                    musicAmbienceCue: { type: Type.STRING },
                    sfxCue: { type: Type.STRING },
                    pacingNote: { type: Type.STRING },
                  },
                  required: ['sceneIndex', 'transition', 'motionTreatment', 'animationNote', 'musicAmbienceCue', 'sfxCue', 'pacingNote'],
                },
              },
            },
            required: ['overallPacing', 'storyMood', 'audioMixStrategy', 'scenes'],
          },
        },
      }),
  });

  const parsed = parseGeminiJsonSafely<{
    overallPacing?: string;
    storyMood?: string;
    audioMixStrategy?: string;
    scenes?: Array<Partial<ProducerEditPlan['scenes'][number]>>;
  }>(response.text ?? '', 'Producer Edit Plan (Gemini)');

  return {
    ...basePlan,
    reasoningModelUsed: 'Gemini 4 Hydrogen (Optional Hosted Free Tier)',
    reasoningModelVersion: model,
    overallPacing: parsed.overallPacing || basePlan.overallPacing,
    storyMood: parsed.storyMood || basePlan.storyMood,
    audioMixStrategy: parsed.audioMixStrategy || basePlan.audioMixStrategy,
    scenes: basePlan.scenes.map((baseScene) => {
      const aiScene = parsed.scenes?.find((s) => s.sceneIndex === baseScene.sceneIndex);
      if (!aiScene) return baseScene;
      const validMotion = ['static', 'zoom_in', 'zoom_out', 'pan_left', 'pan_right'].includes(
        String(aiScene.motionTreatment)
      )
        ? aiScene.motionTreatment
        : baseScene.motionTreatment;
      const validTrans = ['none', 'fade', 'crossfade'].includes(String(aiScene.transition))
        ? aiScene.transition
        : baseScene.transition;
      return {
        ...baseScene,
        transition: validTrans!,
        motionTreatment: validMotion!,
        animationNote: aiScene.animationNote || baseScene.animationNote,
        musicAmbienceCue: aiScene.musicAmbienceCue || baseScene.musicAmbienceCue,
        sfxCue: aiScene.sfxCue || baseScene.sfxCue,
        pacingNote: aiScene.pacingNote || baseScene.pacingNote,
      };
    }),
  };
}

export async function generateMetadataSuggestions(params: {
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
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-4-hydrogen');
  const summary = params.script.scenes.map((s) => `${s.title}: ${s.narration.slice(0, 120)}`).join('\n');

  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: `Згенеруй 3 реалістичні варіанти метаданих для YouTube-відео мовою "${params.language}".
Жанр: ${params.script.genre}
Ідея: ${params.script.idea}
Концепція: ${params.script.concept}
Сцени:\n${summary}

Важливо: не обіцяй гарантованих переглядів чи позицій у пошуку. Зроби назви в межах 45-68 символів, інформативні й точні.`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              variants: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    title: { type: Type.STRING },
                    description: { type: Type.STRING },
                  },
                  required: ['label', 'title', 'description'],
                },
              },
              tags: { type: Type.ARRAY, items: { type: Type.STRING } },
              hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
              keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
              category: { type: Type.STRING },
            },
            required: ['variants', 'tags', 'hashtags', 'keywords', 'category'],
          },
        },
      }),
  });

  const parsed = parseGeminiJsonSafely<{
    variants?: Array<{ label: string; title: string; description: string }>;
    tags?: string[];
    hashtags?: string[];
    keywords?: string[];
    category?: string;
  }>(response.text ?? '', 'Metadata Studio (Gemini)');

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
    modelUsed: 'Gemini 4 Hydrogen (Optional Hosted Free Tier)',
    modelVersion: model,
  };
}

export async function generateAnalyticsRecommendations(params: {
  channelStatsSummary: string;
  language: string;
  modelId?: string;
}): Promise<{ recommendations: string[]; modelUsed: string; modelVersion: string }> {
  const ai = getAiClient();
  const model = normalizeGeminiModelId(params.modelId, 'gemini-4-hydrogen');
  const { value: response } = await runWithProviderQuotaRetry({
    providerId: GEMINI_PROVIDER_ID,
    modelId: model,
    maxRetries: 1,
    fn: () =>
      ai.models.generateContent({
        model,
        contents: `На основі наведених реальних показників YouTube-каналу сформулюй 4 конкретні AI-рекомендації (чітко позначаючи, що це аналітичні припущення на базі статистики, а не гарантія) мовою "${params.language}":\n${params.channelStatsSummary}`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
      }),
  });
  return {
    recommendations: parseGeminiJsonSafely<string[]>(response.text ?? '[]', 'Channel Analytics (Gemini)'),
    modelUsed: 'Gemini 4 Hydrogen (Optional Hosted Free Tier)',
    modelVersion: model,
  };
}
