import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  ArtifactRecord,
  MediaFileRecord,
  ProjectRecord,
  ScriptArtifactPayload,
} from '../../src/shared/contracts';
import { buildSharedProjectContext, composeSceneContextNotes, deterministicSeedForProject } from '../../src/shared/projectContext';
import {
  describeVisualConsistencySupport,
  evaluateProviderCapabilities,
  getModelCapabilityProfile,
} from '../../src/shared/providerCapabilities';
import { validateGlobalStoryConsistency } from '../../src/shared/globalConsistencyValidator';
import { createInitialStages, approveStageAndAdvance } from '../../src/shared/workflowLogic';
import { getProviderCatalog } from '../providers/providerRegistry';
import { loadDb, resetDbCache, saveDb } from './storage';
import { createApiRouter } from '../routes/api';

function makeProject(id = 'proj_ctx_test'): ProjectRecord {
  const now = new Date().toISOString();
  return {
    id,
    title: 'Таємниця Обсерваторії',
    description: 'Науково-детективна історія',
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: now,
    settings: {
      defaultLanguage: 'Українська',
      defaultGenre: 'Містика',
      aspectRatio: '16:9',
      targetDurationMin: 2,
    },
    stages: createInitialStages(now),
  };
}

function makeRichScript(): ScriptArtifactPayload {
  return {
    idea: 'Таємниця старого телескопа',
    concept: 'Доктор Олена та асистент Марко знаходять зашифровані зоряні карти в старій обсерваторії.',
    genre: 'Містика',
    audience: 'Любителі детективів',
    language: 'Українська',
    narrativeStyle: 'Напружений атмосферний трилер',
    targetDurationMin: 2,
    structureNotes: 'Зав’язка — Розслідування — Розв’язка',
    storyBible: {
      atmosphere: 'Нічний туман і тьмяне світло ліхтарів',
      visualStyle: '35mm кіноплівка, холодний синьо-золотий контраст',
      lightingRules: 'Холодне місячне сяйво та теплі латунні лампи',
      cameraRules: 'Середні плани та повільний трекінг',
      characters: [
        {
          id: 'char_olena',
          name: 'Доктор Олена Вернер',
          role: 'Астрономка',
          visualDescription: 'Жінка 35 років з темним волоссям, зібраним у вузол',
          clothingAndFeatures: 'Довге темно-синє пальто, круглі окуляри, латунний ліхтар у руці',
        },
        {
          id: 'char_marko',
          name: 'Асистент Марко Коваль',
          role: 'Архівіст',
          visualDescription: 'Чоловік 28 років зі світлим волоссям',
          clothingAndFeatures: 'Коричневий твідовий піджак, шкіряна сумка через плече',
        },
      ],
      locations: [
        {
          id: 'loc_dome',
          name: 'Купол обсерваторії',
          visualCharacteristics: 'Старий латунний телескоп під розсувним куполом, пил у повітрі',
          timeOfDay: 'Північ',
          lightingAndWeather: 'Холодне місячне світло крізь туман',
        },
        {
          id: 'loc_archive',
          name: 'Підземний архів',
          visualCharacteristics: 'Високі дубові шафи зі скляними вітринами та зоряними мапами',
          timeOfDay: 'Глибока ніч',
          lightingAndWeather: 'Тепле світло настільної лампи на фоні глибоких тіней',
        },
      ],
    },
    scenes: [
      {
        id: 'sc_1',
        index: 1,
        title: 'Нічний вхід під купол обсерваторії',
        narration: 'Доктор Олена піднімається сходами під купол обсерваторії з латунним ліхтарем.',
        visualPrompt: 'Купол обсерваторії вночі, Доктор Олена Вернер у темно-синьому пальті тримає ліхтар біля телескопа',
        audioCue: 'Скрип металевих сходів і нічний вітер',
        estimatedDurationSec: 5,
        whatHappens: 'Олена відчиняє двері купола та оглядає телескоп',
        characterIds: ['char_olena'],
        locationId: 'loc_dome',
        timeAndLighting: 'Північ, холодне місячне світло',
        continuityFromPrev: 'Початок розслідування',
        continuityToNext: 'Олена помічає дивний журнал на столі',
      },
      {
        id: 'sc_2',
        index: 2,
        title: 'Зустріч з Марком у підземному архіві',
        narration: 'У підземному архіві Марко дістає запилену теку зі старими знімками.',
        visualPrompt: 'Підземний архів зі шафами, Асистент Марко Коваль у твідовому піджаку та Доктор Олена вивчають зоряну мапу',
        audioCue: 'Шелест старого паперу',
        estimatedDurationSec: 5,
        whatHappens: 'Олена і Марко звіряють координати на мапі',
        characterIds: ['char_olena', 'char_marko'],
        locationId: 'loc_archive',
        timeAndLighting: 'Глибока ніч, тепле світло лампи',
        continuityFromPrev: 'З журналом із купола Олена спускається в архів',
        continuityToNext: 'Координати ведуть назад до купола обсерваторії',
      },
      {
        id: 'sc_3',
        index: 3,
        title: 'Наведення телескопа під куполом',
        narration: 'Вони повертаються під купол обсерваторії, щоб перевірити знайдені координати.',
        visualPrompt: 'Купол обсерваторії, Доктор Олена Вернер і Асистент Марко Коваль наводять латунний телескоп у нічне небо',
        audioCue: 'Гудіння механізму купола',
        estimatedDurationSec: 5,
        whatHappens: 'Марко обертає шестерні телескопа, Олена дивиться в окуляр',
        characterIds: ['char_olena', 'char_marko'],
        locationId: 'loc_dome',
        timeAndLighting: 'Північ, холодне місячне світло',
        continuityFromPrev: 'Повернення з архіву з координатами',
        continuityToNext: 'Відкриття прихованої лінзи в телескопі',
      },
    ],
  };
}

test('Shared Project Context preserves recurring characters, locations, continuity, and backwards compatibility', () => {
  const project = makeProject();
  const richScript = makeRichScript();
  const now = new Date().toISOString();

  const artifacts: ArtifactRecord[] = [
    {
      artifactId: 'art_story',
      projectId: project.id,
      moduleId: 'story_lab',
      type: 'script',
      activeVersionId: 'ver_s1',
      approvedVersionId: 'ver_s1',
      updatedAt: now,
      versions: [
        {
          versionId: 'ver_s1',
          versionNumber: 1,
          label: 'Approved',
          createdAt: now,
          createdByMode: 'ai',
          status: 'approved',
          payload: richScript,
        },
      ],
    },
    {
      artifactId: 'art_vis',
      projectId: project.id,
      moduleId: 'visual_studio',
      type: 'visual_library',
      activeVersionId: 'ver_vis1',
      approvedVersionId: 'ver_vis1',
      updatedAt: now,
      versions: [
        {
          versionId: 'ver_vis1',
          versionNumber: 1,
          label: 'Approved Visual',
          createdAt: now,
          createdByMode: 'hybrid',
          status: 'approved',
          payload: {
            styleBible: richScript.storyBible!.visualStyle!,
            aspectRatio: '16:9',
            items: [
              {
                id: 'vis_sc1',
                sceneId: 'sc_1',
                sceneIndex: 1,
                description: 'Scene 1 image',
                referenceCharacterIds: ['char_olena'],
                referenceLocationId: 'loc_dome',
                consistencySeed: deterministicSeedForProject(project.id, 1),
                styleBible: richScript.storyBible!.visualStyle!,
                aspectRatio: '16:9',
                sourceType: 'generated_local',
                mediaFileId: 'med_v1',
                mediaUrl: '/api/media/med_v1',
                mimeType: 'image/png',
                durationSec: 5,
              },
            ],
          },
        },
      ],
    },
  ];

  const ctx = buildSharedProjectContext({ project, artifacts });
  assert.equal(ctx.characters.length, 2);
  assert.equal(ctx.locations.length, 2);
  assert.equal(ctx.scenes.length, 3);
  assert.equal(ctx.characters[0].referenceImageFileId, 'med_v1');
  assert.equal(ctx.locations[0].referenceImageFileId, 'med_v1');
  assert.equal(ctx.scenes[1].previousSceneId, 'sc_1');
  assert.equal(ctx.scenes[1].nextSceneId, 'sc_3');
  assert.equal(ctx.scenes[1].whoAppears.length, 2);
  assert.equal(ctx.scenes[2].whereItHappens?.id, 'loc_dome');

  const notes = composeSceneContextNotes(richScript.scenes[2], ctx);
  assert.ok(notes.directorPrompt.includes('Доктор Олена Вернер'));
  assert.ok(notes.directorPrompt.includes('Купол обсерваторії'));
  assert.equal(notes.referenceImageFileId, 'med_v1');
  assert.equal(notes.consistencySeed, deterministicSeedForProject(project.id, 3));

  // Legacy compatibility: script without storyBible still produces characters & locations
  const legacyScript: ScriptArtifactPayload = {
    ...richScript,
    storyBible: undefined,
    scenes: richScript.scenes.map((s) => ({
      id: s.id,
      index: s.index,
      title: s.title,
      narration: s.narration,
      visualPrompt: s.visualPrompt,
      audioCue: s.audioCue,
      estimatedDurationSec: s.estimatedDurationSec,
    })),
  };
  const legacyCtx = buildSharedProjectContext({
    project,
    artifacts: [
      {
        ...artifacts[0],
        versions: [{ ...artifacts[0].versions[0], payload: legacyScript }],
      },
    ],
  });
  assert.equal(legacyCtx.characters.length, 1);
  assert.equal(legacyCtx.locations.length, 3);
  assert.equal(legacyCtx.scenes.length, 3);
});

test('Provider Capability Matching declares limitations & alternatives accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-caps-'));
  process.env.CREATOR_OS_DATA_ROOT = tmpDir;
  resetDbCache();
  try {
    const { models } = getProviderCatalog();

    // 1. Capabilities attached to catalog models
    const wavProfile = getModelCapabilityProfile(models.find((m) => m.id === 'local-wav-synth')!);
    assert.equal(wavProfile.supportsIntelligibleSpeech, false);

    const piperProfile = getModelCapabilityProfile(models.find((m) => m.id === 'local-piper-tts')!);
    assert.equal(piperProfile.supportsIntelligibleSpeech, true);

    // 2. TTS capability evaluation for Ukrainian
    const ttsEval = evaluateProviderCapabilities(models, {
      operation: 'voice_tts',
      language: 'Українська',
      requireIntelligibleSpeech: true,
    });
    const kokoroBlocked = ttsEval.limitedOrBlockedModels.find((m) => m.modelId === 'local-kokoro-tts');
    const wavBlocked = ttsEval.limitedOrBlockedModels.find((m) => m.modelId === 'local-wav-synth');
    assert.ok(kokoroBlocked, 'Kokoro must be blocked for Ukrainian');
    assert.ok(wavBlocked, 'Tone WAV synth must be blocked when intelligible speech is required');
    assert.ok(ttsEval.capableModels.some((m) => m.modelId === 'local-piper-tts'));

    // 3. Visual consistency support honesty
    assert.equal(describeVisualConsistencySupport('local-procedural-visual').level, 'procedural_non_diffusion');
    assert.equal(describeVisualConsistencySupport('local-comfyui-flux').level, 'prompt_and_seed_only');
  } finally {
    resetDbCache();
    delete process.env.CREATOR_OS_DATA_ROOT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Global Story Consistency Validator validates all 7 rules and catches missing, out-of-order, mismatched & placeholder assets', () => {
  const project = makeProject();
  const script = makeRichScript();
  const now = new Date().toISOString();

  const mediaFiles: MediaFileRecord[] = [
    { id: 'v1', projectId: project.id, kind: 'image', filename: 'v1.png', mimeType: 'image/png', sizeBytes: 5000, url: '/api/media/v1', createdAt: now },
    { id: 'v2', projectId: project.id, kind: 'image', filename: 'v2.png', mimeType: 'image/png', sizeBytes: 5000, url: '/api/media/v2', createdAt: now },
    { id: 'v3', projectId: project.id, kind: 'image', filename: 'v3.png', mimeType: 'image/png', sizeBytes: 5000, url: '/api/media/v3', createdAt: now },
    { id: 'a1', projectId: project.id, kind: 'audio', filename: 'a1.wav', mimeType: 'audio/wav', sizeBytes: 12000, durationSec: 5, url: '/api/media/a1', createdAt: now },
    { id: 'a2', projectId: project.id, kind: 'audio', filename: 'a2.wav', mimeType: 'audio/wav', sizeBytes: 12000, durationSec: 5, url: '/api/media/a2', createdAt: now },
    { id: 'a3', projectId: project.id, kind: 'audio', filename: 'a3.wav', mimeType: 'audio/wav', sizeBytes: 12000, durationSec: 5, url: '/api/media/a3', createdAt: now },
  ];

  const baseArtifacts: ArtifactRecord[] = [
    {
      artifactId: 'art_story',
      projectId: project.id,
      moduleId: 'story_lab',
      type: 'script',
      activeVersionId: 'vs1',
      approvedVersionId: 'vs1',
      updatedAt: now,
      versions: [{ versionId: 'vs1', versionNumber: 1, label: 'v1', createdAt: now, createdByMode: 'ai', status: 'approved', payload: script }],
    },
    {
      artifactId: 'art_voice',
      projectId: project.id,
      moduleId: 'voice_studio',
      type: 'audio_voice',
      activeVersionId: 'vv1',
      approvedVersionId: 'vv1',
      updatedAt: now,
      versions: [{
        versionId: 'vv1', versionNumber: 1, label: 'v1', createdAt: now, createdByMode: 'ai', status: 'approved',
        payload: {
          voiceCatalogId: 'uk_UA-ukrainian_tts-medium',
          totalDurationSec: 15,
          segments: [
            { id: 's1', sceneId: 'sc_1', sceneIndex: 1, text: script.scenes[0].narration, voiceName: 'uk_UA', language: 'Українська', speed: 1, intonation: 'calm', style: 'doc', volume: 1, voiceoverEnabled: true, generationStatus: 'ready', mediaFileId: 'a1', mediaUrl: '/api/media/a1', durationSec: 5, providerUsed: 'Piper Local TTS', modelId: 'local-piper-tts' },
            { id: 's2', sceneId: 'sc_2', sceneIndex: 2, text: script.scenes[1].narration, voiceName: 'uk_UA', language: 'Українська', speed: 1, intonation: 'calm', style: 'doc', volume: 1, voiceoverEnabled: true, generationStatus: 'ready', mediaFileId: 'a2', mediaUrl: '/api/media/a2', durationSec: 5, providerUsed: 'Piper Local TTS', modelId: 'local-piper-tts' },
            { id: 's3', sceneId: 'sc_3', sceneIndex: 3, text: script.scenes[2].narration, voiceName: 'uk_UA', language: 'Українська', speed: 1, intonation: 'calm', style: 'doc', volume: 1, voiceoverEnabled: true, generationStatus: 'ready', mediaFileId: 'a3', mediaUrl: '/api/media/a3', durationSec: 5, providerUsed: 'Piper Local TTS', modelId: 'local-piper-tts' },
          ],
        },
      }],
    },
    {
      artifactId: 'art_vis',
      projectId: project.id,
      moduleId: 'visual_studio',
      type: 'visual_library',
      activeVersionId: 'vvis1',
      approvedVersionId: 'vvis1',
      updatedAt: now,
      versions: [{
        versionId: 'vvis1', versionNumber: 1, label: 'v1', createdAt: now, createdByMode: 'ai', status: 'approved',
        payload: {
          styleBible: script.storyBible!.visualStyle!,
          aspectRatio: '16:9',
          items: [
            { id: 'vi1', sceneId: 'sc_1', sceneIndex: 1, description: script.scenes[0].visualPrompt, directorPrompt: script.scenes[0].visualPrompt, referenceCharacterIds: ['char_olena'], referenceLocationId: 'loc_dome', styleBible: script.storyBible!.visualStyle!, aspectRatio: '16:9', sourceType: 'generated_ai', modelUsed: 'FLUX.1-schnell', mediaFileId: 'v1', mediaUrl: '/api/media/v1', mimeType: 'image/png', durationSec: 5 },
            { id: 'vi2', sceneId: 'sc_2', sceneIndex: 2, description: script.scenes[1].visualPrompt, directorPrompt: script.scenes[1].visualPrompt, referenceCharacterIds: ['char_olena', 'char_marko'], referenceLocationId: 'loc_archive', styleBible: script.storyBible!.visualStyle!, aspectRatio: '16:9', sourceType: 'generated_ai', modelUsed: 'FLUX.1-schnell', mediaFileId: 'v2', mediaUrl: '/api/media/v2', mimeType: 'image/png', durationSec: 5 },
            { id: 'vi3', sceneId: 'sc_3', sceneIndex: 3, description: script.scenes[2].visualPrompt, directorPrompt: script.scenes[2].visualPrompt, referenceCharacterIds: ['char_olena', 'char_marko'], referenceLocationId: 'loc_dome', styleBible: script.storyBible!.visualStyle!, aspectRatio: '16:9', sourceType: 'generated_ai', modelUsed: 'FLUX.1-schnell', mediaFileId: 'v3', mediaUrl: '/api/media/v3', mimeType: 'image/png', durationSec: 5 },
          ],
        },
      }],
    },
    {
      artifactId: 'art_prod',
      projectId: project.id,
      moduleId: 'ai_producer',
      type: 'final_video',
      activeVersionId: 'vp1',
      approvedVersionId: 'vp1',
      updatedAt: now,
      versions: [{
        versionId: 'vp1', versionNumber: 1, label: 'v1', createdAt: now, createdByMode: 'ai', status: 'approved',
        payload: {
          clips: [
            { id: 'c1', track: 'images', label: 'Сцена 1', mediaFileId: 'v1', startSec: 0, durationSec: 5, trimStartSec: 0, volume: 1, fadeInSec: 0.2, fadeOutSec: 0.2, sceneIndex: 1 },
            { id: 'c2', track: 'images', label: 'Сцена 2', mediaFileId: 'v2', startSec: 5, durationSec: 5, trimStartSec: 0, volume: 1, fadeInSec: 0.2, fadeOutSec: 0.2, sceneIndex: 2 },
            { id: 'c3', track: 'images', label: 'Сцена 3', mediaFileId: 'v3', startSec: 10, durationSec: 5, trimStartSec: 0, volume: 1, fadeInSec: 0.2, fadeOutSec: 0.2, sceneIndex: 3 },
          ],
          mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
          renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
        },
      }],
    },
  ];

  // Clean aligned project passes all 7 checks
  const cleanReport = validateGlobalStoryConsistency({
    project,
    artifacts: baseArtifacts,
    mediaFiles,
    mediaFileExistsOnDisk: () => ({ exists: true, sizeBytes: 5000 }),
  });
  assert.equal(cleanReport.checks.length, 7);
  assert.equal(cleanReport.overallStatus, 'Passed', `Expected Passed, got ${cleanReport.overallStatus}: ${cleanReport.warnings.join('; ')}`);
  assert.equal(cleanReport.hasBlockingErrors, false);

  // Out-of-order timeline + missing file + explicit placeholder triggers Failed + placeholderDetections
  const brokenArtifacts = JSON.parse(JSON.stringify(baseArtifacts)) as ArtifactRecord<any>[];
  brokenArtifacts[1].versions[0].payload.segments[0].modelId = 'local-wav-synth';
  brokenArtifacts[2].versions[0].payload.items[2].mediaFileId = 'missing_file';
  brokenArtifacts[3].versions[0].payload.clips = [
    { id: 'c2', track: 'images', label: 'Сцена 2', mediaFileId: 'v2', startSec: 0, durationSec: 5, trimStartSec: 0, volume: 1, fadeInSec: 0, fadeOutSec: 0, sceneIndex: 2 },
    { id: 'c1', track: 'images', label: 'Сцена 1', mediaFileId: 'v1', startSec: 7, durationSec: 5, trimStartSec: 0, volume: 1, fadeInSec: 0, fadeOutSec: 0, sceneIndex: 1 },
  ];

  const brokenReport = validateGlobalStoryConsistency({
    project,
    artifacts: brokenArtifacts,
    mediaFiles,
    mediaFileExistsOnDisk: (id) => ({ exists: id !== 'missing_file', sizeBytes: id === 'missing_file' ? 0 : 5000 }),
  });
  assert.equal(brokenReport.overallStatus, 'Failed');
  assert.equal(brokenReport.hasBlockingErrors, true);
  assert.ok(brokenReport.placeholderDetections.some((p) => p.includes('WAV')));
  assert.equal(brokenReport.checks.find((c) => c.id === 'scenes_visual_completeness')?.status, 'Failed');
  assert.equal(brokenReport.checks.find((c) => c.id === 'scene_order_alignment')?.status, 'Failed');
  assert.equal(brokenReport.checks.find((c) => c.id === 'timing_and_narrative_transitions')?.status, 'Warning');
});

test('HTTP routes expose /projects/:id/context, /consistency-check and block inconsistent render with HTTP 422', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-ctx-http-'));
  process.env.CREATOR_OS_DATA_ROOT = tmpDir;
  resetDbCache();

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', createApiRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  try {
    const project = makeProject('proj_http_ctx');
    const script = makeRichScript();
    const now = new Date().toISOString();
    project.stages = approveStageAndAdvance(project.stages, 'story_lab', 'art_story', 'vs1', now).stages;

    const db = loadDb();
    db.projects = [project];
    db.artifacts = [
      {
        artifactId: 'art_story',
        projectId: project.id,
        moduleId: 'story_lab',
        type: 'script',
        activeVersionId: 'vs1',
        approvedVersionId: 'vs1',
        updatedAt: now,
        versions: [{ versionId: 'vs1', versionNumber: 1, label: 'v1', createdAt: now, createdByMode: 'ai', status: 'approved', payload: script }],
      },
    ];
    saveDb(db);

    const ctxRes = await fetch(`${baseUrl}/projects/${project.id}/context`);
    assert.equal(ctxRes.status, 200);
    const ctxJson = (await ctxRes.json()) as {
      context: { characters: unknown[]; locations: unknown[] };
      consistency: { hasBlockingErrors: boolean };
      capabilities: { voice_tts: unknown; image_generation: unknown };
    };
    assert.equal(ctxJson.context.characters.length, 2);
    assert.equal(ctxJson.context.locations.length, 2);
    assert.equal(ctxJson.consistency.hasBlockingErrors, true);
    assert.ok(ctxJson.capabilities.voice_tts);
    assert.ok(ctxJson.capabilities.image_generation);

    const chkRes = await fetch(`${baseUrl}/projects/${project.id}/consistency-check`);
    assert.equal(chkRes.status, 200);
    const chkJson = (await chkRes.json()) as { report: { overallStatus: string } };
    assert.equal(chkJson.report.overallStatus, 'Failed');

    const renderRes = await fetch(`${baseUrl}/modules/ai-producer/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.id,
        clips: [],
        mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
        renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      }),
    });
    assert.equal(renderRes.status, 422);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetDbCache();
    delete process.env.CREATOR_OS_DATA_ROOT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
