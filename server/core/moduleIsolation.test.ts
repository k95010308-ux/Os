import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ArtifactRecord,
  MediaFileRecord,
  ProducerEditPlan,
  ProjectRecord,
  ProviderModelInfo,
  RoutingPreferences,
  ScriptArtifactPayload,
} from '../../src/shared/contracts';
import { validateModuleArtifactForApproval } from '../../src/shared/artifactValidation';
import { buildSharedProjectContext } from '../../src/shared/projectContext';
import { validateGlobalStoryConsistency } from '../../src/shared/globalConsistencyValidator';
import { createInitialStages } from '../../src/shared/workflowLogic';
import {
  createProviderTaskGateway,
  ImageGenerationProvider,
  SpeechToTextProvider,
  TextGenerationProvider,
  TextToSpeechProvider,
} from '../providers/providerAbstraction';
import { buildDeterministicVisualDirectorPrompts } from '../providers/localEndpointAdapter';

const WORKSPACE_ROOT = process.cwd();

function makeCatalogModels(): ProviderModelInfo[] {
  const base: Omit<
    ProviderModelInfo,
    'id' | 'name' | 'exactVersion' | 'providerId' | 'operations' | 'execution'
  > = {
    interfaces: ['TextGenerationProvider'],
    downloadableWeights: false,
    licence: 'Apache-2.0',
    commercialUseNote: 'OK',
    languages: ['Українська', 'English'],
    verifiedLanguages: ['uk', 'en'],
    languageNotes: 'Ukrainian & English supported',
    hardwareRequirements: 'CPU',
    memoryStorageRequirements: '1GB',
    minRamGb: 4,
    minVramGb: 0,
    minStorageGb: 1,
    qualitySpeedNotes: 'Test',
    tier: 'local',
    estimatedCostLabel: '0 $',
    limits: 'None',
    connectionRequirement: 'Test harness',
    configured: true,
    reachable: true,
    capable: true,
    available: true,
    healthStatus: 'ready',
  };

  return [
    {
      ...base,
      id: 'local-qwen-instruct',
      name: 'Custom Primary Text',
      exactVersion: 'custom-text-1.0',
      providerId: 'custom_primary_text',
      operations: ['story_generation', 'text_analysis', 'producer_planning', 'analytics_insights'],
      execution: 'local',
    },
    {
      ...base,
      id: 'local-deepseek-distill',
      name: 'Custom Backup Text',
      exactVersion: 'custom-text-backup-1.0',
      providerId: 'custom_backup_text',
      operations: ['story_generation', 'text_analysis', 'producer_planning', 'analytics_insights'],
      execution: 'local',
    },
    {
      ...base,
      id: 'local-piper-tts',
      name: 'Custom TTS',
      exactVersion: 'custom-tts-1.0',
      providerId: 'custom_tts',
      operations: ['voice_tts'],
      interfaces: ['TextToSpeechProvider'],
      execution: 'local',
    },
    {
      ...base,
      id: 'local-comfyui-flux',
      name: 'Custom Image',
      exactVersion: 'custom-image-1.0',
      providerId: 'custom_image',
      operations: ['image_generation'],
      interfaces: ['ImageGenerationProvider'],
      execution: 'local',
    },
    {
      ...base,
      id: 'local-faster-whisper',
      name: 'Custom STT',
      exactVersion: 'custom-stt-1.0',
      providerId: 'custom_stt',
      operations: ['speech_transcription'],
      interfaces: ['SpeechToTextProvider'],
      execution: 'local',
    },
  ];
}

function makeRoutingPrefs(): RoutingPreferences {
  return {
    mode: 'automatic',
    failoverEnabled: true,
    allowHostedFreeTier: false,
    paidApiOptIn: false,
    manualSelections: {},
    localEndpoints: {
      llmBackend: 'ollama',
      llmBaseUrl: 'http://127.0.0.1:11434',
      llmModelName: 'custom-text-1.0',
      ttsBackend: 'piper_http',
      ttsBaseUrl: 'http://127.0.0.1:5000',
      ttsVoiceId: 'uk_UA-test',
      imageBackend: 'comfyui',
      imageBaseUrl: 'http://127.0.0.1:8188',
      sttBackend: 'faster_whisper_http',
      sttBaseUrl: 'http://127.0.0.1:8000',
      audioBackend: 'local_synth',
      audioBaseUrl: '',
    },
    targetHardware: {
      os: 'linux',
      deviceClass: 'desktop_cpu',
      cpuCores: 4,
      ramGb: 16,
      gpuName: 'CPU only',
      vramGb: 0,
      freeStorageGb: 50,
    },
  };
}

test('Stage 1 Static Isolation: UI modules and API routes do not bypass abstraction or cross-import', () => {
  const modulesDir = path.join(WORKSPACE_ROOT, 'src', 'components', 'modules');
  const moduleFiles = fs.readdirSync(modulesDir).filter((f) => f.endsWith('.tsx'));
  assert.equal(moduleFiles.length, 10, `Expected 10 UI module files, found ${moduleFiles.length}`);

  const moduleBasenames = moduleFiles.map((f) => f.replace(/\.tsx$/, ''));
  for (const file of moduleFiles) {
    const content = fs.readFileSync(path.join(modulesDir, file), 'utf-8');
    const selfBase = file.replace(/\.tsx$/, '');
    for (const other of moduleBasenames) {
      if (other === selfBase) continue;
      assert.ok(
        !content.includes(`./${other}`) && !content.includes(`modules/${other}`),
        `UI module ${file} must not directly import sibling module ${other}`
      );
    }
    assert.ok(
      !content.includes('geminiAdapter') &&
        !content.includes('localEndpointAdapter') &&
        !content.includes('@google/genai'),
      `UI module ${file} must not couple directly to backend AI provider adapters or SDKs`
    );
  }

  const apiRouteSource = fs.readFileSync(path.join(WORKSPACE_ROOT, 'server', 'routes', 'api.ts'), 'utf-8');
  assert.ok(
    !apiRouteSource.includes("from '../providers/geminiAdapter'") &&
      !apiRouteSource.includes("from '../providers/localEndpointAdapter'"),
    'server/routes/api.ts must depend only on providerAbstraction, not concrete Gemini/local adapters'
  );
  assert.ok(
    apiRouteSource.includes("from '../providers/providerAbstraction'"),
    'server/routes/api.ts must import providerGateway from providerAbstraction'
  );
});

test('Section 10 #19: Internal Story Lab refactor preserves downstream module data contracts & global consistency', () => {
  const now = new Date().toISOString();
  const project: ProjectRecord = {
    id: 'proj_refactor_contract',
    title: 'Рефакторинг Story Lab',
    description: 'Перевірка стабільності контрактів',
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: now,
    settings: {
      defaultLanguage: 'Українська',
      defaultGenre: 'Документалістика',
      aspectRatio: '16:9',
      targetDurationMin: 2,
    },
    stages: createInitialStages(now),
  };

  // Simulated internally refactored Story Lab output (4 scenes with custom internal structureNotes)
  const refactoredScript: ScriptArtifactPayload = {
    idea: 'Історія маяка на скелі',
    concept: 'Оновлений движок Story Lab зберіг контракт сценарію для 4 послідовних сцен.',
    genre: 'Документалістика',
    audience: 'Широка аудиторія',
    language: 'Українська',
    narrativeStyle: 'Кінематографічний нарис',
    targetDurationMin: 2,
    structureNotes: '4-актна структура після внутрішнього рефакторингу Story Lab',
    storyBible: {
      atmosphere: 'Штормове море і промінь маяка',
      visualStyle: '35mm documentary grain, teal & amber',
      lightingRules: 'Холодні сутінки і теплий промінь ліхтаря',
      cameraRules: 'Wide establishing -> close-up transition',
      characters: [
        {
          id: 'char_keeper',
          name: 'Доглядач Іван',
          role: 'Охоронець маяка',
          visualDescription: 'Чоловік 55 років із сивою бородою',
          clothingAndFeatures: 'Жовтий штормовий дощовик',
        },
      ],
      locations: [
        {
          id: 'loc_lighthouse',
          name: 'Скелястий маяк',
          visualCharacteristics: 'Стара біла вежа над бурхливим морем',
          timeOfDay: 'Сутінки',
          lightingAndWeather: 'Мокрий вітер і бризки хвиль',
        },
      ],
    },
    scenes: [1, 2, 3, 4].map((idx) => ({
      id: `sc_ref_${idx}`,
      index: idx,
      title: `Сцена ${idx}: Робота маяка`,
      narration: `Текст диктора для сцени номер ${idx} про доглядача маяка.`,
      visualPrompt: `Lighthouse on cliff, keeper Ivan in yellow raincoat, scene ${idx}`,
      audioCue: 'Шум прибою',
      estimatedDurationSec: 4,
      whatHappens: `Дія сцени ${idx}`,
      characterIds: ['char_keeper'],
      locationId: 'loc_lighthouse',
      timeAndLighting: 'Сутінки',
    })),
  };

  const scriptVal = validateModuleArtifactForApproval({
    moduleId: 'story_lab',
    project,
    payload: refactoredScript,
    versionMeta: { createdByMode: 'ai', providerId: 'custom_provider', modelId: 'custom-v2', modelUsed: 'Custom V2' },
  });
  assert.equal(scriptVal.valid, true, `Refactored script contract failed: ${scriptVal.errors.join('; ')}`);

  const mediaFiles: MediaFileRecord[] = [1, 2, 3, 4].flatMap((idx) => [
    {
      id: `aud_${idx}`,
      projectId: project.id,
      kind: 'audio',
      filename: `aud_${idx}.wav`,
      mimeType: 'audio/wav',
      sizeBytes: 8000,
      durationSec: 4,
      url: `/api/media/aud_${idx}`,
      createdAt: now,
    },
    {
      id: `img_${idx}`,
      projectId: project.id,
      kind: 'image',
      filename: `img_${idx}.png`,
      mimeType: 'image/png',
      sizeBytes: 12000,
      url: `/api/media/img_${idx}`,
      createdAt: now,
    },
  ]);

  const storyArtifact: ArtifactRecord = {
    artifactId: 'art_story',
    projectId: project.id,
    moduleId: 'story_lab',
    type: 'script',
    activeVersionId: 'vs1',
    approvedVersionId: 'vs1',
    updatedAt: now,
    versions: [
      {
        versionId: 'vs1',
        versionNumber: 1,
        label: 'Refactored',
        createdAt: now,
        createdByMode: 'ai',
        status: 'approved',
        payload: refactoredScript,
      },
    ],
  };

  const ctx = buildSharedProjectContext({ project, artifacts: [storyArtifact] });
  assert.equal(ctx.scenes.length, 4);
  const director = buildDeterministicVisualDirectorPrompts({
    script: refactoredScript,
    styleBible: refactoredScript.storyBible!.visualStyle!,
    sharedContext: ctx,
  });
  assert.equal(director.items.length, 4);

  const downstreamArtifacts: ArtifactRecord[] = [
    storyArtifact,
    {
      artifactId: 'art_voice',
      projectId: project.id,
      moduleId: 'voice_studio',
      type: 'audio_voice',
      activeVersionId: 'vv1',
      approvedVersionId: 'vv1',
      updatedAt: now,
      versions: [
        {
          versionId: 'vv1',
          versionNumber: 1,
          label: 'Voice',
          createdAt: now,
          createdByMode: 'ai',
          status: 'approved',
          payload: {
            voiceCatalogId: 'uk_UA',
            totalDurationSec: 16,
            segments: refactoredScript.scenes.map((sc) => ({
              id: `seg_${sc.index}`,
              sceneId: sc.id,
              sceneIndex: sc.index,
              text: sc.narration,
              voiceName: 'uk_UA',
              language: 'Українська',
              speed: 1,
              intonation: 'calm',
              style: 'doc',
              volume: 1,
              voiceoverEnabled: true,
              generationStatus: 'ready',
              mediaFileId: `aud_${sc.index}`,
              mediaUrl: `/api/media/aud_${sc.index}`,
              durationSec: 4,
              providerUsed: 'Piper',
              modelId: 'local-piper-tts',
            })),
          },
        },
      ],
    },
    {
      artifactId: 'art_vis',
      projectId: project.id,
      moduleId: 'visual_studio',
      type: 'visual_library',
      activeVersionId: 'vvis1',
      approvedVersionId: 'vvis1',
      updatedAt: now,
      versions: [
        {
          versionId: 'vvis1',
          versionNumber: 1,
          label: 'Visual',
          createdAt: now,
          createdByMode: 'ai',
          status: 'approved',
          payload: {
            styleBible: refactoredScript.storyBible!.visualStyle!,
            aspectRatio: '16:9',
            items: director.items.map((d) => {
              const matchedScene = refactoredScript.scenes.find((s) => s.index === d.sceneIndex)!;
              return {
                id: `vis_${d.sceneIndex}`,
                sceneId: matchedScene.id,
                sceneIndex: d.sceneIndex,
                description: matchedScene.visualPrompt,
                directorPrompt: d.directorPrompt,
                referenceCharacterIds: d.referenceCharacterIds,
                referenceLocationId: d.referenceLocationId,
                styleBible: refactoredScript.storyBible!.visualStyle!,
                aspectRatio: '16:9',
                sourceType: 'generated_ai',
                modelUsed: 'FLUX',
                mediaFileId: `img_${d.sceneIndex}`,
                mediaUrl: `/api/media/img_${d.sceneIndex}`,
                mimeType: 'image/png',
                durationSec: 4,
              };
            }),
          },
        },
      ],
    },
    {
      artifactId: 'art_prod',
      projectId: project.id,
      moduleId: 'ai_producer',
      type: 'final_video',
      activeVersionId: 'vp1',
      approvedVersionId: 'vp1',
      updatedAt: now,
      versions: [
        {
          versionId: 'vp1',
          versionNumber: 1,
          label: 'Final',
          createdAt: now,
          createdByMode: 'ai',
          status: 'approved',
          payload: {
            clips: refactoredScript.scenes.map((sc, i) => ({
              id: `clip_${sc.index}`,
              track: 'images',
              label: sc.title,
              mediaFileId: `img_${sc.index}`,
              startSec: i * 4,
              durationSec: 4,
              trimStartSec: 0,
              volume: 1,
              fadeInSec: 0,
              fadeOutSec: 0,
              sceneIndex: sc.index,
            })),
            mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.6 },
            renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
          },
        },
      ],
    },
  ];

  const report = validateGlobalStoryConsistency({
    project,
    artifacts: downstreamArtifacts,
    mediaFiles,
    mediaFileExistsOnDisk: () => ({ exists: true, sizeBytes: 10000 }),
  });
  assert.equal(report.overallStatus, 'Passed', `Global consistency failed: ${report.warnings.join('; ')}`);
  assert.equal(report.hasBlockingErrors, false);
});

test('Section 10 #20: Plug-in compatible custom AI providers work through ProviderTaskGateway with automatic failover', async () => {
  const models = makeCatalogModels();
  const routing = makeRoutingPrefs();
  let primaryCalls = 0;
  let backupCalls = 0;

  const customScript = (label: string): ScriptArtifactPayload => ({
    idea: 'Custom provider idea',
    concept: `Concept from ${label} provider plugin`,
    genre: 'Sci-Fi',
    audience: 'General',
    language: 'Українська',
    narrativeStyle: 'Cinematic',
    targetDurationMin: 1,
    structureNotes: 'Three acts',
    scenes: [
      {
        id: 'c_sc1',
        index: 1,
        title: 'Opening',
        narration: 'Привіт з кастомного провайдера.',
        visualPrompt: 'Futuristic studio',
        audioCue: 'Hum',
        estimatedDurationSec: 5,
      },
    ],
  });

  const failingPrimaryText: TextGenerationProvider = {
    id: 'custom_primary_text',
    execution: 'local',
    supportsModel: (id) => id === 'local-qwen-instruct',
    generateStory: async () => {
      primaryCalls++;
      throw Object.assign(new Error('503 Custom Primary Overloaded'), { status: 503 });
    },
    rewriteScene: async ({ scene }) => ({ ...scene, title: 'Rewritten by primary' }),
    analyzeScript: async () => 'Primary analysis complete',
    generateMetadata: async () => ({
      variants: [{ id: 'v1', label: 'Primary', title: 'Custom Title', description: 'Desc' }],
      tags: ['custom'],
      hashtags: ['#custom'],
      keywords: ['custom'],
      category: 'Science',
      modelUsed: 'Custom Primary Text',
      modelVersion: 'custom-text-1.0',
    }),
    generateAnalyticsInsights: async () => ({
      recommendations: ['Keep shipping'],
      modelUsed: 'Custom Primary Text',
      modelVersion: 'custom-text-1.0',
    }),
    generateVisualDirectorPrompts: async ({ script }) => ({
      items: script.scenes.map((s) => ({
        sceneIndex: s.index,
        directorPrompt: `${s.visualPrompt}, 35mm`,
        charactersNote: 'Custom cast',
        locationNote: 'Custom location',
        atmosphereNote: 'Cinematic 35mm',
      })),
      summary: 'Custom Director',
      modelUsed: 'Custom Primary Text',
      modelVersion: 'custom-text-1.0',
    }),
    generateProducerEditPlan: async (): Promise<ProducerEditPlan> => ({
      generatedAt: new Date().toISOString(),
      reasoningModelUsed: 'Custom Primary Text',
      reasoningModelVersion: 'custom-text-1.0',
      overallPacing: 'Steady',
      storyMood: 'Atmospheric',
      audioMixStrategy: 'Voice -14 LUFS',
      subtitlesSynced: true,
      scenes: [],
    }),
  };

  const healthyBackupText: TextGenerationProvider = {
    ...failingPrimaryText,
    id: 'custom_backup_text',
    supportsModel: (id) => id === 'local-deepseek-distill',
    generateStory: async () => {
      backupCalls++;
      return customScript('BackupPlugin');
    },
  };

  const customTts: TextToSpeechProvider = {
    id: 'custom_tts',
    execution: 'local',
    supportsModel: (id) => id === 'local-piper-tts',
    synthesize: async () => ({
      buffer: Buffer.from('RIFF....WAVEcustom'),
      mimeType: 'audio/wav',
      providerLabel: 'Custom TTS Plugin',
      modelVersion: 'custom-tts-1.0',
    }),
  };

  const customImage: ImageGenerationProvider = {
    id: 'custom_image',
    execution: 'local',
    supportsModel: (id) => id === 'local-comfyui-flux',
    generateImage: async () => ({
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      mimeType: 'image/png',
      modelUsed: 'Custom Image Plugin',
      modelVersion: 'custom-image-1.0',
      seedUsed: 42,
    }),
  };

  const customStt: SpeechToTextProvider = {
    id: 'custom_stt',
    execution: 'local',
    supportsModel: (id) => id === 'local-faster-whisper',
    transcribe: async () => ({
      text: 'Розпізнаний текст із кастомного STT',
      modelUsed: 'Custom STT Plugin',
      modelVersion: 'custom-stt-1.0',
    }),
  };

  const gateway = createProviderTaskGateway({
    textProviders: [failingPrimaryText, healthyBackupText],
    ttsProviders: [customTts],
    imageProviders: [customImage],
    sttProviders: [customStt],
    getProbes: async () => [],
    probeEndpoints: async () => [],
    getRoutingPreferences: () => routing,
    getModelsCatalog: () => models,
    transientBackoffMs: 1,
  });

  // 1. Primary text fails (503) -> bounded transient retry (1) -> gateway automatically switches to backup custom plugin
  const storyRes = await gateway.generateStory({
    idea: 'Space lighthouse',
    genre: 'Sci-Fi',
    audience: 'General',
    language: 'Українська',
    narrativeStyle: 'Cinematic',
    targetDurationMin: 1,
  });
  assert.equal(primaryCalls, 2);
  assert.equal(backupCalls, 1);
  assert.equal(storyRes.modelId, 'local-deepseek-distill');
  assert.equal(storyRes.fallbackUsed, true);
  assert.equal(storyRes.attempts.length, 3);
  assert.equal(storyRes.attempts[0].ok, false);
  assert.equal(storyRes.attempts[1].ok, false);
  assert.equal(storyRes.attempts[2].ok, true);
  assert.ok(storyRes.payload.concept.includes('BackupPlugin'));

  // 2. Other operations through the custom plugins work identically
  const rewrite = await gateway.rewriteScene({
    scene: storyRes.payload.scenes[0],
    genre: 'Sci-Fi',
    language: 'Українська',
    instruction: 'Shorten',
  });
  assert.equal(rewrite.scene.title, 'Rewritten by primary');

  const meta = await gateway.generateMetadata({ script: storyRes.payload, language: 'Українська' });
  assert.equal(meta.result.variants[0].title, 'Custom Title');

  const director = await gateway.generateVisualDirectorPrompts({
    script: storyRes.payload,
    styleBible: '35mm',
  });
  assert.equal(director.summary, 'Custom Director');

  const editPlan = await gateway.generateProducerEditPlan({
    script: storyRes.payload,
    clips: [],
    subtitlesEnabled: false,
  });
  assert.equal(editPlan.overallPacing, 'Steady');

  const tts = await gateway.synthesizeSpeechWithModel({
    model: models[2],
    text: 'Тест',
    voiceName: 'custom',
    style: 'calm',
    speed: 1,
    localEndpoints: routing.localEndpoints,
  });
  assert.equal(tts.providerLabel, 'Custom TTS Plugin');

  const img = await gateway.generateDiffusionImageWithModel({
    model: models[3],
    prompt: 'Studio',
    styleBible: '35mm',
    aspectRatio: '16:9',
    localEndpoints: routing.localEndpoints,
  });
  assert.equal(img.modelUsed, 'Custom Image Plugin');
  assert.equal(img.seedUsed, 42);

  const stt = await gateway.transcribeAudioWithModel({
    model: models[4],
    buffer: Buffer.from('RIFF....WAVE'),
    filename: 'test.wav',
    mimeType: 'audio/wav',
    language: 'Українська',
    localEndpoints: routing.localEndpoints,
  });
  assert.equal(stt.modelUsed, 'Custom STT Plugin');
});
