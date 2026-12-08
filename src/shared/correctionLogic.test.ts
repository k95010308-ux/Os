import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeControlledBackoffMs,
  extractRetryDelayMsFromMessage,
  isProviderInCooldown,
  parseProviderQuotaError,
} from './quotaRetry';
import {
  validateAiProducerRenderInputs,
  validateModuleArtifactForApproval,
} from './artifactValidation';
import { evaluateVisualScriptCorrespondence } from './visualCorrespondence';
import { selectModelForOperation } from './costRouter';
import {
  evaluateVoiceBatchCompleteness,
  getUnfinishedSegmentsForResume,
  syncVoiceSegmentsWithScript,
} from './voiceBatchManager';
import {
  classifyMediaRecoveryStatus,
  detectImageBufferSignature,
  detectWavBufferSignature,
} from './storageRecoveryLogic';
import { evaluateModelFeasibility } from './hardwareFeasibility';
import {
  ArtifactRecord,
  MediaFileRecord,
  ProducerArtifactPayload,
  ProviderModelInfo,
  RoutingPreferences,
  ScriptArtifactPayload,
  VisualArtifactPayload,
  VoiceArtifactPayload,
  VoiceSegment,
} from './contracts';

const baseScript: ScriptArtifactPayload = {
  idea: 'Dead village documentary',
  concept: 'An atmospheric exploration of an abandoned village in northern Ukraine.',
  genre: 'Documentary',
  audience: 'History lovers',
  language: 'uk',
  narrativeStyle: 'Atmospheric',
  targetDurationMin: 5,
  structureNotes: 'Three-act documentary progression.',
  scenes: [
    {
      id: 'sc_1',
      index: 1,
      title: 'Entry fog',
      narration: 'Morning mist settles over the empty crossroads.',
      visualPrompt: 'Abandoned cobblestone crossroads engulfed in thick morning mist, old wooden signpost',
      audioCue: 'wind',
      estimatedDurationSec: 12,
    },
    {
      id: 'sc_2',
      index: 2,
      title: 'Wooden church',
      narration: 'The old bell tower stands silent in the birch grove.',
      visualPrompt: 'Weathered wooden bell tower surrounded by silver birch trees under overcast sky',
      audioCue: 'birds',
      estimatedDurationSec: 14,
    },
  ],
};

function makeMedia(id: string, kind: MediaFileRecord['kind'], sizeBytes = 1024): MediaFileRecord {
  return {
    id,
    projectId: 'proj_1',
    kind,
    filename: `${id}.bin`,
    mimeType: 'application/octet-stream',
    sizeBytes,
    url: `/media/${id}.bin`,
    createdAt: new Date().toISOString(),
  };
}

test('AUD-007: parses HTTP 429 RetryInfo retryDelay and computes bounded exponential backoff', () => {
  const err = new Error(
    'Got status: 429 RESOURCE_EXHAUSTED. {"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. Please retry in 34.482099015s.","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"34s"}]}}'
  );
  const parsed = parseProviderQuotaError(err);
  assert.equal(parsed.isRateLimit, true);
  assert.equal(parsed.isNonRetryableConfigOrAuth, false);
  assert.equal(parsed.retryAfterSec, 34);
  assert.equal(parseProviderQuotaError(new Error('429 RESOURCE_EXHAUSTED retryDelay: "28s"')).retryAfterSec, 28);
  assert.equal(extractRetryDelayMsFromMessage('Retry-After: 12'), 12000);

  const b1 = computeControlledBackoffMs({ attempt: 1, baseDelayMs: 1000, jitterRatio: 0 });
  const b3 = computeControlledBackoffMs({ attempt: 3, baseDelayMs: 1000, jitterRatio: 0 });
  assert.equal(b1, 1000);
  assert.equal(b3, 4000);
  assert.equal(isProviderInCooldown(new Date(Date.now() + 10_000).toISOString()), true);
  assert.equal(isProviderInCooldown(new Date(Date.now() - 10_000).toISOString()), false);
});

test('AUD-009: rejects partial 1/2 voice narration and preserves completed scene on sync/resume', () => {
  const segments: VoiceSegment[] = [
    {
      id: 'v1',
      sceneId: 'sc_1',
      sceneIndex: 1,
      text: baseScript.scenes[0].narration,
      voiceName: 'uk-ostap',
      language: 'uk',
      speed: 1,
      intonation: 'calm',
      style: 'doc',
      volume: 1,
      voiceoverEnabled: true,
      generationStatus: 'ready',
      mediaFileId: 'med_1',
      mediaUrl: '/media/med_1.wav',
      fileSizeBytes: 2048,
      durationSec: 12,
      providerUsed: 'Piper',
    },
    {
      id: 'v2',
      sceneId: 'sc_2',
      sceneIndex: 2,
      text: baseScript.scenes[1].narration,
      voiceName: 'uk-ostap',
      language: 'uk',
      speed: 1,
      intonation: 'calm',
      style: 'doc',
      volume: 1,
      voiceoverEnabled: true,
      generationStatus: 'pending',
      durationSec: 14,
      providerUsed: 'Очікує озвучення',
    },
  ];

  const synced = syncVoiceSegmentsWithScript({
    scenes: baseScript.scenes,
    existingSegments: segments,
    voiceName: 'uk-ostap',
    language: 'uk',
    speed: 1,
    intonation: 'calm',
    style: 'doc',
  });
  assert.equal(synced[0].generationStatus, 'ready');
  assert.equal(synced[1].generationStatus, 'pending');

  const resumeQueue = getUnfinishedSegmentsForResume(synced);
  assert.equal(resumeQueue.length, 1);
  assert.equal(resumeQueue[0].sceneIndex, 2);

  const summary = evaluateVoiceBatchCompleteness(synced);
  assert.equal(summary.isComplete, false);
  assert.deepEqual(summary.missingSceneIndices, [2]);

  const gate = validateModuleArtifactForApproval({
    moduleId: 'voice_studio',
    payload: {
      segments: synced,
      totalDurationSec: 12,
      voiceCatalogId: 'uk-ostap',
    } as VoiceArtifactPayload,
    existingMediaFiles: [makeMedia('med_1', 'audio', 2048)],
  });
  assert.equal(gate.valid, false);
  assert.ok(gate.missingItems.includes('scene_2'));
});

test('Artifact Validation Gate accepts complete Voice Studio and AI Producer only with real disk assets', () => {
  const fullSegments: VoiceSegment[] = [
    {
      id: 'v1',
      sceneId: 'sc_1',
      sceneIndex: 1,
      text: baseScript.scenes[0].narration,
      voiceName: 'uk-ostap',
      language: 'uk',
      speed: 1,
      intonation: 'calm',
      style: 'doc',
      volume: 1,
      voiceoverEnabled: true,
      generationStatus: 'ready',
      mediaFileId: 'med_1',
      mediaUrl: '/media/med_1.wav',
      fileSizeBytes: 2048,
      durationSec: 12,
      providerUsed: 'Piper',
    },
    {
      id: 'v2',
      sceneId: 'sc_2',
      sceneIndex: 2,
      text: baseScript.scenes[1].narration,
      voiceName: 'uk-ostap',
      language: 'uk',
      speed: 1,
      intonation: 'calm',
      style: 'doc',
      volume: 1,
      voiceoverEnabled: true,
      generationStatus: 'ready',
      mediaFileId: 'med_2',
      mediaUrl: '/media/med_2.wav',
      fileSizeBytes: 2048,
      durationSec: 14,
      providerUsed: 'Piper',
    },
  ];

  const validVoice = validateModuleArtifactForApproval({
    moduleId: 'voice_studio',
    payload: { segments: fullSegments, totalDurationSec: 26, voiceCatalogId: 'uk-ostap' } as VoiceArtifactPayload,
    existingMediaFiles: [makeMedia('med_1', 'audio'), makeMedia('med_2', 'audio')],
    mediaFileExistsOnDisk: () => ({ exists: true, sizeBytes: 2048 }),
  });
  assert.equal(validVoice.valid, true);

  // Missing physical disk file blocks approval
  const missingDiskVoice = validateModuleArtifactForApproval({
    moduleId: 'voice_studio',
    payload: { segments: fullSegments, totalDurationSec: 26, voiceCatalogId: 'uk-ostap' } as VoiceArtifactPayload,
    existingMediaFiles: [makeMedia('med_1', 'audio'), makeMedia('med_2', 'audio')],
    mediaFileExistsOnDisk: (id) => ({ exists: id === 'med_1', sizeBytes: id === 'med_1' ? 2048 : 0 }),
  });
  assert.equal(missingDiskVoice.valid, false);
});

test('Visual correspondence evaluator catches empty Scene #1 description and low overlap', () => {
  const visualPayload: VisualArtifactPayload = {
    styleBible: 'Nordic film grain, muted palette',
    aspectRatio: '16:9',
    items: [
      {
        id: 'vis_1',
        sceneId: 'sc_1',
        sceneIndex: 1,
        description: '',
        styleBible: 'Nordic film grain, muted palette',
        aspectRatio: '16:9',
        sourceType: 'generated_local',
        mediaFileId: 'img_1',
        mediaUrl: '/media/img_1.png',
        mimeType: 'image/png',
        durationSec: 12,
      },
      {
        id: 'vis_2',
        sceneId: 'sc_2',
        sceneIndex: 2,
        description: 'Weathered wooden bell tower surrounded by silver birch trees under overcast sky',
        styleBible: 'Nordic film grain, muted palette',
        aspectRatio: '16:9',
        sourceType: 'generated_ai',
        mediaFileId: 'img_2',
        mediaUrl: '/media/img_2.png',
        mimeType: 'image/png',
        durationSec: 14,
      },
    ],
  };

  const report = evaluateVisualScriptCorrespondence({ script: baseScript, items: visualPayload.items });
  assert.equal(report.hasBlockingErrors, true);
  assert.equal(report.sceneReports[0].status, 'mismatch');
  assert.equal(report.sceneReports[1].status, 'aligned');
});

test('Zero-Cost Router blocks silent downgrade to tone-wav placeholder when local neural TTS is offline and hosted is disabled', () => {
  const models: ProviderModelInfo[] = [
    {
      id: 'local-piper-tts',
      name: 'Piper TTS',
      exactVersion: '2023.11',
      providerId: 'local-endpoints',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider'],
      execution: 'local',
      downloadableWeights: true,
      licence: 'MIT',
      commercialUseNote: 'Free',
      languages: ['uk', 'en'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'OK',
      hardwareRequirements: 'CPU',
      memoryStorageRequirements: '100MB',
      minRamGb: 2,
      minVramGb: 0,
      minStorageGb: 1,
      qualitySpeedNotes: 'Fast',
      tier: 'local',
      estimatedCostLabel: '$0',
      limits: 'Local',
      connectionRequirement: 'HTTP',
      available: false,
      healthStatus: 'offline',
    },
    {
      id: 'local-wav-synth',
      name: 'Local WAV Synth (Tone)',
      exactVersion: '1.0',
      providerId: 'local-ffmpeg-engine',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider'],
      execution: 'local',
      downloadableWeights: false,
      licence: 'Internal',
      commercialUseNote: 'Free',
      languages: ['timing'],
      verifiedLanguages: ['timing'],
      languageNotes: 'Tone placeholder only',
      hardwareRequirements: 'CPU',
      memoryStorageRequirements: '0',
      minRamGb: 1,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Timing only',
      tier: 'local',
      estimatedCostLabel: '$0',
      limits: 'None',
      connectionRequirement: 'Local',
      available: true,
      healthStatus: 'ready',
    },
    {
      id: 'gemini-tts-flash',
      name: 'Gemini TTS',
      exactVersion: '2.5',
      providerId: 'gemini-hosted-free',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider'],
      execution: 'hosted_optional',
      downloadableWeights: false,
      licence: 'Free tier',
      commercialUseNote: 'Free',
      languages: ['uk', 'en'],
      verifiedLanguages: ['uk', 'en'],
      languageNotes: 'OK',
      hardwareRequirements: 'Cloud',
      memoryStorageRequirements: '0',
      minRamGb: 0,
      minVramGb: 0,
      minStorageGb: 0,
      qualitySpeedNotes: 'Neural',
      tier: 'free',
      estimatedCostLabel: '$0',
      limits: 'Quota',
      connectionRequirement: 'Internet',
      available: true,
      healthStatus: 'ready',
    },
  ];

  const routing: RoutingPreferences = {
    mode: 'automatic',
    failoverEnabled: true,
    allowHostedFreeTier: false,
    paidApiOptIn: false,
    manualSelections: {},
    localEndpoints: {
      llmBackend: 'ollama',
      llmBaseUrl: 'http://127.0.0.1:11434',
      llmModelName: 'qwen2.5:7b-instruct',
      ttsBackend: 'piper_http',
      ttsBaseUrl: 'http://127.0.0.1:5000',
      ttsVoiceId: 'uk_UA',
      imageBackend: 'comfyui',
      imageBaseUrl: 'http://127.0.0.1:8188',
      sttBackend: 'faster_whisper_http',
      sttBaseUrl: 'http://127.0.0.1:9000',
      audioBackend: 'ace_step_http',
      audioBaseUrl: 'http://127.0.0.1:8000',
    },
    targetHardware: {
      os: 'linux',
      deviceClass: 'cloud_ide',
      cpuCores: 4,
      ramGb: 8,
      gpuName: 'None',
      vramGb: 0,
      freeStorageGb: 10,
    },
  };

  // Should NOT silently downgrade to tone placeholder when allowPlaceholderFallback is false
  const strictRes = selectModelForOperation({ operation: 'voice_tts', models, routing });
  assert.equal(strictRes.allowed, false);

  // Explicit placeholder allowance (e.g. manual timing test) works and flags fallbackType
  const placeholderRes = selectModelForOperation({
    operation: 'voice_tts',
    models,
    routing,
    allowPlaceholderFallback: true,
  });
  assert.equal(placeholderRes.allowed, true);
  assert.equal(placeholderRes.fallbackType, 'local_placeholder');
});

test('Storage recovery logic validates image/WAV signatures and classifies missing/corrupted/recoverable files', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual(detectImageBufferSignature(pngBytes), { valid: true, format: 'png' });
  assert.equal(detectImageBufferSignature(new Uint8Array([0x00, 0x01, 0x02, 0x03])).valid, false);

  const wavBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
  ]);
  assert.deepEqual(detectWavBufferSignature(wavBytes), { valid: true });
  assert.equal(detectWavBufferSignature(new Uint8Array([0x00, 0x00, 0x00])).valid, false);

  const audioMedia = makeMedia('med_aud_1', 'audio', 4096);
  const videoMedia = makeMedia('med_vid_1', 'video', 102400);

  const okRes = classifyMediaRecoveryStatus({
    media: audioMedia,
    existsOnDisk: true,
    readable: true,
    integrityOk: true,
    pathConfigValid: true,
    projectExists: true,
  });
  assert.equal(okRes.classification, 'ok');

  const corruptedRes = classifyMediaRecoveryStatus({
    media: videoMedia,
    existsOnDisk: true,
    readable: true,
    integrityOk: false,
    integrityError: 'moov atom not found',
    pathConfigValid: true,
    projectExists: true,
  });
  assert.equal(corruptedRes.classification, 'corrupted_file');

  const recoverableRes = classifyMediaRecoveryStatus({
    media: audioMedia,
    existsOnDisk: false,
    readable: false,
    integrityOk: false,
    pathConfigValid: true,
    recoverySourcePath: '/backups/med_aud_1.bin',
    projectExists: true,
  });
  assert.equal(recoverableRes.classification, 'recoverable');

  const regeneratableRes = classifyMediaRecoveryStatus({
    media: audioMedia,
    existsOnDisk: false,
    readable: false,
    integrityOk: false,
    pathConfigValid: true,
    projectExists: true,
    referenceContext: {
      linkedModules: ['voice_studio'],
      linkedArtifactIds: ['art_voice'],
      linkedVersionIds: ['v1'],
      sceneIndices: [1],
      hasApprovedStoryScript: true,
    },
  });
  assert.equal(regeneratableRes.classification, 'missing_regeneratable');

  const invalidRefRes = classifyMediaRecoveryStatus({
    media: { ...audioMedia, url: '' },
    existsOnDisk: false,
    readable: false,
    integrityOk: false,
    pathConfigValid: true,
    projectExists: false,
  });
  assert.equal(invalidRefRes.classification, 'invalid_reference');
});

test('Voice batch completeness and resume queue honor isMediaAvailable disk checks', () => {
  const readySegments: VoiceSegment[] = [
    {
      id: 'v1',
      sceneId: 'sc_1',
      sceneIndex: 1,
      text: baseScript.scenes[0].narration,
      voiceName: 'uk-ostap',
      language: 'uk',
      speed: 1,
      intonation: 'calm',
      style: 'doc',
      volume: 1,
      voiceoverEnabled: true,
      generationStatus: 'ready',
      mediaFileId: 'med_1',
      mediaUrl: '/media/med_1.wav',
      fileSizeBytes: 2048,
      durationSec: 12,
      providerUsed: 'Piper',
    },
    {
      id: 'v2',
      sceneId: 'sc_2',
      sceneIndex: 2,
      text: baseScript.scenes[1].narration,
      voiceName: 'uk-ostap',
      language: 'uk',
      speed: 1,
      intonation: 'calm',
      style: 'doc',
      volume: 1,
      voiceoverEnabled: true,
      generationStatus: 'ready',
      mediaFileId: 'med_2',
      mediaUrl: '/media/med_2.wav',
      fileSizeBytes: 2048,
      durationSec: 14,
      providerUsed: 'Piper',
    },
  ];

  const summaryMissingDisk = evaluateVoiceBatchCompleteness(readySegments, {
    isMediaAvailable: (id) => id === 'med_1',
  });
  assert.equal(summaryMissingDisk.isComplete, false);
  assert.equal(summaryMissingDisk.readyCount, 1);
  assert.deepEqual(summaryMissingDisk.missingSceneIndices, [2]);

  const resumeQueue = getUnfinishedSegmentsForResume(readySegments, {
    isMediaAvailable: (id) => id === 'med_1',
  });
  assert.deepEqual(
    resumeQueue.map((s) => s.sceneIndex),
    [2]
  );
});

test('AI Producer pre-render gate rejects empty timeline or missing disk assets and passes when complete on disk', () => {
  const emptyRes = validateAiProducerRenderInputs({
    clips: [],
    existingMediaFiles: [],
    mediaFileExistsOnDisk: () => ({ exists: false, sizeBytes: 0 }),
  });
  assert.equal(emptyRes.valid, false);

  const voiceArtifact: ArtifactRecord = {
    artifactId: 'art_v',
    projectId: 'proj_1',
    moduleId: 'voice_studio',
    type: 'audio_voice',
    activeVersionId: 'v1',
    updatedAt: new Date().toISOString(),
    versions: [
      {
        versionId: 'v1',
        versionNumber: 1,
        label: 'v1',
        createdAt: new Date().toISOString(),
        createdByMode: 'ai',
        status: 'approved',
        payload: {
          voiceCatalogId: 'uk-ostap',
          totalDurationSec: 12,
          segments: [
            {
              id: 'v1',
              sceneId: 'sc_1',
              sceneIndex: 1,
              text: 'Narration one',
              voiceName: 'uk-ostap',
              language: 'uk',
              speed: 1,
              intonation: 'calm',
              style: 'doc',
              volume: 1,
              voiceoverEnabled: true,
              generationStatus: 'ready',
              mediaFileId: 'med_v1',
              mediaUrl: '/media/med_v1.wav',
              fileSizeBytes: 2048,
              durationSec: 12,
              providerUsed: 'Piper',
            },
          ],
        } as VoiceArtifactPayload,
      },
    ],
  };

  const clips: ProducerArtifactPayload['clips'] = [
    {
      id: 'c_vis_1',
      track: 'images',
      label: 'Scene 1',
      mediaFileId: 'med_img1',
      startSec: 0,
      durationSec: 12,
      trimStartSec: 0,
      volume: 1,
      fadeInSec: 0,
      fadeOutSec: 0,
      sceneIndex: 1,
    },
    {
      id: 'c_aud_1',
      track: 'voice',
      label: 'Voice 1',
      mediaFileId: 'med_v1',
      startSec: 0,
      durationSec: 12,
      trimStartSec: 0,
      volume: 1,
      fadeInSec: 0,
      fadeOutSec: 0,
      sceneIndex: 1,
    },
  ];

  const missingDiskRes = validateAiProducerRenderInputs({
    clips,
    existingMediaFiles: [makeMedia('med_img1', 'image', 4096), makeMedia('med_v1', 'audio', 2048)],
    mediaFileExistsOnDisk: (id) => ({
      exists: id === 'med_v1',
      sizeBytes: id === 'med_v1' ? 2048 : 0,
    }),
    projectArtifacts: [voiceArtifact],
  });
  assert.equal(missingDiskRes.valid, false);
  assert.ok(missingDiskRes.errors.some((e) => e.includes('med_img1')));

  const validRes = validateAiProducerRenderInputs({
    clips,
    existingMediaFiles: [makeMedia('med_img1', 'image', 4096), makeMedia('med_v1', 'audio', 2048)],
    mediaFileExistsOnDisk: () => ({ exists: true, sizeBytes: 4096 }),
    projectArtifacts: [voiceArtifact],
  });
  assert.equal(validRes.valid, true);
});

test('Visual correspondence evaluator checks 4 dimensions and flags cross-scene continuity warnings', () => {
  const items: VisualArtifactPayload['items'] = [
    {
      id: 'vis_1',
      sceneId: 'sc_1',
      sceneIndex: 1,
      description: 'Abandoned cobblestone crossroads engulfed in thick morning mist, old wooden signpost',
      styleBible: 'Nordic film grain',
      aspectRatio: '16:9',
      sourceType: 'generated_ai',
      mediaFileId: 'img_1',
      mediaUrl: '/media/img_1.png',
      mimeType: 'image/png',
      durationSec: 12,
    },
    {
      id: 'vis_2',
      sceneId: 'sc_2',
      sceneIndex: 2,
      description: 'Weathered wooden bell tower surrounded by silver birch trees under overcast sky',
      styleBible: '',
      aspectRatio: '9:16',
      sourceType: 'generated_ai',
      mediaFileId: 'img_2',
      mediaUrl: '/media/img_2.png',
      mimeType: 'image/png',
      durationSec: 14,
    },
  ];

  const report = evaluateVisualScriptCorrespondence({ script: baseScript, items });
  assert.equal(report.hasBlockingErrors, false);
  assert.equal(report.sceneReports[0].dimensions.location, 'matched');
  assert.equal(report.sceneReports[0].dimensions.atmosphere, 'matched');
  assert.equal(report.sceneReports[0].dimensions.charactersOrSubjects, 'matched');
  assert.equal(report.sceneReports[0].dimensions.eventsAndAction, 'matched');
  assert.ok(report.continuityWarnings.some((w) => w.includes('aspect ratio')));
  assert.ok(report.continuityWarnings.some((w) => w.includes('styleBible')));
});

test('Hardware feasibility reports min-vs-recommended RAM/VRAM and CPU alternative without paid GPUs', () => {
  const heavyImageModel: ProviderModelInfo = {
    id: 'local-sdxl-flux',
    name: 'Local FLUX/SDXL',
    exactVersion: '1.0',
    providerId: 'local-endpoints',
    operations: ['image_generation'],
    interfaces: ['ImageGenerationProvider'],
    execution: 'local',
    downloadableWeights: true,
    licence: 'Apache-2.0',
    commercialUseNote: 'Free',
    languages: ['en'],
    verifiedLanguages: ['en'],
    languageNotes: 'Prompt',
    hardwareRequirements: 'GPU 8GB+',
    memoryStorageRequirements: '12GB',
    minRamGb: 8,
    recommendedRamGb: 16,
    minVramGb: 6,
    recommendedVramGb: 12,
    minStorageGb: 10,
    quantizedAlternative: 'SDXL Turbo Q4',
    cpuAlternativeId: 'local-procedural-canvas',
    qualitySpeedNotes: 'High',
    tier: 'local',
    estimatedCostLabel: '$0',
    limits: 'Local',
    connectionRequirement: 'HTTP',
    available: true,
    healthStatus: 'ready',
  };

  const minOnlyRes = evaluateModelFeasibility(heavyImageModel, {
    os: 'linux',
    deviceClass: 'desktop_gpu',
    cpuCores: 8,
    ramGb: 12,
    gpuName: 'RTX 3060',
    vramGb: 6,
    freeStorageGb: 40,
  });
  assert.equal(minOnlyRes.verdict, 'can_run');
  assert.equal(minOnlyRes.meetsRecommended, false);
  assert.equal(minOnlyRes.cpuAlternativeId, 'local-procedural-canvas');
  assert.ok(minOnlyRes.recommendation?.includes('16 GB RAM'));

  const recRes = evaluateModelFeasibility(heavyImageModel, {
    os: 'linux',
    deviceClass: 'desktop_gpu',
    cpuCores: 12,
    ramGb: 32,
    gpuName: 'RTX 3090',
    vramGb: 24,
    freeStorageGb: 80,
  });
  assert.equal(recRes.verdict, 'can_run');
  assert.equal(recRes.meetsRecommended, true);
  assert.equal(recRes.recommendation, undefined);
});
