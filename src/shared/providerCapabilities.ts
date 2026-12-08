import {
  ConsistencySupportLevel,
  ProviderCapabilityProfile,
  ProviderModelInfo,
  TaskOperationType,
} from './contracts';
import { isModelLanguageCompatible, isPaidExcludedModel } from './costRouter';

const DEFAULT_CAPABILITY_PROFILES: Record<string, ProviderCapabilityProfile> = {
  'local-qwen-instruct': {
    supportsStructuredJson: true,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['application/json', 'text/plain'],
    knownLimitations: ['Якість JSON та української мови зростає від 7B Q4_K_M і вище.'],
  },
  'local-deepseek-distill': {
    supportsStructuredJson: true,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['application/json', 'text/plain'],
    knownLimitations: ['Моделі менше 8B слабкі в українській стилістиці; можливі reasoning-теги перед JSON.'],
  },
  'local-llama-open': {
    supportsStructuredJson: true,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['application/json', 'text/plain'],
    knownLimitations: ['3B підходить для базової структури, але 8B+ бажана для складних сценаріїв.'],
  },
  'gemini-4-hydrogen': {
    supportsStructuredJson: true,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['application/json', 'text/plain'],
    knownLimitations: ['Опційний хмарний free tier має ліміти RPM/RPD і залежить від перемикача Hosted Free Tier.'],
  },
  'local-piper-tts': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: true,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['audio/wav'],
    knownLimitations: ['Природна вимова українською (uk_UA), базова емоційна інтонація.'],
  },
  'local-kokoro-tts': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: true,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['audio/wav'],
    knownLimitations: ['Не підтримує українську мову; використовується для EN/ES/FR/JA/ZH тощо.'],
  },
  'local-qwen3-tts': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: true,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['audio/wav'],
    knownLimitations: ['Потребує GPU 6–8 GB VRAM; українська мова не гарантована у базових релізах.'],
  },
  'gemini-3.8-flash-lite-tts': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: true,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['audio/wav'],
    knownLimitations: ['Опційний хмарний free tier; ліміти довжини запиту та RPM.'],
  },
  'local-wav-synth': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['audio/wav'],
    knownLimitations: [
      'НЕ синтезує людську мову — створює виключно тонову WAV-заготовку для перевірки таймінгу.',
    ],
  },
  'local-comfyui-flux': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: true,
    supportsCharacterReference: true,
    supportsSeedLock: true,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['image/png'],
    knownLimitations: [
      'Підтримує фіксований seed та текстове якорування персонажів; піксельно-точна ідентичність обличчя вимагає IP-Adapter/LoRA у воркфлоу ComfyUI.',
    ],
  },
  'local-sdxl-checkpoint': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: true,
    supportsCharacterReference: true,
    supportsSeedLock: true,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['image/png'],
    knownLimitations: [
      'Підтримує img2img (init_images) та seed-якорування; без LoRA можливі незначні варіації дрібних рис між сценами.',
    ],
  },
  'local-procedural-visual': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['image/png'],
    knownLimitations: [
      'НЕ є дифузійною моделлю: генерує тематичну прев’ю-картку сцени (локація/персонажі/подія) без фотореалістичних персонажів.',
    ],
  },
  'local-faster-whisper': {
    supportsStructuredJson: true,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: true,
    supportsVideoComposition: false,
    supportedFormats: ['text/plain', 'application/json'],
    knownLimitations: ['Вимагає запущеного HTTP-сервера Whisper.'],
  },
  'local-script-sync': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['text/srt', 'text/vtt'],
    knownLimitations: ['Синхронізує за текстом сценарію та реальною тривалістю WAV без розпізнавання мови.'],
  },
  'gemini-3.5-transcribe': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['text/plain'],
    knownLimitations: ['Повертає суцільний текст без пофрагментних word timestamps.'],
  },
  'local-ace-step': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['audio/wav'],
    knownLimitations: ['Вимагає GPU 8–16 GB VRAM.'],
  },
  'local-ffmpeg-audio-synth': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: false,
    supportedFormats: ['audio/wav'],
    knownLimitations: ['Генерує ембієнт/дрон/шумові ефекти, не замінює оркестрову музику.'],
  },
  'local-ffmpeg-engine': {
    supportsStructuredJson: false,
    supportsIntelligibleSpeech: false,
    supportsSceneVisualDiffusion: false,
    supportsCharacterReference: false,
    supportsSeedLock: false,
    supportsWordTimestamps: false,
    supportsVideoComposition: true,
    supportedFormats: ['video/mp4', 'video/webm', 'audio/wav', 'image/png'],
    knownLimitations: ['Рендеринг виконується на CPU сервера.'],
  },
};

export function getModelCapabilityProfile(model: Pick<ProviderModelInfo, 'id' | 'capabilities'>): ProviderCapabilityProfile {
  if (model.capabilities) return model.capabilities;
  return (
    DEFAULT_CAPABILITY_PROFILES[model.id] ?? {
      supportsStructuredJson: false,
      supportsIntelligibleSpeech: false,
      supportsSceneVisualDiffusion: false,
      supportsCharacterReference: false,
      supportsSeedLock: false,
      supportsWordTimestamps: false,
      supportsVideoComposition: false,
      supportedFormats: [],
      knownLimitations: ['Немає розширеної декларації можливостей для цієї моделі.'],
    }
  );
}

export interface CapabilityRequirement {
  operation: TaskOperationType;
  language?: string;
  requireStructuredJson?: boolean;
  requireIntelligibleSpeech?: boolean;
  requireSceneDiffusion?: boolean;
  requireCharacterReference?: boolean;
  requireVideoComposition?: boolean;
}

export interface CapabilityMatchEntry {
  modelId: string;
  modelName: string;
  providerId: string;
  available: boolean;
  capable: boolean;
  limitations: string[];
  alternatives: string[];
  consistencyLevel?: ConsistencySupportLevel;
}

export interface CapabilityEvaluationResult {
  operation: TaskOperationType;
  matchedReadyCount: number;
  capableModels: CapabilityMatchEntry[];
  limitedOrBlockedModels: CapabilityMatchEntry[];
  summary: string;
}

export function describeVisualConsistencySupport(modelId?: string): {
  level: ConsistencySupportLevel;
  limitation?: string;
} {
  if (!modelId || modelId === 'local-procedural-visual') {
    return {
      level: 'procedural_non_diffusion',
      limitation:
        'Локальний процедурний рендерер PNG формує структуровану картку сцени (локація/персонажі/дія) для прев’ю та таймінгу, але НЕ створює фотореалістичні чи стилізовані зображення повторюваних персонажів.',
    };
  }
  if (modelId === 'local-comfyui-flux' || modelId === 'local-sdxl-checkpoint') {
    return {
      level: 'prompt_and_seed_only',
      limitation:
        'Використовується єдиний промпт-якір персонажів/локацій + детермінований seed (та img2img init/reference за підтримки сервера). 100% ідентичність рис обличчя не гарантується без спеціалізованого IP-Adapter/LoRA воркфлоу.',
    };
  }
  return {
    level: 'user_uploaded',
  };
}

export function evaluateProviderCapabilities(
  models: ProviderModelInfo[],
  req: CapabilityRequirement
): CapabilityEvaluationResult {
  const candidates = models.filter((m) => m.operations.includes(req.operation) && !isPaidExcludedModel(m));
  const capableModels: CapabilityMatchEntry[] = [];
  const limitedOrBlockedModels: CapabilityMatchEntry[] = [];

  for (const m of candidates) {
    const caps = getModelCapabilityProfile(m);
    const gaps: string[] = [];

    if (req.language && !isModelLanguageCompatible(m, req.language)) {
      gaps.push(`Мова "${req.language}" не підтверджена (підтримує: ${m.verifiedLanguages.join(', ')})`);
    }
    if (req.requireStructuredJson && !caps.supportsStructuredJson) {
      gaps.push('Не гарантує структурований JSON-вивід для сценарію/метаданих');
    }
    if (req.requireIntelligibleSpeech && !caps.supportsIntelligibleSpeech) {
      gaps.push('Не синтезує розбірливе людське мовлення (лише тонова таймінг-доріжка)');
    }
    if (req.requireSceneDiffusion && !caps.supportsSceneVisualDiffusion) {
      gaps.push('Не підтримує дифузійну генерацію сцен (лише процедурна картка або заглушка)');
    }
    if (req.requireCharacterReference && !caps.supportsCharacterReference) {
      gaps.push('Не підтримує перенесення зовнішності/reference-зображення між сценами');
    }
    if (req.requireVideoComposition && !caps.supportsVideoComposition) {
      gaps.push('Не виконує реальне відеокомпонування та рендеринг');
    }

    const altNames = candidates
      .filter((other) => other.id !== m.id && other.available)
      .slice(0, 2)
      .map((other) => other.name);

    const entry: CapabilityMatchEntry = {
      modelId: m.id,
      modelName: m.name,
      providerId: m.providerId,
      available: m.available,
      capable: gaps.length === 0,
      limitations: [...gaps, ...(caps.knownLimitations || [])],
      alternatives: altNames,
      consistencyLevel:
        req.operation === 'image_generation' ? describeVisualConsistencySupport(m.id).level : undefined,
    };

    if (gaps.length === 0) {
      capableModels.push(entry);
    } else {
      limitedOrBlockedModels.push(entry);
    }
  }

  const matchedReadyCount = capableModels.filter((c) => c.available).length;
  const summary =
    matchedReadyCount > 0
      ? `Знайдено ${matchedReadyCount} доступних і сумісних моделей для "${req.operation}".`
      : capableModels.length > 0
        ? `Є ${capableModels.length} сумісних моделей для "${req.operation}", але жодна зараз не активна/онлайн.`
        : `Жоден налаштований провайдер не відповідає всім вимогам операції "${req.operation}".`;

  return {
    operation: req.operation,
    matchedReadyCount,
    capableModels,
    limitedOrBlockedModels,
    summary,
  };
}
