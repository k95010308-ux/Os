import { ProviderModelInfo, ProviderRecord, TaskOperationType } from '../../src/shared/contracts';
import { selectModelForOperation, RouteDecision } from '../../src/shared/costRouter';
import { getModelCapabilityProfile } from '../../src/shared/providerCapabilities';
import { isProviderInCooldown } from '../../src/shared/quotaRetry';
import { loadDb } from '../core/storage';
import { EndpointProbeResult } from './localEndpointAdapter';
import { getModelRuntimeKey, getProviderRuntimeStates } from './providerQueue';

function resolveLocalEndpointHealth(
  configured: boolean,
  probe: EndpointProbeResult | undefined,
  backendMatched = true,
  endpointUrl?: string
): {
  available: boolean;
  reachable: boolean;
  authenticated: boolean;
  modelAvailable: boolean;
  capable: boolean;
  quotaStatus: ProviderModelInfo['quotaStatus'];
  endpoint?: string;
  healthStatus: ProviderModelInfo['healthStatus'];
  lastCheckedAt?: string;
  lastSuccessfulTestAt?: string;
  lastError?: string;
} {
  if (!configured || !backendMatched) {
    return {
      available: false,
      reachable: false,
      authenticated: false,
      modelAvailable: false,
      capable: false,
      quotaStatus: 'unapplicable',
      endpoint: endpointUrl || undefined,
      healthStatus: 'unconfigured',
      lastCheckedAt: probe?.checkedAt,
      lastError: !configured ? 'URL не налаштовано' : undefined,
    };
  }
  if (!probe) {
    return {
      available: false,
      reachable: false,
      authenticated: false,
      modelAvailable: false,
      capable: false,
      quotaStatus: 'unapplicable',
      endpoint: endpointUrl || undefined,
      healthStatus: 'offline',
      lastError: 'Очікується перевірка доступності (Probe).',
    };
  }
  if (!probe.online) {
    return {
      available: false,
      reachable: false,
      authenticated: false,
      modelAvailable: false,
      capable: false,
      quotaStatus: 'unapplicable',
      endpoint: probe.url || endpointUrl || undefined,
      healthStatus: 'offline',
      lastCheckedAt: probe.checkedAt,
      lastError: probe.lastError || probe.statusText,
    };
  }
  if (!probe.capable) {
    return {
      available: false,
      reachable: true,
      authenticated: true,
      modelAvailable: false,
      capable: false,
      quotaStatus: 'unapplicable',
      endpoint: probe.url || endpointUrl || undefined,
      healthStatus: 'incompatible',
      lastCheckedAt: probe.checkedAt,
      lastError: probe.lastError || probe.statusText,
    };
  }
  return {
    available: true,
    reachable: true,
    authenticated: true,
    modelAvailable: true,
    capable: true,
    quotaStatus: 'ok',
    endpoint: probe.url || endpointUrl || undefined,
    healthStatus: 'ready',
    lastCheckedAt: probe.checkedAt,
    lastSuccessfulTestAt: probe.checkedAt,
  };
}

export function getProviderCatalog(probeResults?: EndpointProbeResult[]): {
  providers: ProviderRecord[];
  models: ProviderModelInfo[];
} {
  const db = loadDb();
  const { allowHostedFreeTier, localEndpoints } = db.settings.routing;
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
  const runtimeStates = getProviderRuntimeStates();
  const geminiRuntime = runtimeStates['google_gemini_optional'];
  const geminiInCooldown = isProviderInCooldown(geminiRuntime?.cooldownUntil);

  const probeMap = new Map<string, EndpointProbeResult>();
  probeResults?.forEach((p) => probeMap.set(p.key, p));

  const llmProbe = probeMap.get('llm');
  const ttsProbe = probeMap.get('tts');
  const imageProbe = probeMap.get('image');
  const sttProbe = probeMap.get('stt');
  const audioProbe = probeMap.get('audio');

  const llmConfigured = Boolean(localEndpoints.llmBaseUrl?.trim());
  const llmModelLower = (localEndpoints.llmModelName || '').toLowerCase();
  const isDeepSeekSelected = llmModelLower.includes('deepseek');
  const isLlamaSelected = llmModelLower.includes('llama');
  const isQwenOrGenericSelected = !isDeepSeekSelected && !isLlamaSelected;

  const qwenHealth = resolveLocalEndpointHealth(llmConfigured, llmProbe, isQwenOrGenericSelected, localEndpoints.llmBaseUrl);
  const deepseekHealth = resolveLocalEndpointHealth(llmConfigured, llmProbe, isDeepSeekSelected, localEndpoints.llmBaseUrl);
  const llamaHealth = resolveLocalEndpointHealth(llmConfigured, llmProbe, isLlamaSelected, localEndpoints.llmBaseUrl);

  const ttsUrlConfigured = Boolean(localEndpoints.ttsBaseUrl?.trim());
  const piperHealth = resolveLocalEndpointHealth(ttsUrlConfigured, ttsProbe, localEndpoints.ttsBackend === 'piper_http', localEndpoints.ttsBaseUrl);
  const kokoroHealth = resolveLocalEndpointHealth(ttsUrlConfigured, ttsProbe, localEndpoints.ttsBackend === 'kokoro_http', localEndpoints.ttsBaseUrl);
  const qwenTtsHealth = resolveLocalEndpointHealth(ttsUrlConfigured, ttsProbe, localEndpoints.ttsBackend === 'qwen3_tts_http', localEndpoints.ttsBaseUrl);

  const imageUrlConfigured = Boolean(localEndpoints.imageBaseUrl?.trim());
  const fluxHealth = resolveLocalEndpointHealth(
    imageUrlConfigured,
    imageProbe,
    localEndpoints.imageBackend === 'comfyui' || localEndpoints.imageBackend === 'diffusers_http',
    localEndpoints.imageBaseUrl
  );
  const sdxlHealth = resolveLocalEndpointHealth(
    imageUrlConfigured,
    imageProbe,
    localEndpoints.imageBackend === 'automatic1111',
    localEndpoints.imageBaseUrl
  );

  const sttUrlConfigured = Boolean(localEndpoints.sttBaseUrl?.trim());
  const whisperHealth = resolveLocalEndpointHealth(
    sttUrlConfigured,
    sttProbe,
    localEndpoints.sttBackend !== 'script_sync',
    localEndpoints.sttBaseUrl
  );

  const audioUrlConfigured = Boolean(localEndpoints.audioBaseUrl?.trim());
  const aceStepHealth = resolveLocalEndpointHealth(
    audioUrlConfigured,
    audioProbe,
    localEndpoints.audioBackend === 'ace_step_http',
    localEndpoints.audioBaseUrl
  );

  function resolveGeminiModelHealth(modelId: string) {
    const modelRuntime = runtimeStates[getModelRuntimeKey('google_gemini_optional', modelId)];
    const modelCooldown = isProviderInCooldown(modelRuntime?.cooldownUntil);
    const authFailed =
      modelRuntime?.lastHttpStatus === 401 ||
      modelRuntime?.lastHttpStatus === 403 ||
      geminiRuntime?.lastHttpStatus === 401 ||
      geminiRuntime?.lastHttpStatus === 403 ||
      Boolean(modelRuntime?.lastError?.includes('401') || modelRuntime?.lastError?.includes('403'));
    const testedOk = Boolean(modelRuntime?.lastSuccessfulTestAt);

    const healthStatus: ProviderModelInfo['healthStatus'] = !hasGeminiKey
      ? 'unconfigured'
      : !allowHostedFreeTier
        ? 'offline'
        : modelCooldown
          ? 'cooldown'
          : authFailed || (modelRuntime?.lastError && !testedOk && modelRuntime?.lastHttpStatus === 404)
            ? 'offline'
            : 'ready';

    const quotaStatus: ProviderModelInfo['quotaStatus'] = !hasGeminiKey || !allowHostedFreeTier
      ? 'unknown'
      : modelCooldown
        ? 'cooldown'
        : modelRuntime?.lastHttpStatus === 429 || modelRuntime?.lastError?.includes('429')
          ? 'limited'
          : testedOk && !modelRuntime?.lastError
            ? 'ok'
            : 'unknown';

    const lastError = !hasGeminiKey
      ? 'GEMINI_API_KEY не налаштовано'
      : !allowHostedFreeTier
        ? 'Вимкнено (режим Strict Local Only)'
        : modelCooldown
          ? modelRuntime?.lastError || `Cooldown до ${modelRuntime?.cooldownUntil}`
          : modelRuntime?.lastError;

    return {
      configured: hasGeminiKey,
      reachable: Boolean(hasGeminiKey && allowHostedFreeTier && !modelCooldown && testedOk),
      authenticated: Boolean(hasGeminiKey && !authFailed && (testedOk || geminiRuntime?.lastSuccessfulTestAt)),
      modelAvailable: Boolean(hasGeminiKey && allowHostedFreeTier && !modelCooldown && testedOk),
      capable: hasGeminiKey,
      quotaStatus,
      available: Boolean(hasGeminiKey && allowHostedFreeTier && !modelCooldown && !authFailed),
      cooldownUntil: modelRuntime?.cooldownUntil,
      lastCheckedAt: modelRuntime?.lastCheckedAt,
      lastSuccessfulTestAt: modelRuntime?.lastSuccessfulTestAt,
      lastError,
      healthStatus,
    };
  }

  const hydrogenHealth = resolveGeminiModelHealth('gemini-4-hydrogen');
  const geminiTtsHealth = resolveGeminiModelHealth('gemini-3.8-flash-lite-tts');
  const geminiTranscribeHealth = resolveGeminiModelHealth('gemini-3.5-transcribe');

  const models: ProviderModelInfo[] = [
    // ---- LOCAL LLM / REASONING CANDIDATES ----
    {
      id: 'local-qwen-instruct',
      name: `Qwen Instruct (${localEndpoints.llmModelName || 'qwen2.5:7b-instruct'})`,
      exactVersion: localEndpoints.llmModelName || 'qwen2.5:7b-instruct',
      providerId: 'local_llm_runtime',
      operations: [
        'story_generation',
        'text_analysis',
        'producer_planning',
        'material_audit',
        'analytics_insights',
      ],
      interfaces: [
        'TextGenerationProvider',
        'ReasoningProvider',
        'ContentAnalysisProvider',
        'ProducerReasoningProvider',
        'EditPlanProvider',
        'MetadataGenerationProvider',
        'SEOAnalysisProvider',
        'ReportGenerationProvider',
      ],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face / Ollama Registry (Qwen2.5-3B / 7B / 14B Instruct)',
      licence: 'Apache-2.0 (для Qwen2.5 3B/7B/14B/32B Instruct — перевіряйте точний реліз)',
      commercialUseNote: 'Комерційне використання дозволено за умовами Apache-2.0.',
      languages: ['Українська', 'English', 'Multi-lingual'],
      verifiedLanguages: ['uk', 'en', 'pl', 'de', 'es'],
      languageNotes: 'Підтримує українську; якість зростає від 7B+ (Q4_K_M і вище).',
      hardwareRequirements: '8–16 GB RAM (або 6–8 GB VRAM для 7B Q4_K_M)',
      memoryStorageRequirements: '~4.7 GB (7B Q4) / ~2.0 GB (3B Q4) на диску',
      minRamGb: 8,
      recommendedRamGb: 16,
      minVramGb: 4,
      recommendedVramGb: 8,
      minStorageGb: 5,
      quantizedAlternative: 'Qwen2.5-3B-Instruct Q4_K_M (~2 GB) для слабких ПК без GPU',
      cpuAlternativeId: 'local-llama-open',
      qualitySpeedNotes: 'Швидка структурована генерація JSON, стабільний сценарій та Edit Plan.',
      tier: 'local',
      estimatedCostLabel: '0 $ API (локальне обладнання + електроенергія)',
      limits: 'Без лімітів квот; швидкість залежить від CPU/GPU вашої машини.',
      connectionRequirement: `Ollama / LM Studio / llama.cpp (${localEndpoints.llmBaseUrl || 'не задано'})`,
      configured: llmConfigured,
      ...qwenHealth,
    },
    {
      id: 'local-deepseek-distill',
      name: 'DeepSeek Distill Open-Weight (Local)',
      exactVersion: 'deepseek-r1-distill-qwen-7b',
      providerId: 'local_llm_runtime',
      operations: ['story_generation', 'text_analysis', 'producer_planning', 'analytics_insights'],
      interfaces: ['TextGenerationProvider', 'ReasoningProvider', 'ProducerReasoningProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face / Ollama (DeepSeek-R1-Distill-Qwen-7B / Llama-8B)',
      licence: 'MIT (перевіряйте ліцензію базової ваги — Llama або Qwen)',
      commercialUseNote: 'MIT на дистильовані ваги; перевіряйте умови конкретної базової моделі.',
      languages: ['English', 'Українська (посередня/добра в 8B+)'],
      verifiedLanguages: ['en', 'zh', 'uk'],
      languageNotes: 'Сильне міркування для Edit Plan та аналітики; українська залежить від розміру.',
      hardwareRequirements: '16 GB RAM або 6–8 GB VRAM',
      memoryStorageRequirements: '~4.8 GB (7B Q4_K_M)',
      minRamGb: 12,
      recommendedRamGb: 16,
      minVramGb: 6,
      recommendedVramGb: 8,
      minStorageGb: 6,
      quantizedAlternative: 'DeepSeek-R1-Distill-Qwen-1.5B Q4 (~1.2 GB)',
      cpuAlternativeId: 'local-llama-open',
      qualitySpeedNotes: 'Детальне планування монтажу (Reasoning), помірна швидкість.',
      tier: 'local',
      estimatedCostLabel: '0 $ API (локальне обладнання)',
      limits: 'Немає зовнішніх лімітів.',
      connectionRequirement: `Налаштуйте модель у Ollama / LM Studio (${localEndpoints.llmBaseUrl})`,
      configured: llmConfigured && isDeepSeekSelected,
      ...deepseekHealth,
    },
    {
      id: 'local-llama-open',
      name: 'Llama 3.1 / 3.2 Open-Weight (Local)',
      exactVersion: 'llama3.2-3b-instruct',
      providerId: 'local_llm_runtime',
      operations: ['story_generation', 'text_analysis', 'producer_planning'],
      interfaces: ['TextGenerationProvider', 'ReasoningProvider', 'MetadataGenerationProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face / Ollama (Llama 3.2 3B / 3.1 8B Instruct)',
      licence: 'Llama Community Licence (обмеження для >700M MAU, перевіряйте умови)',
      commercialUseNote: 'Дозволено для малих і середніх каналів/проєктів згідно з Llama Community Licence.',
      languages: ['English', 'Українська (краще у 8B+)'],
      verifiedLanguages: ['en', 'de', 'fr', 'es'],
      languageNotes: 'Англійська — відмінно; українська у 3B базової якості.',
      hardwareRequirements: '8 GB RAM (3B Q4) або 16 GB RAM / 8 GB VRAM (8B Q4)',
      memoryStorageRequirements: '~2.0 GB (3B) / ~4.9 GB (8B)',
      minRamGb: 8,
      recommendedRamGb: 16,
      minVramGb: 0,
      recommendedVramGb: 6,
      minStorageGb: 3,
      quantizedAlternative: 'Llama 3.2 1B Q4 (~0.9 GB)',
      qualitySpeedNotes: 'Швидка генерація навіть на CPU у версії 3B.',
      tier: 'local',
      estimatedCostLabel: '0 $ API (локально)',
      limits: 'Залежить від локального CPU/GPU.',
      connectionRequirement: `Ollama / LM Studio / llama.cpp (${localEndpoints.llmBaseUrl})`,
      configured: llmConfigured && isLlamaSelected,
      ...llamaHealth,
    },

    // ---- LOCAL TTS CANDIDATES ----
    {
      id: 'local-piper-tts',
      name: 'Piper TTS (OhF-Voice / Rhasspy Local)',
      exactVersion: localEndpoints.ttsVoiceId || 'uk_UA-ukrainian_tts-medium',
      providerId: 'local_tts_runtime',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider', 'VoiceProvider', 'SpeechTimingProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face (ohf-voice/piper-voices: uk_UA-ukrainian_tts, uk_UA-lada)',
      licence: 'MIT (рушій) + перевірка ліцензії конкретного голосу (CC-BY / MIT)',
      commercialUseNote: 'Більшість голосів підтримують комерцію; перевірте LICENSE.txt обраної ваги.',
      languages: ['Українська (uk_UA)', 'English', 'Polski', '40+ мов'],
      verifiedLanguages: ['uk', 'en', 'pl', 'de'],
      languageNotes: 'Підтримує українську мову локально (uk_UA-ukrainian_tts / uk_UA-lada).',
      hardwareRequirements: '2 GB RAM, працює швидко навіть на CPU (без GPU)',
      memoryStorageRequirements: '~65–120 MB на один голос ONNX',
      minRamGb: 2,
      minVramGb: 0,
      minStorageGb: 1,
      qualitySpeedNotes: 'Дуже швидкий (швидше реального часу на CPU), чітка вимова, базова експресія.',
      tier: 'local',
      estimatedCostLabel: '0 $ (CPU / ONNX локально)',
      limits: 'Потребує запущеного Piper HTTP сервера.',
      connectionRequirement: `Piper HTTP (${localEndpoints.ttsBaseUrl || 'не задано'})`,
      configured: ttsUrlConfigured && localEndpoints.ttsBackend === 'piper_http',
      ...piperHealth,
    },
    {
      id: 'local-kokoro-tts',
      name: 'Kokoro-82M (Local Open-Weight TTS)',
      exactVersion: 'kokoro-v1.0-82M',
      providerId: 'local_tts_runtime',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider', 'VoiceProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face (hexgrad/Kokoro-82M)',
      licence: 'Apache-2.0',
      commercialUseNote: 'Повністю вільне комерційне використання (Apache-2.0).',
      languages: ['English', 'Japanese', 'Chinese', 'Spanish', 'French', 'Hindi', 'Italian', 'Portuguese'],
      verifiedLanguages: ['en', 'ja', 'zh', 'es', 'fr', 'hi', 'it', 'pt'],
      languageNotes: 'УВАГА: офіційно НЕ підтримує українську мову! Використовуйте для EN/ES/FR тощо.',
      hardwareRequirements: '4 GB RAM або 2 GB VRAM GPU',
      memoryStorageRequirements: '~350 MB ваги',
      minRamGb: 4,
      minVramGb: 0,
      minStorageGb: 1,
      qualitySpeedNotes: 'Висока природність інтонації для англійської та підтриманих мов.',
      tier: 'local',
      estimatedCostLabel: '0 $ (локально)',
      limits: 'Без підтримки української мови.',
      connectionRequirement: `Kokoro FastAPI (${localEndpoints.ttsBaseUrl})`,
      configured: ttsUrlConfigured && localEndpoints.ttsBackend === 'kokoro_http',
      ...kokoroHealth,
    },
    {
      id: 'local-qwen3-tts',
      name: 'Qwen3-TTS (Open-Weight Expressive TTS)',
      exactVersion: 'qwen3-tts-0.6b / 1.7b',
      providerId: 'local_tts_runtime',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider', 'VoiceProvider', 'SpeechTimingProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face (Qwen/Qwen3-TTS-12Hz-0.6B / 1.7B)',
      licence: 'Apache-2.0 (перевіряйте ліцензію конкретного релізу)',
      commercialUseNote: 'Комерційне використання за умовами релізу Apache-2.0.',
      languages: ['English', 'Chinese', 'Перевірені релізні мови'],
      verifiedLanguages: ['en', 'zh'],
      languageNotes: 'Висока експресія; підтримка української не гарантована у базових релізах.',
      hardwareRequirements: 'GPU 6–8 GB VRAM (або повільніший CPU інференс 16 GB RAM)',
      memoryStorageRequirements: '~2–4 GB ваги',
      minRamGb: 8,
      minVramGb: 6,
      minStorageGb: 4,
      quantizedAlternative: 'Qwen3-TTS-0.6B замість 1.7B або Piper CPU',
      qualitySpeedNotes: 'Експресивне мовлення, вищі вимоги до GPU.',
      tier: 'local',
      estimatedCostLabel: '0 $ (локальний GPU)',
      limits: 'Вимагає сумісної відеокарти та OpenAI-сумісного TTS мосту.',
      connectionRequirement: `Qwen3-TTS HTTP (${localEndpoints.ttsBaseUrl})`,
      configured: ttsUrlConfigured && localEndpoints.ttsBackend === 'qwen3_tts_http',
      ...qwenTtsHealth,
    },
    {
      id: 'local-wav-synth',
      name: 'Local FFmpeg Timing & Tone Synth',
      exactVersion: 'ffmpeg-lavfi-synth-1.0',
      providerId: 'local_media',
      operations: ['voice_tts'],
      interfaces: ['SpeechTimingProvider'],
      execution: 'local',
      downloadableWeights: false,
      licence: 'LGPL / GPL (вбудований FFmpeg)',
      commercialUseNote: 'Повністю безкоштовно; призначено для тестування таймінгу без зовнішніх TTS.',
      languages: ['Universal (тонові доріжки без мовлення)'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'НЕ синтезує людську мову — створює часову WAV-заготовку.',
      hardwareRequirements: 'Мінімальний CPU (<500 MB RAM)',
      memoryStorageRequirements: 'Вбудовано',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Миттєвий fallback для перевірки монтажної шкали.',
      tier: 'local',
      estimatedCostLabel: '0 $ (вбудовано)',
      limits: 'Тільки для чорнового таймінгу, не замінює голос диктора.',
      connectionRequirement: 'Локально через FFmpeg (завжди готово)',
      configured: true,
      reachable: true,
      capable: true,
      available: true,
      healthStatus: 'ready',
    },

    // ---- LOCAL IMAGE CANDIDATES ----
    {
      id: 'local-comfyui-flux',
      name: 'FLUX.1-schnell (ComfyUI / Diffusers)',
      exactVersion: 'flux.1-schnell-apache2',
      providerId: 'local_image_runtime',
      operations: ['image_generation'],
      interfaces: ['ImageGenerationProvider', 'ImageEditingProvider', 'VisualConsistencyProvider', 'ThumbnailGenerationProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face (black-forest-labs/FLUX.1-schnell)',
      licence: 'Apache-2.0 (лише версія schnell; FLUX.1-dev має некомерційну ліцензію!)',
      commercialUseNote: 'FLUX.1-schnell дозволяє комерційне використання (Apache-2.0).',
      languages: ['English prompts', 'Multilingual via Visual Director'],
      verifiedLanguages: ['en'],
      languageNotes: 'Найвища якість з англійськими промптами від Visual Director.',
      hardwareRequirements: 'GPU 12 GB VRAM (FP8/FP16) або 8 GB VRAM (GGUF Q4)',
      memoryStorageRequirements: '16 GB RAM, ~16–24 GB вільного місця на диску',
      minRamGb: 16,
      recommendedRamGb: 24,
      minVramGb: 8,
      recommendedVramGb: 12,
      minStorageGb: 20,
      quantizedAlternative: 'FLUX.1-schnell Q4_K_S GGUF (~7 GB) або SDXL-Turbo FP16',
      cpuAlternativeId: 'local-procedural-visual',
      qualitySpeedNotes: '4 кроки генерації, висока деталізація та дотримання промптів.',
      tier: 'local',
      estimatedCostLabel: '0 $ API (локальний GPU)',
      limits: 'Неможливо запускати на мобільних або середовищах без GPU.',
      connectionRequirement: `ComfyUI / Diffusers (${localEndpoints.imageBaseUrl || 'не задано'})`,
      configured: imageUrlConfigured && (localEndpoints.imageBackend === 'comfyui' || localEndpoints.imageBackend === 'diffusers_http'),
      ...fluxHealth,
    },
    {
      id: 'local-sdxl-checkpoint',
      name: 'Stable Diffusion XL (SDXL 1.0 Base)',
      exactVersion: 'sdxl-base-1.0',
      providerId: 'local_image_runtime',
      operations: ['image_generation'],
      interfaces: ['ImageGenerationProvider', 'ImageEditingProvider', 'ThumbnailGenerationProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face (stabilityai/stable-diffusion-xl-base-1.0)',
      licence: 'CreativeML Open RAIL++-M (перевіряйте ліцензію кожного community checkpoint окремо)',
      commercialUseNote: 'Базова модель дозволяє комерцію з обмеженнями Open RAIL++; ком’юніті чекпоїнти мають власні ліцензії.',
      languages: ['English prompts'],
      verifiedLanguages: ['en'],
      languageNotes: 'Підтримує LoRA/ControlNet для стабільності персонажів.',
      hardwareRequirements: 'GPU 8 GB VRAM, 16 GB RAM',
      memoryStorageRequirements: '~7–12 GB на диску',
      minRamGb: 12,
      recommendedRamGb: 16,
      minVramGb: 6,
      recommendedVramGb: 8,
      minStorageGb: 10,
      quantizedAlternative: 'SD 1.5 / SDXL-Turbo FP16 (~4–6 GB VRAM)',
      cpuAlternativeId: 'local-procedural-visual',
      qualitySpeedNotes: 'Швидка генерація, широка підтримка ComfyUI/A1111.',
      tier: 'local',
      estimatedCostLabel: '0 $ API (локальний GPU)',
      limits: 'Потребує локального сервера ComfyUI / Automatic1111.',
      connectionRequirement: `ComfyUI / Automatic1111 (${localEndpoints.imageBaseUrl || 'не задано'})`,
      configured: imageUrlConfigured && localEndpoints.imageBackend === 'automatic1111',
      ...sdxlHealth,
    },
    {
      id: 'local-procedural-visual',
      name: 'Local Atmospheric Visual Renderer (PNG)',
      exactVersion: 'ffmpeg-procedural-1.1',
      providerId: 'local_media',
      operations: ['image_generation'],
      interfaces: ['ImageGenerationProvider', 'VisualConsistencyProvider'],
      execution: 'local',
      downloadableWeights: false,
      licence: 'Вбудовано (FFmpeg LGPL/GPL)',
      commercialUseNote: 'Повністю безкоштовно та безпечно для комерційного використання.',
      languages: ['Universal'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'Генерує стилізовані атмосферні картки сцен без GPU.',
      hardwareRequirements: 'Мінімальний CPU (<500 MB RAM)',
      memoryStorageRequirements: 'Вбудовано',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Миттєвий fallback, не замінює фотореалістичну дифузію.',
      tier: 'local',
      estimatedCostLabel: '0 $ (вбудовано)',
      limits: 'Процедурна графіка (використовується, якщо ComfyUI/SDXL офлайн).',
      connectionRequirement: 'Локально в середовищі (завжди готово)',
      configured: true,
      reachable: true,
      capable: true,
      available: true,
      healthStatus: 'ready',
    },

    // ---- LOCAL STT CANDIDATES ----
    {
      id: 'local-faster-whisper',
      name: 'Faster-Whisper / whisper.cpp (Local STT)',
      exactVersion: 'whisper-large-v3-turbo / small',
      providerId: 'local_stt_runtime',
      operations: ['speech_transcription'],
      interfaces: ['SpeechToTextProvider', 'TimestampProvider', 'SubtitleSegmentationProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face (Systran/faster-whisper-small / large-v3-turbo, ggerganov/whisper.cpp)',
      licence: 'MIT',
      commercialUseNote: 'Повністю дозволено для комерції (MIT).',
      languages: ['Українська', 'English', '99 мов'],
      verifiedLanguages: ['uk', 'en', 'pl', 'de'],
      languageNotes: 'Висока точність розпізнавання української та пофрагментних таймкодів.',
      hardwareRequirements: 'CPU 4 GB RAM (small int8) або GPU 4–6 GB VRAM (large-v3-turbo)',
      memoryStorageRequirements: '~0.5 GB (small) / ~1.6 GB (large-v3-turbo)',
      minRamGb: 4,
      minVramGb: 0,
      minStorageGb: 2,
      quantizedAlternative: 'whisper.cpp ggml-small-q5_1 (~190 MB) на CPU',
      qualitySpeedNotes: 'Точні таймкоди слів і сегментів без хмарних API.',
      tier: 'local',
      estimatedCostLabel: '0 $ API (локально)',
      limits: 'Потребує запущеного Whisper HTTP сервера.',
      connectionRequirement: `Whisper HTTP (${localEndpoints.sttBaseUrl || 'не задано'})`,
      configured: sttUrlConfigured && localEndpoints.sttBackend !== 'script_sync',
      ...whisperHealth,
    },
    {
      id: 'local-script-sync',
      name: 'Deterministic Script-to-Subtitle Aligner',
      exactVersion: 'creatoros-subtitle-sync-1.0',
      providerId: 'local_media',
      operations: ['speech_transcription'],
      interfaces: ['SubtitleSegmentationProvider', 'TimestampProvider'],
      execution: 'local',
      downloadableWeights: false,
      licence: 'Вбудовано в Creator OS (Apache-2.0)',
      commercialUseNote: 'Повністю безкоштовно.',
      languages: ['Українська', 'English', 'Universal'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'Розбиває затверджений текст сценарію за реальною тривалістю голосу.',
      hardwareRequirements: 'Мінімальний CPU',
      memoryStorageRequirements: 'Вбудовано',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Миттєвий детермінований fallback без розпізнавання голосу.',
      tier: 'local',
      estimatedCostLabel: '0 $ (вбудовано)',
      limits: 'Спирається на текст сценарію та тривалість аудіо.',
      connectionRequirement: 'Вбудовано (завжди готово)',
      configured: true,
      reachable: true,
      capable: true,
      available: true,
      healthStatus: 'ready',
    },

    // ---- LOCAL MUSIC / AMBIENCE / SFX & VIDEO RENDER ----
    {
      id: 'local-ace-step',
      name: 'ACE-Step (Local Music & Ambience)',
      exactVersion: 'ace-step-v1-3.5b',
      providerId: 'local_audio_runtime',
      operations: ['music_generation', 'sfx_generation'],
      interfaces: ['MusicGenerationProvider', 'AmbienceProvider', 'SoundEffectProvider'],
      execution: 'local',
      downloadableWeights: true,
      weightsSource: 'Hugging Face (ACE-Step/ACE-Step-v1-3.5B)',
      licence: 'Apache-2.0 (перевіряйте ліцензію конкретного релізу)',
      commercialUseNote: 'Apache-2.0 дозволяє комерційне використання створених треків.',
      languages: ['Instrumental', 'English/Multi lyrics'],
      verifiedLanguages: ['en', 'uk'],
      languageNotes: 'Найкраще для інструментальної музики, дронів та саундскейпів.',
      hardwareRequirements: 'GPU 8–16 GB VRAM, 16 GB RAM',
      memoryStorageRequirements: '~8 GB на диску',
      minRamGb: 16,
      minVramGb: 8,
      minStorageGb: 10,
      quantizedAlternative: 'Використання безкоштовних аудіобібліотек (CC0/CC-BY) або локального FFmpeg синтезу',
      qualitySpeedNotes: 'Генерує повноцінні музичні композиції на локальному GPU.',
      tier: 'local',
      estimatedCostLabel: '0 $ API (локальний GPU)',
      limits: 'Вимагає потужної GPU.',
      connectionRequirement: `ACE-Step HTTP (${localEndpoints.audioBaseUrl || 'не задано'})`,
      configured: audioUrlConfigured && localEndpoints.audioBackend === 'ace_step_http',
      ...aceStepHealth,
    },
    {
      id: 'local-ffmpeg-audio-synth',
      name: 'Local FFmpeg Ambience & SFX Synth + Free Attribution Tracker',
      exactVersion: 'ffmpeg-audio-synth-1.0',
      providerId: 'local_media',
      operations: ['music_generation', 'sfx_generation'],
      interfaces: ['AmbienceProvider', 'SoundEffectProvider', 'AudioSelectionProvider'],
      execution: 'local',
      downloadableWeights: false,
      licence: 'LGPL/GPL (FFmpeg) + контроль ліцензій CC0/CC-BY для імпортованих файлів',
      commercialUseNote: 'Повністю безкоштовно; кожен аудіофайл зберігає джерело та ліцензію.',
      languages: ['Universal'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'Синтезує атмосферний фон, дощ, дрон та звукові акценти.',
      hardwareRequirements: 'CPU (<500 MB RAM)',
      memoryStorageRequirements: 'Вбудовано',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Надійна базова генерація атмосфери та мікшування.',
      tier: 'local',
      estimatedCostLabel: '0 $ (вбудовано)',
      limits: 'Синтетичні/ембієнтні тембри; для складної музики підключіть ACE-Step або CC0 файли.',
      connectionRequirement: 'Вбудований FFmpeg (завжди готово)',
      configured: true,
      reachable: true,
      capable: true,
      available: true,
      healthStatus: 'ready',
    },
    {
      id: 'local-ffmpeg-engine',
      name: 'Local FFmpeg Media & Render Engine',
      exactVersion: 'ffmpeg-4.4+',
      providerId: 'local_media',
      operations: ['video_rendering', 'material_audit'],
      interfaces: ['VideoRenderProvider'],
      execution: 'local',
      downloadableWeights: false,
      licence: 'LGPL / GPL Open Source',
      commercialUseNote: 'Повністю вільне використання.',
      languages: ['Universal'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'Апаратний/CPU рендеринг H.264/AAC MP4, WebM, zoom/pan, переходи та аудіомікс.',
      hardwareRequirements: 'CPU 2+ ядра, 2+ GB RAM',
      memoryStorageRequirements: 'Тимчасові медіафайли проєкту',
      minRamGb: 2,
      minVramGb: 0,
      minStorageGb: 2,
      qualitySpeedNotes: 'Стабільний серверний рендеринг без платного відео-API.',
      tier: 'local',
      estimatedCostLabel: '0 $ (локально)',
      limits: 'Залежить від потужності CPU сервера.',
      connectionRequirement: 'Бінарник ffmpeg / ffprobe (активний)',
      configured: true,
      reachable: true,
      capable: true,
      available: true,
      healthStatus: 'ready',
    },

    // ---- OPTIONAL HOSTED FREE TIER (OFF OR EXPLICITLY ENABLED ONLY) ----
    {
      id: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen [OPTIONAL Hosted Free Tier]',
      exactVersion: 'gemini-4-hydrogen',
      providerId: 'google_gemini_optional',
      operations: ['story_generation', 'text_analysis', 'producer_planning', 'material_audit', 'analytics_insights'],
      interfaces: ['TextGenerationProvider', 'ReasoningProvider', 'ContentAnalysisProvider', 'ProducerReasoningProvider', 'MetadataGenerationProvider'],
      execution: 'hosted_optional',
      downloadableWeights: false,
      licence: 'Google Gemini API Terms (Пропрієтарний хмарний сервіс)',
      commercialUseNote: 'Хмарний API, не відкриті ваги; квоти й умови можуть змінюватися.',
      languages: ['Українська', 'English', 'Multi-lingual'],
      verifiedLanguages: ['uk', 'en', 'pl', 'de', 'es'],
      languageNotes: 'Вільна підтримка української мови.',
      hardwareRequirements: 'Не потребує локального GPU (виконується у хмарі)',
      memoryStorageRequirements: '0 GB локально',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Висока якість, швидкий JSON-вивід.',
      tier: 'free',
      estimatedCostLabel: 'Hosted Free Tier (опційно)',
      limits: 'Ліміт RPM/RPD, квота може змінитися або вичерпатися.',
      hostedQuotaWarning: 'ОПЦІЙНО: квотований безкоштовний хмарний рівень, умови можуть змінитися, без гарантій постійної доступності.',
      connectionRequirement: 'Серверний GEMINI_API_KEY + перемикач Hosted Free Tier увімкнено.',
      endpoint: 'https://generativelanguage.googleapis.com',
      ...hydrogenHealth,
    },
    {
      id: 'gemini-3.8-flash-lite-tts',
      name: 'Gemini 3.8 Flash Lite TTS [OPTIONAL Hosted Free Tier]',
      exactVersion: 'gemini-3.8-flash-lite-tts',
      providerId: 'google_gemini_optional',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider', 'VoiceProvider'],
      execution: 'hosted_optional',
      downloadableWeights: false,
      licence: 'Google Gemini API Terms',
      commercialUseNote: 'Хмарний API без локальних ваг.',
      languages: ['Українська', 'English', 'Multi-lingual'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'Підтримує українське озвучення.',
      hardwareRequirements: '0 GB GPU локально',
      memoryStorageRequirements: '0 GB локально',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      cpuAlternativeId: 'local-piper-tts',
      qualitySpeedNotes: '24kHz mono WAV, добра вимова.',
      tier: 'free',
      estimatedCostLabel: 'Hosted Free Tier (опційно)',
      limits: 'Обмеження квоти та довжини запиту.',
      hostedQuotaWarning: 'ОПЦІЙНО: квотований безкоштовний хмарний рівень, не гарантовано.',
      connectionRequirement: 'GEMINI_API_KEY + Hosted Free Tier увімкнено.',
      endpoint: 'https://generativelanguage.googleapis.com (v1beta)',
      ...geminiTtsHealth,
    },
    {
      id: 'gemini-3.5-transcribe',
      name: 'Gemini 3.5 Transcribe [OPTIONAL Hosted Free Tier]',
      exactVersion: 'gemini-3.5-transcribe',
      providerId: 'google_gemini_optional',
      operations: ['speech_transcription'],
      interfaces: ['SpeechToTextProvider'],
      execution: 'hosted_optional',
      downloadableWeights: false,
      licence: 'Google Gemini API Terms',
      commercialUseNote: 'Хмарний API.',
      languages: ['Українська', 'English', 'Multi-lingual'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'Точна транскрипція українською.',
      hardwareRequirements: '0 GB GPU локально',
      memoryStorageRequirements: '0 GB локально',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      cpuAlternativeId: 'local-faster-whisper',
      qualitySpeedNotes: 'Аудіо до 25 MB.',
      tier: 'free',
      estimatedCostLabel: 'Hosted Free Tier (опційно)',
      limits: 'Хмарна квота RPM/TPM.',
      hostedQuotaWarning: 'ОПЦІЙНО: квотований хмарний рівень, умови можуть змінитися.',
      connectionRequirement: 'GEMINI_API_KEY + Hosted Free Tier увімкнено.',
      endpoint: 'https://generativelanguage.googleapis.com',
      ...geminiTranscribeHealth,
    },

    // ---- EXCLUDED PAID APIs (NEVER CALLED) ----
    {
      id: 'gemini-3.1-flash-lite-image',
      name: 'Gemini Flash Image (ВИКЛЮЧЕНО — Платний API)',
      exactVersion: 'gemini-3.1-flash-lite-image',
      providerId: 'excluded_paid',
      operations: ['image_generation'],
      interfaces: ['ImageGenerationProvider'],
      execution: 'excluded_paid',
      downloadableWeights: false,
      licence: 'Paid Billing API',
      commercialUseNote: 'Вимагає платного білінгу — виключено політикою Zero-Cost.',
      languages: ['English'],
      verifiedLanguages: ['en'],
      languageNotes: 'Не використовується.',
      hardwareRequirements: 'Хмарний платний білінг',
      memoryStorageRequirements: '—',
      minRamGb: 0,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Заблоковано на рівні архітектури.',
      tier: 'paid',
      estimatedCostLabel: 'ВИКЛЮЧЕНО (Платний API)',
      limits: 'Ніколи не викликається автоматично чи вручну.',
      connectionRequirement: 'Виключено політикою CreatorOS Only Zero-Cost AI.',
      configured: false,
      reachable: false,
      capable: false,
      available: false,
      healthStatus: 'excluded',
    },
  ];

  const providers: ProviderRecord[] = [
    {
      id: 'local_llm_runtime',
      name: 'Локальний LLM рантайм (Ollama / llama.cpp / LM Studio)',
      serviceType: 'local_endpoint',
      execution: 'local',
      connected: Boolean(llmProbe && llmProbe.online && llmProbe.capable),
      available: Boolean(llmProbe && llmProbe.online && llmProbe.capable),
      limitations: llmProbe
        ? llmProbe.statusText
        : 'Вимагає запущеного локального сервера (виконайте перевірку доступності Probe).',
      costPolicy: '0 $ за запити API. Споживає локальні RAM/GPU, диск та електроенергію.',
      models: models.filter((m) => m.providerId === 'local_llm_runtime'),
    },
    {
      id: 'local_tts_runtime',
      name: 'Локальний TTS (Piper / Kokoro / Qwen3-TTS)',
      serviceType: 'local_endpoint',
      execution: 'local',
      connected: Boolean(ttsProbe && ttsProbe.online && localEndpoints.ttsBackend !== 'local_wav'),
      available: Boolean(ttsProbe && ttsProbe.online && localEndpoints.ttsBackend !== 'local_wav'),
      limitations: ttsProbe
        ? ttsProbe.statusText
        : 'Перевірте мову голосу (Piper має uk_UA; Kokoro не підтримує українську).',
      costPolicy: '0 $ API; локальні open-weight моделі.',
      models: models.filter((m) => m.providerId === 'local_tts_runtime'),
    },
    {
      id: 'local_image_runtime',
      name: 'Локальний Image рантайм (ComfyUI / Diffusers / A1111)',
      serviceType: 'local_endpoint',
      execution: 'local',
      connected: Boolean(imageProbe && imageProbe.online && localEndpoints.imageBackend !== 'local_procedural'),
      available: Boolean(imageProbe && imageProbe.online && localEndpoints.imageBackend !== 'local_procedural'),
      limitations: imageProbe
        ? imageProbe.statusText
        : 'Для FLUX.1-schnell / SDXL потрібна GPU з 8–12 GB VRAM.',
      costPolicy: '0 $ API; вільні open-weight моделі.',
      models: models.filter((m) => m.providerId === 'local_image_runtime'),
    },
    {
      id: 'local_stt_runtime',
      name: 'Локальний STT (Faster-Whisper / whisper.cpp)',
      serviceType: 'local_endpoint',
      execution: 'local',
      connected: Boolean(sttProbe && sttProbe.online && localEndpoints.sttBackend !== 'script_sync'),
      available: Boolean(sttProbe && sttProbe.online && localEndpoints.sttBackend !== 'script_sync'),
      limitations: sttProbe ? sttProbe.statusText : 'Опційно для субтитрів з аудіо.',
      costPolicy: '0 $ API (MIT open source).',
      models: models.filter((m) => m.providerId === 'local_stt_runtime'),
    },
    {
      id: 'local_audio_runtime',
      name: 'Локальна музика / ембієнт / SFX (ACE-Step + CC0 бібліотеки)',
      serviceType: 'local_endpoint',
      execution: 'local',
      connected: Boolean(audioProbe && audioProbe.online && localEndpoints.audioBackend !== 'local_synth'),
      available: Boolean(audioProbe && audioProbe.online && localEndpoints.audioBackend !== 'local_synth'),
      limitations: audioProbe ? audioProbe.statusText : 'ACE-Step потребує GPU; є безкоштовний FFmpeg fallback.',
      costPolicy: '0 $ API; обов’язкове відстеження джерела та ліцензії аудіо.',
      models: models.filter((m) => m.providerId === 'local_audio_runtime'),
    },
    {
      id: 'local_media',
      name: 'Вбудований локальний Media Engine (FFmpeg + Procedural Studio)',
      serviceType: 'local_engine',
      execution: 'local',
      connected: true,
      available: true,
      limitations: 'Працює на сервері без зовнішніх AI-серверів; використовує CPU сервера.',
      costPolicy: 'Повністю безкоштовно, без зовнішніх викликів.',
      models: models.filter((m) => m.providerId === 'local_media'),
    },
    {
      id: 'google_gemini_optional',
      name: 'Google Gemini [OPTIONAL Hosted Free Tier]',
      serviceType: 'cloud_ai_optional',
      execution: 'hosted_optional',
      connected: hasGeminiKey && allowHostedFreeTier && !geminiInCooldown,
      available: hasGeminiKey && allowHostedFreeTier,
      limitations: !allowHostedFreeTier
        ? 'Вимкнено користувачем (режим Strict Local Only).'
        : geminiInCooldown
          ? `Тимчасова пауза (HTTP 429 cooldown до ${geminiRuntime?.cooldownUntil}).`
          : hasGeminiKey
            ? 'ОПЦІЙНО: квотований хмарний free tier, ліміти RPM/RPD, умови можуть змінитися, не гарантовано.'
            : 'GEMINI_API_KEY не налаштовано.',
      costPolicy: 'Використовується лише якщо ви явно увімкнули Hosted Free Tier. Платні моделі виключені.',
      models: models.filter((m) => m.providerId === 'google_gemini_optional'),
    },
    {
      id: 'youtube_data_api',
      name: 'YouTube Data & Analytics API v3',
      serviceType: 'external_platform',
      execution: 'external',
      connected: false,
      available: true,
      limitations: 'Потребує Google OAuth токен користувача та має щоденну квоту YouTube Data API (10,000 units/день).',
      costPolicy: 'Квота Google Cloud проєкту користувача.',
      models: [],
    },
  ];

  for (const model of models) {
    model.capabilities = getModelCapabilityProfile(model);
  }

  return { providers, models };
}

export function routeTask(
  operation: TaskOperationType,
  excludeModelIds: string[] = [],
  probeResults?: EndpointProbeResult[],
  allowPlaceholderFallback = false,
  language?: string
): RouteDecision {
  const db = loadDb();
  const { models } = getProviderCatalog(probeResults);
  return selectModelForOperation({
    operation,
    models,
    routing: db.settings.routing,
    excludeModelIds,
    allowPlaceholderFallback,
    language,
  });
}
