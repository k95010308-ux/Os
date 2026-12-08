import test from 'node:test';
import assert from 'node:assert/strict';
import { selectModelForOperation } from './costRouter';
import { HardwareProfile, LocalEndpointsConfig, ProviderModelInfo, RoutingPreferences } from './contracts';

const DEFAULT_ENDPOINTS: LocalEndpointsConfig = {
  llmBackend: 'ollama',
  llmBaseUrl: 'http://127.0.0.1:11434',
  llmModelName: 'qwen2.5:7b-instruct',
  ttsBackend: 'piper_http',
  ttsBaseUrl: 'http://127.0.0.1:5000',
  ttsVoiceId: 'uk_UA-ukrainian_tts-medium',
  imageBackend: 'comfyui',
  imageBaseUrl: 'http://127.0.0.1:8188',
  sttBackend: 'faster_whisper_http',
  sttBaseUrl: 'http://127.0.0.1:9000',
  audioBackend: 'ace_step_http',
  audioBaseUrl: 'http://127.0.0.1:7865',
};

const DEFAULT_HARDWARE: HardwareProfile = {
  os: 'linux',
  deviceClass: 'desktop_gpu',
  cpuCores: 8,
  ramGb: 16,
  gpuName: 'RTX 3060',
  vramGb: 12,
  freeStorageGb: 80,
};

const makeModel = (overrides: Partial<ProviderModelInfo>): ProviderModelInfo => ({
  id: 'm1',
  name: 'Model 1',
  exactVersion: '1.0',
  providerId: 'local',
  operations: ['story_generation'],
  interfaces: ['TextGenerationProvider'],
  execution: 'local',
  downloadableWeights: true,
  licence: 'Apache-2.0',
  commercialUseNote: 'Дозволено для комерції',
  languages: ['Українська', 'English'],
  verifiedLanguages: ['uk', 'en'],
  languageNotes: 'OK',
  hardwareRequirements: '8GB RAM',
  memoryStorageRequirements: '4GB',
  minRamGb: 8,
  minVramGb: 0,
  minStorageGb: 4,
  qualitySpeedNotes: 'Fast',
  tier: 'local',
  estimatedCostLabel: '0 $ (Локально)',
  limits: 'Hardware only',
  connectionRequirement: 'Local HTTP',
  available: true,
  healthStatus: 'ready',
  ...overrides,
});

const TEST_MODELS: ProviderModelInfo[] = [
  makeModel({
    id: 'local-ollama-qwen',
    name: 'Qwen 2.5 Instruct (Ollama)',
    operations: ['story_generation', 'text_analysis'],
    execution: 'local',
    tier: 'local',
  }),
  makeModel({
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen (Optional Hosted)',
    providerId: 'google_gemini_optional',
    operations: ['story_generation', 'text_analysis'],
    execution: 'hosted_optional',
    tier: 'free',
    downloadableWeights: false,
    hostedQuotaWarning: 'Quota-limited',
  }),
  makeModel({
    id: 'excluded-paid-image',
    name: 'Excluded Paid Image API',
    providerId: 'paid',
    operations: ['image_generation'],
    execution: 'excluded_paid',
    tier: 'paid',
    available: true,
    healthStatus: 'excluded',
  }),
  makeModel({
    id: 'local-comfyui-flux',
    name: 'FLUX.1-schnell (ComfyUI)',
    operations: ['image_generation'],
    execution: 'local',
    tier: 'local',
    available: false,
    healthStatus: 'offline',
  }),
  makeModel({
    id: 'local-procedural-visual',
    name: 'Local Procedural Visual Renderer',
    operations: ['image_generation'],
    execution: 'local',
    tier: 'local',
    available: true,
  }),
];

test('prefers local zero-cost model over optional hosted free tier even when hosted is enabled', () => {
  const routing: RoutingPreferences = {
    mode: 'automatic',
    failoverEnabled: true,
    allowHostedFreeTier: true,
    paidApiOptIn: false,
    manualSelections: {},
    localEndpoints: DEFAULT_ENDPOINTS,
    targetHardware: DEFAULT_HARDWARE,
  };

  const decision = selectModelForOperation({
    operation: 'story_generation',
    models: TEST_MODELS,
    routing,
  });

  assert.equal(decision.allowed, true);
  assert.equal(decision.selectedModel?.id, 'local-ollama-qwen');
  assert.equal(decision.usedHostedOptional, false);
});

test('blocks hosted free tier when allowHostedFreeTier is false and no local provider is available', () => {
  const routing: RoutingPreferences = {
    mode: 'automatic',
    failoverEnabled: true,
    allowHostedFreeTier: false,
    paidApiOptIn: false,
    manualSelections: {},
    localEndpoints: DEFAULT_ENDPOINTS,
    targetHardware: DEFAULT_HARDWARE,
  };

  const decision = selectModelForOperation({
    operation: 'story_generation',
    models: TEST_MODELS,
    routing,
    excludeModelIds: ['local-ollama-qwen'],
  });

  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedReason?.includes('Hosted Free Tier'));
});

test('never routes paid models even if paidApiOptIn flag is manually forced true in legacy db', () => {
  const routing: RoutingPreferences = {
    mode: 'automatic',
    failoverEnabled: true,
    allowHostedFreeTier: true,
    paidApiOptIn: true,
    manualSelections: {},
    localEndpoints: DEFAULT_ENDPOINTS,
    targetHardware: DEFAULT_HARDWARE,
  };

  const decision = selectModelForOperation({
    operation: 'image_generation',
    models: TEST_MODELS,
    routing,
    excludeModelIds: ['local-procedural-visual'],
  });

  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedReason?.includes('Zero-Cost'));
});
