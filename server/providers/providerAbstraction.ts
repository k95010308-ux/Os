import {
  LocalEndpointsConfig,
  MetadataVariant,
  ProducerEditPlan,
  ProviderModelInfo,
  RoutingPreferences,
  ScriptArtifactPayload,
  ScriptScene,
  SharedProjectContext,
  TaskOperationType,
  TimelineClip,
} from '../../src/shared/contracts';
import { RouteDecision, selectModelForOperation } from '../../src/shared/costRouter';
import { computeControlledBackoffMs, parseProviderQuotaError } from '../../src/shared/quotaRetry';
import { loadDb } from '../core/storage';
import { classifyDetailedErrorCategory, DetailedErrorCategory } from '../core/taskManager';
import { normalizeTtsAudioBuffer, NormalizedTtsAudioResult } from '../media/audioNormalizer';
import {
  analyzeScriptText,
  generateAnalyticsRecommendations,
  generateMetadataSuggestions,
  generateProducerEditPlanWithGemini,
  generateStructuredStory,
  generateVisualDirectorPromptsWithGemini,
  rewriteScriptScene,
  synthesizeGeminiSpeech,
  testGeminiHostedFreeConnection,
  transcribeAudioBuffer,
} from './geminiAdapter';
import {
  analyzeLocalScript,
  buildDeterministicEditPlan,
  buildDeterministicVisualDirectorPrompts,
  EndpointProbeResult,
  generateLocalAnalyticsInsights,
  generateLocalEndpointImage,
  generateLocalMetadata,
  generateLocalProducerEditPlan,
  generateLocalStory,
  generateLocalVisualDirectorPrompts,
  getCachedOrFreshProbes,
  probeLocalEndpoints,
  rewriteLocalScene,
  synthesizeLocalEndpointTts,
  transcribeWithLocalWhisper,
  validateImagePayloadBuffer,
  VisualDirectorPromptItem,
} from './localEndpointAdapter';
import { recordProviderDiagnosticEvent } from './providerDiagnosticReport';
import { recordProviderTestOutcome } from './providerQueue';
import { getProviderCatalog, routeTask } from './providerRegistry';

export interface ProviderAttemptRecord {
  providerId: string;
  modelId: string;
  execution: 'local' | 'hosted_optional';
  attempt: number;
  ok: boolean;
  httpStatus?: number;
  errorCategory?: DetailedErrorCategory;
  errorMessage?: string;
  latencyMs: number;
}

export interface TextTaskMetadata {
  providerId: string;
  modelId: string;
  modelName: string;
  modelVersion: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  attempts: ProviderAttemptRecord[];
}

export interface TextGenerationProvider {
  readonly id: string;
  readonly execution: 'local' | 'hosted_optional';
  supportsModel?(modelId: string): boolean;
  generateStory(params: {
    idea: string;
    genre: string;
    audience: string;
    language: string;
    narrativeStyle: string;
    targetDurationMin: number;
    modelId?: string;
  }): Promise<ScriptArtifactPayload>;
  rewriteScene(params: {
    scene: ScriptScene;
    genre: string;
    language: string;
    instruction: string;
    modelId?: string;
  }): Promise<ScriptScene>;
  analyzeScript(params: {
    scenes: ScriptScene[];
    genre: string;
    language: string;
    modelId?: string;
  }): Promise<string>;
  generateMetadata(params: {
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
  }>;
  generateAnalyticsInsights(params: {
    channelStatsSummary: string;
    language: string;
    modelId?: string;
  }): Promise<{ recommendations: string[]; modelUsed: string; modelVersion: string }>;
  generateVisualDirectorPrompts(params: {
    script: ScriptArtifactPayload;
    styleBible: string;
    sharedContext?: SharedProjectContext;
    modelId?: string;
  }): Promise<{ items: VisualDirectorPromptItem[]; summary: string; modelUsed: string; modelVersion: string }>;
  generateProducerEditPlan(params: {
    script?: ScriptArtifactPayload;
    clips: TimelineClip[];
    subtitlesEnabled: boolean;
    genre?: string;
    sharedContext?: SharedProjectContext;
    modelId?: string;
  }): Promise<ProducerEditPlan>;
}

export interface TextToSpeechProvider {
  readonly id: string;
  readonly execution: 'local' | 'hosted_optional';
  supportsModel?(modelId: string): boolean;
  synthesize(params: {
    text: string;
    voiceName: string;
    style: string;
    speed: number;
    modelId: string;
    localEndpoints: LocalEndpointsConfig;
  }): Promise<{
    buffer: Buffer;
    mimeType: string;
    providerLabel: string;
    modelVersion: string;
  }>;
}

export interface ImageGenerationProvider {
  readonly id: string;
  readonly execution: 'local' | 'hosted_optional';
  supportsModel?(modelId: string): boolean;
  generateImage(params: {
    prompt: string;
    styleBible: string;
    aspectRatio: '16:9' | '9:16' | '1:1';
    modelId: string;
    localEndpoints: LocalEndpointsConfig;
    seed?: number;
    referenceImageBase64?: string;
  }): Promise<{
    buffer: Buffer;
    mimeType: string;
    modelUsed: string;
    modelVersion: string;
    seedUsed: number;
  }>;
}

export interface SpeechToTextProvider {
  readonly id: string;
  readonly execution: 'local' | 'hosted_optional';
  supportsModel?(modelId: string): boolean;
  transcribe(params: {
    buffer: Buffer;
    filename: string;
    mimeType: string;
    language: string;
    modelId: string;
    localEndpoints: LocalEndpointsConfig;
  }): Promise<{
    text: string;
    modelUsed: string;
    modelVersion: string;
  }>;
}

export interface ProviderGatewayDependencies {
  textProviders?: TextGenerationProvider[];
  ttsProviders?: TextToSpeechProvider[];
  imageProviders?: ImageGenerationProvider[];
  sttProviders?: SpeechToTextProvider[];
  deterministicVisualDirector?: typeof buildDeterministicVisualDirectorPrompts;
  deterministicEditPlan?: typeof buildDeterministicEditPlan;
  getProbes?: (config?: LocalEndpointsConfig, forceRefresh?: boolean) => Promise<EndpointProbeResult[]>;
  probeEndpoints?: (config?: LocalEndpointsConfig) => Promise<EndpointProbeResult[]>;
  testHostedConnection?: typeof testGeminiHostedFreeConnection;
  routeTaskFn?: (params: {
    operation: TaskOperationType;
    excludeModelIds?: string[];
    probeResults?: EndpointProbeResult[];
    allowPlaceholderFallback?: boolean;
    language?: string;
  }) => RouteDecision;
  getRoutingPreferences?: () => RoutingPreferences;
  getModelsCatalog?: (probeResults?: EndpointProbeResult[]) => ProviderModelInfo[];
  normalizeAudioFn?: typeof normalizeTtsAudioBuffer;
  validateImageFn?: typeof validateImagePayloadBuffer;
  recordCooldownFn?: typeof recordProviderTestOutcome;
  transientBackoffMs?: number;
  maxTransientRetriesPerModel?: number;
}

export function createDefaultTextProviders(): TextGenerationProvider[] {
  const localTextProvider: TextGenerationProvider = {
    id: 'local_llm_runtime',
    execution: 'local',
    generateStory: (params) => generateLocalStory(params),
    rewriteScene: async (params) => (await rewriteLocalScene(params)).scene,
    analyzeScript: async (params) => (await analyzeLocalScript(params)).analysis,
    generateMetadata: (params) => generateLocalMetadata(params),
    generateAnalyticsInsights: (params) => generateLocalAnalyticsInsights(params),
    generateVisualDirectorPrompts: (params) => generateLocalVisualDirectorPrompts(params),
    generateProducerEditPlan: (params) => generateLocalProducerEditPlan(params),
  };

  const hostedGeminiTextProvider: TextGenerationProvider = {
    id: 'google_gemini_optional',
    execution: 'hosted_optional',
    generateStory: (params) => generateStructuredStory(params),
    rewriteScene: (params) => rewriteScriptScene(params),
    analyzeScript: (params) => analyzeScriptText(params),
    generateMetadata: (params) => generateMetadataSuggestions(params),
    generateAnalyticsInsights: (params) => generateAnalyticsRecommendations(params),
    generateVisualDirectorPrompts: (params) => generateVisualDirectorPromptsWithGemini(params),
    generateProducerEditPlan: (params) => generateProducerEditPlanWithGemini(params),
  };

  return [localTextProvider, hostedGeminiTextProvider];
}

export function createDefaultTtsProviders(): TextToSpeechProvider[] {
  const localTtsProvider: TextToSpeechProvider = {
    id: 'local_tts_runtime',
    execution: 'local',
    supportsModel: (modelId) =>
      modelId === 'local-piper-tts' || modelId === 'local-kokoro-tts' || modelId === 'local-qwen3-tts',
    synthesize: ({ text, voiceName, speed, modelId, localEndpoints }) => {
      const backend =
        modelId === 'local-kokoro-tts'
          ? 'kokoro_http'
          : modelId === 'local-qwen3-tts'
            ? 'qwen3_tts_http'
            : 'piper_http';
      return synthesizeLocalEndpointTts({
        text,
        voiceName: voiceName || localEndpoints.ttsVoiceId || 'uk_UA-ukrainian_tts-medium',
        speed,
        backend,
        baseUrl: localEndpoints.ttsBaseUrl,
      });
    },
  };

  const hostedGeminiTtsProvider: TextToSpeechProvider = {
    id: 'google_gemini_optional',
    execution: 'hosted_optional',
    supportsModel: (modelId) => modelId === 'gemini-3.8-flash-lite-tts',
    synthesize: async ({ text, voiceName, style, speed, modelId }) => {
      const out = await synthesizeGeminiSpeech({
        text,
        voiceName: voiceName || 'Charon',
        style: style || 'Atmospheric narrator',
        speed: speed || 1,
        modelId,
      });
      return {
        buffer: out.buffer,
        mimeType: out.mimeType,
        providerLabel: `Gemini TTS (${modelId})`,
        modelVersion: modelId,
      };
    },
  };

  return [localTtsProvider, hostedGeminiTtsProvider];
}

export function createDefaultImageProviders(): ImageGenerationProvider[] {
  const localImageProvider: ImageGenerationProvider = {
    id: 'local_image_runtime',
    execution: 'local',
    supportsModel: (modelId) => modelId === 'local-comfyui-flux' || modelId === 'local-sdxl-checkpoint',
    generateImage: ({ prompt, styleBible, aspectRatio, localEndpoints, seed, referenceImageBase64 }) => {
      const backend =
        localEndpoints.imageBackend === 'automatic1111'
          ? 'automatic1111'
          : localEndpoints.imageBackend === 'diffusers_http'
            ? 'diffusers_http'
            : 'comfyui';
      return generateLocalEndpointImage({
        prompt,
        styleBible,
        aspectRatio,
        backend,
        baseUrl: localEndpoints.imageBaseUrl,
        seed,
        referenceImageBase64,
      });
    },
  };

  return [localImageProvider];
}

export function createDefaultSttProviders(): SpeechToTextProvider[] {
  const localSttProvider: SpeechToTextProvider = {
    id: 'local_stt_runtime',
    execution: 'local',
    supportsModel: (modelId) => modelId === 'local-faster-whisper',
    transcribe: ({ buffer, filename, language, localEndpoints }) => {
      const backend =
        localEndpoints.sttBackend === 'whisper_cpp_http' ? 'whisper_cpp_http' : 'faster_whisper_http';
      return transcribeWithLocalWhisper({
        buffer,
        filename,
        language,
        backend,
        baseUrl: localEndpoints.sttBaseUrl,
      });
    },
  };

  const hostedSttProvider: SpeechToTextProvider = {
    id: 'google_gemini_optional',
    execution: 'hosted_optional',
    supportsModel: (modelId) => modelId === 'gemini-3.5-transcribe',
    transcribe: async ({ buffer, mimeType, language, modelId }) => {
      const text = await transcribeAudioBuffer({
        buffer,
        mimeType,
        language,
        modelId,
      });
      return {
        text,
        modelUsed: 'Gemini 3.5 Transcribe [OPTIONAL Hosted Free Tier]',
        modelVersion: modelId || 'gemini-3.5-transcribe',
      };
    },
  };

  return [localSttProvider, hostedSttProvider];
}

function selectAdapterForModel<T extends { id: string; execution: 'local' | 'hosted_optional'; supportsModel?: (id: string) => boolean }>(
  adapters: T[],
  model: ProviderModelInfo
): T | undefined {
  return (
    adapters.find((a) => a.supportsModel?.(model.id)) ||
    adapters.find((a) => a.id === model.providerId) ||
    adapters.find((a) => a.execution === model.execution)
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ProviderTaskGateway {
  private readonly textProviders: TextGenerationProvider[];
  private readonly ttsProviders: TextToSpeechProvider[];
  private readonly imageProviders: ImageGenerationProvider[];
  private readonly sttProviders: SpeechToTextProvider[];
  private readonly deterministicVisualDirector: typeof buildDeterministicVisualDirectorPrompts;
  private readonly deterministicEditPlan: typeof buildDeterministicEditPlan;
  private readonly getProbesFn: (config?: LocalEndpointsConfig, forceRefresh?: boolean) => Promise<EndpointProbeResult[]>;
  private readonly probeEndpointsFn: (config?: LocalEndpointsConfig) => Promise<EndpointProbeResult[]>;
  private readonly testHostedFn: typeof testGeminiHostedFreeConnection;
  private readonly routeTaskFn: NonNullable<ProviderGatewayDependencies['routeTaskFn']>;
  private readonly getRoutingPreferencesFn: () => RoutingPreferences;
  private readonly getModelsCatalogFn: (probeResults?: EndpointProbeResult[]) => ProviderModelInfo[];
  private readonly normalizeAudioFn: typeof normalizeTtsAudioBuffer;
  private readonly validateImageFn: typeof validateImagePayloadBuffer;
  private readonly recordCooldownFn: typeof recordProviderTestOutcome;
  private readonly transientBackoffMs: number;
  private readonly maxTransientRetriesPerModel: number;

  constructor(deps: ProviderGatewayDependencies = {}) {
    this.textProviders = deps.textProviders ?? createDefaultTextProviders();
    this.ttsProviders = deps.ttsProviders ?? createDefaultTtsProviders();
    this.imageProviders = deps.imageProviders ?? createDefaultImageProviders();
    this.sttProviders = deps.sttProviders ?? createDefaultSttProviders();
    this.deterministicVisualDirector = deps.deterministicVisualDirector ?? buildDeterministicVisualDirectorPrompts;
    this.deterministicEditPlan = deps.deterministicEditPlan ?? buildDeterministicEditPlan;
    this.getProbesFn = deps.getProbes ?? getCachedOrFreshProbes;
    this.probeEndpointsFn = deps.probeEndpoints ?? probeLocalEndpoints;
    this.testHostedFn = deps.testHostedConnection ?? testGeminiHostedFreeConnection;
    this.getRoutingPreferencesFn = deps.getRoutingPreferences ?? (() => loadDb().settings.routing);
    this.getModelsCatalogFn = deps.getModelsCatalog ?? ((probes) => getProviderCatalog(probes).models);
    this.normalizeAudioFn = deps.normalizeAudioFn ?? normalizeTtsAudioBuffer;
    this.validateImageFn = deps.validateImageFn ?? validateImagePayloadBuffer;
    this.recordCooldownFn = deps.recordCooldownFn ?? recordProviderTestOutcome;
    this.transientBackoffMs = deps.transientBackoffMs ?? 150;
    this.maxTransientRetriesPerModel = deps.maxTransientRetriesPerModel ?? 1;
    this.routeTaskFn =
      deps.routeTaskFn ??
      ((p) => {
        if (deps.getRoutingPreferences || deps.getModelsCatalog) {
          const routing = this.getRoutingPreferencesFn();
          const models = this.getModelsCatalogFn(p.probeResults);
          return selectModelForOperation({
            operation: p.operation,
            models,
            routing,
            excludeModelIds: p.excludeModelIds,
            allowPlaceholderFallback: p.allowPlaceholderFallback,
            language: p.language,
          });
        }
        return routeTask(
          p.operation,
          p.excludeModelIds ?? [],
          p.probeResults,
          p.allowPlaceholderFallback ?? false,
          p.language
        );
      });
  }

  getCachedOrFreshProbes(config?: LocalEndpointsConfig, forceRefresh = false): Promise<EndpointProbeResult[]> {
    return this.getProbesFn(config, forceRefresh);
  }

  probeLocalEndpoints(config?: LocalEndpointsConfig): Promise<EndpointProbeResult[]> {
    return this.probeEndpointsFn(config);
  }

  testHostedFreeConnection(targetModelId?: string) {
    return this.testHostedFn(targetModelId);
  }

  /**
   * Core ordered failover & bounded-retry pipeline shared across Text, TTS, Image, and STT tasks:
   * - Never calls paid/excluded models
   * - Stops retrying invalid credentials immediately (401/403)
   * - Applies cooldown on 429 and switches to next candidate when failoverEnabled=true
   * - Performs bounded transient retry (503 / timeout / network reset) before failover
   * - Rejects HTML-instead-of-JSON / corrupt outputs and fails over to backup candidates
   */
  private async executeWithOrderedFailover<TAdapter extends { id: string; execution: 'local' | 'hosted_optional'; supportsModel?: (id: string) => boolean }, TOutput>(params: {
    operation: TaskOperationType;
    adapters: TAdapter[];
    language?: string;
    allowPlaceholderFallback?: boolean;
    maxCandidates?: number;
    invoke: (adapter: TAdapter, model: ProviderModelInfo, decision: RouteDecision) => Promise<TOutput>;
  }): Promise<{
    result: TOutput;
    decision: RouteDecision;
    model: ProviderModelInfo;
    fallbackUsed: boolean;
    fallbackReason?: string;
    attempts: ProviderAttemptRecord[];
  }> {
    const routing = this.getRoutingPreferencesFn();
    const probes = await this.getProbesFn(routing.localEndpoints);
    const exclude: string[] = [];
    const attempts: ProviderAttemptRecord[] = [];
    const maxCandidates = params.maxCandidates ?? 6;
    let lastError: unknown = null;

    for (let slot = 0; slot < maxCandidates; slot++) {
      const decision = this.routeTaskFn({
        operation: params.operation,
        excludeModelIds: exclude,
        probeResults: probes,
        allowPlaceholderFallback: params.allowPlaceholderFallback ?? false,
        language: params.language,
      });

      if (!decision.allowed || !decision.selectedModel) {
        if (lastError) throw lastError;
        throw new Error(decision.blockedReason || `BLOCKED: Не знайдено безкоштовного провайдера для "${params.operation}".`);
      }

      const model = decision.selectedModel;
      if (model.execution === 'excluded_paid' || model.tier === 'paid') {
        throw new Error(`Платна модель "${model.id}" заблокована політикою Only Zero-Cost AI.`);
      }

      const adapter = selectAdapterForModel(params.adapters, model);
      if (!adapter) {
        exclude.push(model.id);
        continue;
      }

      let candidateFailed = false;
      for (let retryIdx = 0; retryIdx <= this.maxTransientRetriesPerModel; retryIdx++) {
        const t0 = Date.now();
        try {
          const result = await params.invoke(adapter, model, decision);
          attempts.push({
            providerId: model.providerId,
            modelId: model.id,
            execution: model.execution,
            attempt: attempts.length + 1,
            ok: true,
            httpStatus: 200,
            latencyMs: Date.now() - t0,
          });
          const failedPrior = attempts.some((a) => !a.ok);
          return {
            result,
            decision,
            model,
            fallbackUsed: decision.fallbackUsed || failedPrior,
            fallbackReason:
              decision.fallbackReason ||
              (failedPrior
                ? `Первинний провайдер завершився помилкою; виконано перехід на ${model.name}.`
                : undefined),
            attempts,
          };
        } catch (err) {
          lastError = err;
          candidateFailed = true;
          const parsed = parseProviderQuotaError(err);
          const detailedCategory = classifyDetailedErrorCategory(err);
          const msg = err instanceof Error ? err.message : String(err);
          const httpStatus =
            parsed.statusCode ||
            (parsed.isRateLimit
              ? 429
              : detailedCategory === 'authentication'
                ? 401
                : detailedCategory === 'unexpected_content_type' ||
                    detailedCategory === 'malformed_response' ||
                    detailedCategory === 'decoding_error'
                  ? 502
                  : detailedCategory === 'timeout'
                    ? 504
                    : 503);

          attempts.push({
            providerId: model.providerId,
            modelId: model.id,
            execution: model.execution,
            attempt: attempts.length + 1,
            ok: false,
            httpStatus,
            errorCategory: detailedCategory,
            errorMessage: msg,
            latencyMs: Date.now() - t0,
          });

          if (parsed.isRateLimit) {
            const cooldownMs = computeControlledBackoffMs({
              attempt: 1,
              baseDelayMs: 15_000,
              maxDelayMs: 120_000,
              serverSuggestedDelayMs: parsed.retryAfterMs,
            });
            const cooldownUntil = new Date(Date.now() + cooldownMs).toISOString();
            this.recordCooldownFn({
              providerId: model.providerId,
              modelId: model.id,
              ok: false,
              httpStatus: 429,
              error: msg,
              cooldownUntil,
            });
          } else {
            this.recordCooldownFn({
              providerId: model.providerId,
              modelId: model.id,
              ok: false,
              httpStatus,
              error: msg,
            });
          }

          recordProviderDiagnosticEvent({
            timestamp: new Date().toISOString(),
            providerId: model.providerId,
            modelId: model.id,
            operation: params.operation,
            ok: false,
            liveTest: true,
            httpStatus,
            latencyMs: Date.now() - t0,
            parsingStatus:
              detailedCategory === 'unexpected_content_type'
                ? 'unexpected_content_type'
                : detailedCategory === 'malformed_response'
                  ? 'malformed_response'
                  : 'not_applicable',
            decodingStatus: detailedCategory === 'decoding_error' ? 'failed' : 'not_applicable',
            errorCategory: detailedCategory,
            summary: `${params.operation} збій (${model.id}, спроба ${retryIdx + 1}): ${msg}`,
          });

          // Auth/credential error (401/403) MUST stop retrying invalid credentials immediately
          if (parsed.isNonRetryableConfigOrAuth) {
            throw err;
          }

          // Rate-limit (429), malformed HTML/JSON/media, or exhausted retries move to next backup candidate
          const isTransient =
            !parsed.isRateLimit &&
            detailedCategory !== 'unexpected_content_type' &&
            detailedCategory !== 'malformed_response' &&
            detailedCategory !== 'decoding_error' &&
            (parsed.isTransientUnavailable ||
              detailedCategory === 'timeout' ||
              detailedCategory === 'network' ||
              httpStatus === 503 ||
              httpStatus === 504);

          if (isTransient && retryIdx < this.maxTransientRetriesPerModel) {
            await sleep(this.transientBackoffMs * (retryIdx + 1));
            continue;
          }
          break;
        }
      }

      if (candidateFailed) {
        exclude.push(model.id);
        if (!routing.failoverEnabled) {
          if (lastError) throw lastError;
          throw new Error(`Провайдер "${model.name}" завершився помилкою (Failover вимкнено).`);
        }
      }
    }

    if (lastError) throw lastError;
    throw new Error(`Усі дозволені безкоштовні провайдери для "${params.operation}" завершилися помилкою.`);
  }

  private async executeTextOperation<T>(params: {
    operation: 'story_generation' | 'text_analysis' | 'producer_planning' | 'analytics_insights';
    language?: string;
    invoke: (provider: TextGenerationProvider, model: ProviderModelInfo) => Promise<T>;
  }): Promise<{ result: T } & TextTaskMetadata> {
    const out = await this.executeWithOrderedFailover({
      operation: params.operation,
      adapters: this.textProviders,
      language: params.language,
      allowPlaceholderFallback: false,
      invoke: (provider, model) => params.invoke(provider, model),
    });

    return {
      result: out.result,
      providerId: out.model.providerId,
      modelId: out.model.id,
      modelName: out.model.name,
      modelVersion: out.model.exactVersion,
      fallbackUsed: out.fallbackUsed,
      fallbackReason: out.fallbackReason,
      attempts: out.attempts,
    };
  }

  async generateStory(params: {
    idea: string;
    genre: string;
    audience: string;
    language: string;
    narrativeStyle: string;
    targetDurationMin: number;
  }): Promise<{ payload: ScriptArtifactPayload } & TextTaskMetadata> {
    const out = await this.executeTextOperation({
      operation: 'story_generation',
      language: params.language,
      invoke: (provider, model) =>
        provider.generateStory({
          ...params,
          modelId: model.id,
        }),
    });
    return {
      payload: out.result,
      providerId: out.providerId,
      modelId: out.modelId,
      modelName: out.modelName,
      modelVersion: out.modelVersion,
      fallbackUsed: out.fallbackUsed,
      fallbackReason: out.fallbackReason,
      attempts: out.attempts,
    };
  }

  async rewriteScene(params: {
    scene: ScriptScene;
    genre: string;
    language: string;
    instruction: string;
  }): Promise<{ scene: ScriptScene } & TextTaskMetadata> {
    const out = await this.executeTextOperation({
      operation: 'story_generation',
      language: params.language,
      invoke: (provider, model) =>
        provider.rewriteScene({
          ...params,
          modelId: model.id,
        }),
    });
    return {
      scene: out.result,
      providerId: out.providerId,
      modelId: out.modelId,
      modelName: out.modelName,
      modelVersion: out.modelVersion,
      fallbackUsed: out.fallbackUsed,
      fallbackReason: out.fallbackReason,
      attempts: out.attempts,
    };
  }

  async analyzeScript(params: {
    scenes: ScriptScene[];
    genre: string;
    language: string;
  }): Promise<{ analysis: string } & TextTaskMetadata> {
    const out = await this.executeTextOperation({
      operation: 'text_analysis',
      language: params.language,
      invoke: (provider, model) =>
        provider.analyzeScript({
          ...params,
          modelId: model.id,
        }),
    });
    return {
      analysis: out.result,
      providerId: out.providerId,
      modelId: out.modelId,
      modelName: out.modelName,
      modelVersion: out.modelVersion,
      fallbackUsed: out.fallbackUsed,
      fallbackReason: out.fallbackReason,
      attempts: out.attempts,
    };
  }

  async generateMetadata(params: {
    script: ScriptArtifactPayload;
    language: string;
  }): Promise<{
    result: Awaited<ReturnType<TextGenerationProvider['generateMetadata']>>;
  } & TextTaskMetadata> {
    return this.executeTextOperation({
      operation: 'text_analysis',
      language: params.language,
      invoke: (provider, model) =>
        provider.generateMetadata({
          ...params,
          modelId: model.id,
        }),
    });
  }

  async generateAnalyticsInsights(params: {
    channelStatsSummary: string;
    language: string;
  }): Promise<{
    result: Awaited<ReturnType<TextGenerationProvider['generateAnalyticsInsights']>>;
  } & TextTaskMetadata> {
    return this.executeTextOperation({
      operation: 'analytics_insights',
      language: params.language,
      invoke: (provider, model) =>
        provider.generateAnalyticsInsights({
          ...params,
          modelId: model.id,
        }),
    });
  }

  async generateVisualDirectorPrompts(params: {
    script: ScriptArtifactPayload;
    styleBible: string;
    sharedContext?: SharedProjectContext;
  }): Promise<{
    items: VisualDirectorPromptItem[];
    summary: string;
    modelUsed: string;
    modelVersion: string;
    fallbackUsed: boolean;
    fallbackReason?: string;
  }> {
    try {
      const out = await this.executeWithOrderedFailover({
        operation: 'story_generation',
        adapters: this.textProviders,
        allowPlaceholderFallback: false,
        invoke: (provider, model) =>
          provider.generateVisualDirectorPrompts({
            ...params,
            modelId: model.id,
          }),
      });
      return {
        ...out.result,
        fallbackUsed: out.fallbackUsed,
        fallbackReason: out.fallbackReason,
      };
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      if (parsed.isNonRetryableConfigOrAuth) {
        throw err;
      }
      const deterministic = this.deterministicVisualDirector(params);
      return {
        ...deterministic,
        fallbackUsed: true,
        fallbackReason:
          'LLM недоступний або в cooldown; використано детермінований Visual Director зі спільного контексту проєкту.',
      };
    }
  }

  async generateProducerEditPlan(params: {
    script?: ScriptArtifactPayload;
    clips: TimelineClip[];
    subtitlesEnabled: boolean;
    genre?: string;
    sharedContext?: SharedProjectContext;
  }): Promise<ProducerEditPlan> {
    try {
      const out = await this.executeWithOrderedFailover({
        operation: 'producer_planning',
        adapters: this.textProviders,
        allowPlaceholderFallback: false,
        invoke: (provider, model) =>
          provider.generateProducerEditPlan({
            ...params,
            modelId: model.id,
          }),
      });
      return out.result;
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      if (parsed.isNonRetryableConfigOrAuth) {
        throw err;
      }
      return this.deterministicEditPlan(params);
    }
  }

  selectSpeechRoute(language?: string) {
    const routing = this.getRoutingPreferencesFn();
    return this.getProbesFn(routing.localEndpoints).then((probes) => ({
      probes,
      routing,
      decision: this.routeTaskFn({
        operation: 'voice_tts',
        excludeModelIds: [],
        probeResults: probes,
        allowPlaceholderFallback: false,
        language,
      }),
    }));
  }

  async synthesizeSpeechWithModel(params: {
    model: ProviderModelInfo;
    text: string;
    voiceName: string;
    style: string;
    speed: number;
    localEndpoints: LocalEndpointsConfig;
  }): Promise<{
    buffer: Buffer;
    mimeType: string;
    providerLabel: string;
    modelVersion: string;
  }> {
    const adapter = selectAdapterForModel(this.ttsProviders, params.model);
    if (!adapter) {
      throw new Error(`Непідтримуваний TTS провайдер: ${params.model.id}`);
    }
    return adapter.synthesize({
      text: params.text,
      voiceName: params.voiceName,
      style: params.style,
      speed: params.speed,
      modelId: params.model.id,
      localEndpoints: params.localEndpoints,
    });
  }

  async synthesizeSpeechWithFailover(params: {
    text: string;
    voiceName?: string;
    style?: string;
    speed?: number;
    language?: string;
    allowPlaceholderFallback?: boolean;
  }): Promise<{
    model: ProviderModelInfo;
    routing: RoutingPreferences;
    normalized: NormalizedTtsAudioResult;
    providerLabel: string;
    modelVersion: string;
    rawMimeType: string;
    fallbackUsed: boolean;
    fallbackType: RouteDecision['fallbackType'];
    fallbackReason?: string;
    attempts: ProviderAttemptRecord[];
    latencyMs: number;
  }> {
    const routing = this.getRoutingPreferencesFn();
    const tStart = Date.now();
    const out = await this.executeWithOrderedFailover({
      operation: 'voice_tts',
      adapters: this.ttsProviders,
      language: params.language,
      allowPlaceholderFallback: params.allowPlaceholderFallback ?? false,
      invoke: async (adapter, model) => {
        const ttsOut = await adapter.synthesize({
          text: params.text,
          voiceName:
            params.voiceName ||
            (model.execution === 'hosted_optional' ? 'Charon' : routing.localEndpoints.ttsVoiceId || 'uk_UA-ukrainian_tts-medium'),
          style: params.style || 'Atmospheric narrator',
          speed: params.speed || 1.0,
          modelId: model.id,
          localEndpoints: routing.localEndpoints,
        });
        const normalized = await this.normalizeAudioFn({
          buffer: ttsOut.buffer,
          mimeType: ttsOut.mimeType,
          sourceLabel: ttsOut.providerLabel,
        });
        return {
          ...ttsOut,
          normalized,
        };
      },
    });

    return {
      model: out.model,
      routing,
      normalized: out.result.normalized,
      providerLabel: out.result.providerLabel,
      modelVersion: out.result.modelVersion,
      rawMimeType: out.result.mimeType,
      fallbackUsed: out.fallbackUsed,
      fallbackType: out.decision.fallbackType,
      fallbackReason: out.fallbackReason,
      attempts: out.attempts,
      latencyMs: Date.now() - tStart,
    };
  }

  async generateDiffusionImageWithModel(params: {
    model: ProviderModelInfo;
    prompt: string;
    styleBible: string;
    aspectRatio: '16:9' | '9:16' | '1:1';
    localEndpoints: LocalEndpointsConfig;
    seed?: number;
    referenceImageBase64?: string;
  }) {
    const adapter = selectAdapterForModel(this.imageProviders, params.model);
    if (!adapter) {
      throw new Error(`Непідтримуваний Image провайдер: ${params.model.id}`);
    }
    return adapter.generateImage({
      prompt: params.prompt,
      styleBible: params.styleBible,
      aspectRatio: params.aspectRatio,
      modelId: params.model.id,
      localEndpoints: params.localEndpoints,
      seed: params.seed,
      referenceImageBase64: params.referenceImageBase64,
    });
  }

  async generateDiffusionImageWithFailover(params: {
    prompt: string;
    styleBible: string;
    aspectRatio: '16:9' | '9:16' | '1:1';
    seed?: number;
    referenceImageBase64?: string;
  }): Promise<{
    model: ProviderModelInfo;
    buffer: Buffer;
    mimeType: string;
    modelUsed: string;
    modelVersion: string;
    seedUsed: number;
    fallbackUsed: boolean;
    fallbackReason?: string;
    attempts: ProviderAttemptRecord[];
  }> {
    const routing = this.getRoutingPreferencesFn();
    const out = await this.executeWithOrderedFailover({
      operation: 'image_generation',
      adapters: this.imageProviders,
      allowPlaceholderFallback: false,
      invoke: async (adapter, model) => {
        const img = await adapter.generateImage({
          prompt: params.prompt,
          styleBible: params.styleBible,
          aspectRatio: params.aspectRatio,
          modelId: model.id,
          localEndpoints: routing.localEndpoints,
          seed: params.seed,
          referenceImageBase64: params.referenceImageBase64,
        });
        const validatedMime = this.validateImageFn(img.buffer, img.mimeType, img.modelUsed || model.id);
        return {
          ...img,
          mimeType: validatedMime,
        };
      },
    });
    return {
      model: out.model,
      ...out.result,
      fallbackUsed: out.fallbackUsed,
      fallbackReason: out.fallbackReason,
      attempts: out.attempts,
    };
  }

  async transcribeAudioWithModel(params: {
    model: ProviderModelInfo;
    buffer: Buffer;
    filename: string;
    mimeType: string;
    language: string;
    localEndpoints: LocalEndpointsConfig;
  }) {
    const adapter = selectAdapterForModel(this.sttProviders, params.model);
    if (!adapter) {
      throw new Error(`Непідтримуваний STT провайдер: ${params.model.id}`);
    }
    return adapter.transcribe({
      buffer: params.buffer,
      filename: params.filename,
      mimeType: params.mimeType,
      language: params.language,
      modelId: params.model.id,
      localEndpoints: params.localEndpoints,
    });
  }

  async transcribeAudioWithFailover(params: {
    buffer: Buffer;
    filename: string;
    mimeType: string;
    language: string;
  }): Promise<{
    model: ProviderModelInfo;
    text: string;
    modelUsed: string;
    modelVersion: string;
    fallbackUsed: boolean;
    fallbackReason?: string;
    attempts: ProviderAttemptRecord[];
  }> {
    const routing = this.getRoutingPreferencesFn();
    const out = await this.executeWithOrderedFailover({
      operation: 'speech_transcription',
      adapters: this.sttProviders,
      language: params.language,
      allowPlaceholderFallback: false,
      invoke: async (adapter, model) => {
        const res = await adapter.transcribe({
          buffer: params.buffer,
          filename: params.filename,
          mimeType: params.mimeType,
          language: params.language,
          modelId: model.id,
          localEndpoints: routing.localEndpoints,
        });
        if (!res.text || !res.text.trim()) {
          throw new Error(`${model.id}: STT повернув порожню транскрипцію.`);
        }
        return res;
      },
    });
    return {
      model: out.model,
      ...out.result,
      fallbackUsed: out.fallbackUsed,
      fallbackReason: out.fallbackReason,
      attempts: out.attempts,
    };
  }
}

export function createProviderTaskGateway(deps?: ProviderGatewayDependencies): ProviderTaskGateway {
  return new ProviderTaskGateway(deps);
}

export const providerGateway = createProviderTaskGateway();
