import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ArtifactRecord,
  ProducerArtifactPayload,
  ProjectRecord,
  ScriptArtifactPayload,
  SubtitleArtifactPayload,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from '../../src/shared/contracts';
import {
  validateAiProducerRenderInputs,
  validateModuleArtifactForApproval,
} from '../../src/shared/artifactValidation';
import { validateGlobalStoryConsistency } from '../../src/shared/globalConsistencyValidator';
import { readJsonResponseSafely } from '../../src/shared/httpResponse';
import { parseProviderQuotaError } from '../../src/shared/quotaRetry';
import {
  getUnfinishedSegmentsForResume,
  syncVoiceSegmentsWithScript,
} from '../../src/shared/voiceBatchManager';
import { approveStageAndAdvance, createInitialStages, skipOptionalStage } from '../../src/shared/workflowLogic';
import { normalizeTtsAudioBuffer } from '../media/audioNormalizer';
import {
  generateAmbientAudioWav,
  generateProceduralScenePng,
  renderProjectVideo,
} from '../media/mediaProcessor';
import { runRealYouTubeAudit } from '../media/realAuditor';
import { parseGeminiJsonSafely } from '../providers/geminiAdapter';
import { validateImagePayloadBuffer } from '../providers/localEndpointAdapter';
import {
  getProviderRuntimeStates,
  resetProviderRuntimeStatesForTests,
  runWithProviderQuotaRetry,
} from '../providers/providerQueue';
import { checkMediaFileDiskStatus, validateModuleApprovalServerSide } from './artifactValidator';
import { deleteProjectPersistently } from './projectLifecycle';
import { loadDb, resetDbCache, saveDb } from './storage';
import {
  classifyDetailedErrorCategory,
  createJob,
  findActiveJob,
  getJobById,
  markJobResumed,
  updateJob,
} from './taskManager';

function createIsolatedRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-neg-edge-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  return dir;
}

function cleanupIsolatedRoot(dir: string): void {
  resetDbCache();
  delete process.env.CREATOR_OS_DATA_ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeTestProject(id: string, title = 'Negative Test Project'): ProjectRecord {
  const now = new Date().toISOString();
  return {
    id,
    title,
    description: 'Isolated test project for Section 10 edge cases',
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: now,
    settings: {
      defaultLanguage: 'uk',
      defaultGenre: 'Містика',
      aspectRatio: '16:9',
      targetDurationMin: 2,
    },
    stages: createInitialStages(now),
  };
}

function makeScriptPayload(): ScriptArtifactPayload {
  return {
    idea: 'Загублена обсерваторія',
    concept: 'Містична документальна історія про покинуту гірську обсерваторію.',
    genre: 'Містика',
    audience: 'Дорослі глядачі',
    language: 'uk',
    narrativeStyle: 'Спокійна таємнича оповідь',
    targetDurationMin: 1,
    structureNotes: 'Гачок -> Ескалація -> Фінал',
    scenes: [
      {
        id: 'scene_1',
        index: 1,
        title: 'Дорога крізь туман',
        narration: 'Стара кам’яна стежка вела вгору до зачиненого купола.',
        visualPrompt: 'Stone mountain path leading to foggy abandoned observatory dome at dawn',
        audioCue: 'wind and gravel footsteps',
        estimatedDurationSec: 4,
        voiceoverEnabled: true,
      },
      {
        id: 'scene_2',
        index: 2,
        title: 'Світло всередині купола',
        narration: 'У розбитому вікні раптово майнуло холодне синє світло.',
        visualPrompt: 'Abandoned observatory telescope room with cold blue lantern light in fog',
        audioCue: 'low atmospheric hum',
        estimatedDurationSec: 4,
        voiceoverEnabled: true,
      },
    ],
  };
}

async function seedApprovedStoryVoiceVisual(project: ProjectRecord): Promise<{
  project: ProjectRecord;
  script: ScriptArtifactPayload;
  voiceWav1: Awaited<ReturnType<typeof generateAmbientAudioWav>>;
  voiceWav2: Awaited<ReturnType<typeof generateAmbientAudioWav>>;
  img1: Awaited<ReturnType<typeof generateProceduralScenePng>>;
  img2: Awaited<ReturnType<typeof generateProceduralScenePng>>;
  voicePayload: VoiceArtifactPayload;
  visualPayload: VisualArtifactPayload;
}> {
  const now = new Date().toISOString();
  const script = makeScriptPayload();
  const db = loadDb();
  db.projects = [project];
  saveDb(db);

  const voiceWav1 = await generateAmbientAudioWav({
    projectId: project.id,
    preset: 'voice_tone',
    durationSec: 2,
    label: 'neg_voice_s1',
  });
  const voiceWav2 = await generateAmbientAudioWav({
    projectId: project.id,
    preset: 'voice_tone',
    durationSec: 2,
    label: 'neg_voice_s2',
  });
  const img1 = await generateProceduralScenePng({
    projectId: project.id,
    sceneIndex: 1,
    title: script.scenes[0].title,
    genre: script.genre,
    aspectRatio: '16:9',
  });
  const img2 = await generateProceduralScenePng({
    projectId: project.id,
    sceneIndex: 2,
    title: script.scenes[1].title,
    genre: script.genre,
    aspectRatio: '16:9',
  });

  const voicePayload: VoiceArtifactPayload = {
    voiceCatalogId: 'uk_UA',
    totalDurationSec: 4,
    segments: [
      {
        id: 'vseg_1',
        sceneId: 'scene_1',
        sceneIndex: 1,
        text: script.scenes[0].narration,
        voiceName: 'Charon',
        language: 'uk',
        speed: 1,
        intonation: 'calm',
        style: 'doc',
        volume: 1,
        voiceoverEnabled: true,
        generationStatus: 'ready',
        mediaFileId: voiceWav1.id,
        mediaUrl: voiceWav1.url,
        fileSizeBytes: voiceWav1.sizeBytes,
        durationSec: 2,
        providerUsed: 'Local FFmpeg WAV',
      },
      {
        id: 'vseg_2',
        sceneId: 'scene_2',
        sceneIndex: 2,
        text: script.scenes[1].narration,
        voiceName: 'Charon',
        language: 'uk',
        speed: 1,
        intonation: 'calm',
        style: 'doc',
        volume: 1,
        voiceoverEnabled: true,
        generationStatus: 'ready',
        mediaFileId: voiceWav2.id,
        mediaUrl: voiceWav2.url,
        fileSizeBytes: voiceWav2.sizeBytes,
        durationSec: 2,
        providerUsed: 'Local FFmpeg WAV',
      },
    ],
  };

  const visualPayload: VisualArtifactPayload = {
    styleBible: '35mm Nordic mist, teal shadows',
    aspectRatio: '16:9',
    items: [
      {
        id: 'vis_1',
        sceneId: 'scene_1',
        sceneIndex: 1,
        description: script.scenes[0].visualPrompt,
        styleBible: '35mm Nordic mist, teal shadows',
        aspectRatio: '16:9',
        sourceType: 'generated_local',
        mediaFileId: img1.id,
        mediaUrl: img1.url,
        mimeType: 'image/png',
        durationSec: 2,
      },
      {
        id: 'vis_2',
        sceneId: 'scene_2',
        sceneIndex: 2,
        description: script.scenes[1].visualPrompt,
        styleBible: '35mm Nordic mist, teal shadows',
        aspectRatio: '16:9',
        sourceType: 'generated_local',
        mediaFileId: img2.id,
        mediaUrl: img2.url,
        mimeType: 'image/png',
        durationSec: 2,
      },
    ],
  };

  project.stages = approveStageAndAdvance(project.stages, 'story_lab', 'art_story', 'ver_s1', now).stages;
  project.stages = approveStageAndAdvance(project.stages, 'voice_studio', 'art_voice', 'ver_v1', now).stages;
  project.stages = approveStageAndAdvance(project.stages, 'visual_studio', 'art_visual', 'ver_vis1', now).stages;

  const updatedDb = loadDb();
  updatedDb.projects = [project];
  updatedDb.artifacts.push(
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
          label: 'v1',
          createdAt: now,
          createdByMode: 'ai',
          status: 'approved',
          payload: script,
        },
      ],
    },
    {
      artifactId: 'art_voice',
      projectId: project.id,
      moduleId: 'voice_studio',
      type: 'audio_voice',
      activeVersionId: 'ver_v1',
      approvedVersionId: 'ver_v1',
      updatedAt: now,
      versions: [
        {
          versionId: 'ver_v1',
          versionNumber: 1,
          label: 'v1',
          createdAt: now,
          createdByMode: 'ai',
          status: 'approved',
          payload: voicePayload,
        },
      ],
    },
    {
      artifactId: 'art_visual',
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
          label: 'v1',
          createdAt: now,
          createdByMode: 'ai',
          status: 'approved',
          payload: visualPayload,
        },
      ],
    }
  );
  saveDb(updatedDb);

  return { project, script, voiceWav1, voiceWav2, img1, img2, voicePayload, visualPayload };
}

test('Section 10 #1 & #2: blocks unapproved or missing required artifact handoff with explicit missing items', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const project = makeTestProject('proj_neg_1_2');
    const db = loadDb();
    db.projects = [project];
    // Add unapproved draft Story Lab artifact only
    db.artifacts.push({
      artifactId: 'art_story_draft',
      projectId: project.id,
      moduleId: 'story_lab',
      type: 'script',
      activeVersionId: 'ver_draft',
      updatedAt: new Date().toISOString(),
      versions: [
        {
          versionId: 'ver_draft',
          versionNumber: 1,
          label: 'Draft',
          createdAt: new Date().toISOString(),
          createdByMode: 'ai',
          status: 'candidate',
          payload: makeScriptPayload(),
        },
      ],
    });
    saveDb(db);

    const voiceGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'voice_studio',
      payload: { voiceCatalogId: 'uk', totalDurationSec: 0, segments: [] },
    });
    assert.equal(voiceGate.valid, false);
    assert.ok(voiceGate.missingItems.includes('dependency_story_lab'));
    assert.ok(voiceGate.errors.some((e) => e.includes('Story Lab')));

    const producerGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'ai_producer',
      payload: {
        clips: [],
        mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
        renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      },
    });
    assert.equal(producerGate.valid, false);
    assert.ok(producerGate.missingItems.includes('dependency_voice_studio'));
    assert.ok(producerGate.missingItems.includes('dependency_visual_studio'));
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #3 & #4: disabled subtitles let Producer pass without blocking; enabled subtitles require valid cues', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const seeded = await seedApprovedStoryVoiceVisual(makeTestProject('proj_neg_3_4'));
    const now = new Date().toISOString();

    // Case 3: Subtitles disabled / skipped -> Producer unlocks and renders real MP4 without subtitles
    seeded.project.stages = skipOptionalStage(seeded.project.stages, 'subtitle_studio', now).stages;
    assert.equal(seeded.project.stages.subtitle_studio.status, 'Skipped');
    assert.equal(seeded.project.stages.ai_producer.status, 'Ready');

    const db = loadDb();
    db.projects = [seeded.project];
    saveDb(db);

    const clips: ProducerArtifactPayload['clips'] = [
      {
        id: 'c_img_1',
        track: 'images',
        label: 'Scene 1',
        mediaFileId: seeded.img1.id,
        mediaUrl: seeded.img1.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.1,
        fadeOutSec: 0.1,
        sceneIndex: 1,
      },
      {
        id: 'c_img_2',
        track: 'images',
        label: 'Scene 2',
        mediaFileId: seeded.img2.id,
        mediaUrl: seeded.img2.url,
        startSec: 2,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.1,
        fadeOutSec: 0.1,
        sceneIndex: 2,
      },
      {
        id: 'c_v_1',
        track: 'voice',
        label: 'Voice 1',
        mediaFileId: seeded.voiceWav1.id,
        mediaUrl: seeded.voiceWav1.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.05,
        fadeOutSec: 0.05,
        sceneIndex: 1,
      },
      {
        id: 'c_v_2',
        track: 'voice',
        label: 'Voice 2',
        mediaFileId: seeded.voiceWav2.id,
        mediaUrl: seeded.voiceWav2.url,
        startSec: 2,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.05,
        fadeOutSec: 0.05,
        sceneIndex: 2,
      },
    ];

    const renderRes = await renderProjectVideo({
      projectId: seeded.project.id,
      clips,
      mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
      renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      onProgress: () => undefined,
    });
    assert.equal(renderRes.probe.hasVideo, true);
    assert.equal(renderRes.probe.hasAudio, true);

    // Case 4: Subtitles enabled with invalid/empty cues -> blocked; valid cues -> approved
    const invalidSubPayload: SubtitleArtifactPayload = {
      enabled: true,
      cues: [],
      style: { fontFamily: 'Inter', fontSize: 28, textColor: '#fff', backgroundColor: '#000', position: 'bottom' },
      srtContent: '',
      vttContent: '',
    };
    const invalidSubCheck = await validateModuleApprovalServerSide({
      db: loadDb(),
      project: seeded.project,
      moduleId: 'subtitle_studio',
      payload: invalidSubPayload,
    });
    assert.equal(invalidSubCheck.valid, false);
    assert.ok(invalidSubCheck.missingItems.includes('cues'));

    const validSubPayload: SubtitleArtifactPayload = {
      enabled: true,
      cues: [
        { id: 'c1', index: 1, startSec: 0, endSec: 2, text: seeded.script.scenes[0].narration },
        { id: 'c2', index: 2, startSec: 2, endSec: 4, text: seeded.script.scenes[1].narration },
      ],
      style: { fontFamily: 'Inter', fontSize: 28, textColor: '#fff', backgroundColor: '#000', position: 'bottom' },
      srtContent: '1\n00:00:00,000 --> 00:00:02,000\nТест 1\n\n2\n00:00:02,000 --> 00:00:04,000\nТест 2\n',
      vttContent: 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nТест 1\n',
    };
    const validSubCheck = await validateModuleApprovalServerSide({
      db: loadDb(),
      project: seeded.project,
      moduleId: 'subtitle_studio',
      payload: validSubPayload,
    });
    assert.equal(validSubCheck.valid, true);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #5: provider 429 quota/rate-limit enforces bounded retry and cooldown without storming upstream', async () => {
  resetProviderRuntimeStatesForTests();
  try {
    let calls = 0;
    await assert.rejects(
      () =>
        runWithProviderQuotaRetry({
          providerId: 'google_gemini_optional',
          modelId: 'gemini-3.8-flash-lite-tts',
          maxRetries: 1,
          maxWaitInsideRequestMs: 100, // forces fast throw when server retryDelay is larger
          fn: async () => {
            calls += 1;
            throw new Error('429 RESOURCE_EXHAUSTED: Quota exceeded. Retry in 25s.');
          },
        }),
      /429 RESOURCE_EXHAUSTED/
    );
    assert.equal(calls, 1);

    // Second immediate call must fail fast from cooldown without invoking fn at all
    await assert.rejects(
      () =>
        runWithProviderQuotaRetry({
          providerId: 'google_gemini_optional',
          modelId: 'gemini-3.8-flash-lite-tts',
          maxRetries: 1,
          fn: async () => {
            calls += 1;
            return 'should-not-run';
          },
        }),
      /cooldown/
    );
    assert.equal(calls, 1);

    const state = getProviderRuntimeStates()['google_gemini_optional:gemini-3.8-flash-lite-tts'];
    assert.ok(state?.cooldownUntil);
    assert.equal(state?.consecutive429s, 1);

    const parsedQuota = parseProviderQuotaError('429 RESOURCE_EXHAUSTED retryDelay: "38s"');
    assert.equal(parsedQuota.isRateLimit, true);
    assert.equal(parsedQuota.retryAfterSec, 38);
  } finally {
    resetProviderRuntimeStatesForTests();
  }
});

test('Section 10 #6: unexpected HTML response where JSON, audio, or image is expected yields explicit content-type error', async () => {
  // 1. Client-side safe JSON parser
  const htmlResponse = new Response('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', {
    status: 502,
    headers: { 'content-type': 'text/html' },
  });
  const safeJson = await readJsonResponseSafely(htmlResponse);
  assert.equal(safeJson.ok, false);
  assert.equal(safeJson.data, null);
  assert.match(safeJson.parseError || '', /HTML замість JSON/);

  // 2. Gemini JSON parser
  assert.throws(
    () => parseGeminiJsonSafely('<!DOCTYPE html><html><body>Cloudflare Timeout</body></html>', 'Story Lab'),
    /UNEXPECTED_CONTENT_TYPE/
  );
  assert.equal(
    classifyDetailedErrorCategory(new Error('Story Lab: UNEXPECTED_CONTENT_TYPE — отримано HTML')),
    'unexpected_content_type'
  );

  // 3. TTS audio normalizer receiving HTML
  await assert.rejects(
    () =>
      normalizeTtsAudioBuffer({
        buffer: Buffer.from('<!DOCTYPE html><html><body>502</body></html>', 'utf-8'),
        mimeType: 'text/html',
        sourceLabel: 'Local TTS',
      }),
    /UNEXPECTED_CONTENT_TYPE/
  );

  // 4. Image payload validator receiving HTML
  assert.throws(
    () =>
      validateImagePayloadBuffer(
        Buffer.from('<html><body>ComfyUI Not Found</body></html>', 'utf-8'),
        'text/html',
        'ComfyUI'
      ),
    /UNEXPECTED_CONTENT_TYPE/
  );
});

test('Section 10 #7 & #8: transient provider failure marks job failed; server restart reconciles active job to recoverable/interrupted', () => {
  const tmpDir = createIsolatedRoot();
  try {
    const project = makeTestProject('proj_neg_7_8');
    const db = loadDb();
    db.projects = [project];
    saveDb(db);

    // #7: Transient network failure marks job failed, never completed
    const failedJob = createJob({
      projectId: project.id,
      moduleId: 'voice_studio',
      operation: 'TTS Scene 1',
      inputPayload: { sceneIndex: 1, text: 'Test' },
    });
    const updatedFailed = updateJob(failedJob.id, {
      status: 'failed',
      errorCategory: classifyDetailedErrorCategory(new Error('fetch failed ECONNREFUSED')) === 'network' ? 'provider' : 'internal',
      errorMessage: 'fetch failed ECONNREFUSED',
    });
    assert.equal(updatedFailed?.status, 'failed');
    assert.notEqual(updatedFailed?.status, 'completed');

    // #8: In-flight job with payload + legacy job without payload after simulated restart
    const resumableJob = createJob({
      projectId: project.id,
      moduleId: 'ai_producer',
      operation: 'FFmpeg Video Render',
      operationKey: 'video_render',
      resumable: true,
      inputPayload: { projectId: project.id, clips: [{ id: 'c1' }] },
    });
    updateJob(resumableJob.id, { status: 'running', progress: 42 });

    const legacyJob = createJob({
      projectId: project.id,
      moduleId: 'voice_studio',
      operation: 'Legacy TTS',
    });
    updateJob(legacyJob.id, { status: 'running', progress: 15 });

    // Simulate process restart by resetting in-memory DB cache and reloading from disk
    resetDbCache();
    loadDb();

    const recovered = getJobById(resumableJob.id);
    const interrupted = getJobById(legacyJob.id);
    assert.equal(recovered?.status, 'recoverable');
    assert.equal(recovered?.resumable, true);
    assert.equal(interrupted?.status, 'interrupted');
    assert.equal(interrupted?.resumable, false);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #9: retrying failed scene preserves completed scenes without duplicating ready audio', () => {
  const script = makeScriptPayload();
  const synced = syncVoiceSegmentsWithScript({
    scenes: script.scenes,
    existingSegments: [
      {
        id: 'vseg_scene_1',
        sceneId: 'scene_1',
        sceneIndex: 1,
        text: script.scenes[0].narration,
        voiceName: 'Charon',
        language: 'uk',
        speed: 1,
        intonation: 'calm',
        style: 'doc',
        volume: 1,
        voiceoverEnabled: true,
        generationStatus: 'ready',
        mediaFileId: 'med_ready_1',
        mediaUrl: '/api/media/med_ready_1.wav',
        fileSizeBytes: 12000,
        durationSec: 4,
        providerUsed: 'Gemini TTS',
      },
      {
        id: 'vseg_scene_2',
        sceneId: 'scene_2',
        sceneIndex: 2,
        text: script.scenes[1].narration,
        voiceName: 'Charon',
        language: 'uk',
        speed: 1,
        intonation: 'calm',
        style: 'doc',
        volume: 1,
        voiceoverEnabled: true,
        generationStatus: 'error',
        errorMessage: 'HTTP 429 cooldown',
        durationSec: 4,
        providerUsed: 'Gemini TTS',
      },
    ],
    voiceName: 'Charon',
    language: 'uk',
    speed: 1,
    intonation: 'calm',
    style: 'doc',
  });

  assert.equal(synced.length, 2);
  assert.equal(synced[0].generationStatus, 'ready');
  assert.equal(synced[0].mediaFileId, 'med_ready_1');
  assert.equal(synced[1].generationStatus, 'error');

  const retryQueue = getUnfinishedSegmentsForResume(synced, {
    isMediaAvailable: (id) => id === 'med_ready_1',
  });
  assert.deepEqual(
    retryQueue.map((s) => s.sceneIndex),
    [2]
  );
});

test('Section 10 #10 & #11: duplicate job idempotency blocks duplicate active tasks and disk reload preserves merged state', () => {
  const tmpDir = createIsolatedRoot();
  try {
    const project = makeTestProject('proj_neg_10_11');
    const db = loadDb();
    db.projects = [project];
    saveDb(db);

    const job1 = createJob({
      projectId: project.id,
      moduleId: 'ai_producer',
      operation: 'Render MP4',
      operationKey: 'video_render',
      idempotencyKey: `video_render:${project.id}`,
      inputPayload: { projectId: project.id },
    });
    const job2 = createJob({
      projectId: project.id,
      moduleId: 'ai_producer',
      operation: 'Render MP4 Duplicate',
      operationKey: 'video_render',
      idempotencyKey: `video_render:${project.id}`,
      inputPayload: { projectId: project.id },
    });
    assert.equal(job2.id, job1.id);
    assert.equal(findActiveJob(project.id, 'ai_producer', 'video_render')?.id, job1.id);

    // #11: Refresh consistency after persisting candidate artifact with combinedFileId
    const freshDb = loadDb();
    freshDb.artifacts.push({
      artifactId: 'art_voice_refresh',
      projectId: project.id,
      moduleId: 'voice_studio',
      type: 'audio_voice',
      activeVersionId: 'ver_r1',
      updatedAt: new Date().toISOString(),
      versions: [
        {
          versionId: 'ver_r1',
          versionNumber: 1,
          label: 'Candidate with merge',
          createdAt: new Date().toISOString(),
          createdByMode: 'ai',
          status: 'candidate',
          payload: {
            voiceCatalogId: 'Charon',
            totalDurationSec: 4,
            combinedMediaFileId: 'med_combined_1',
            combinedMediaUrl: '/api/media/med_combined_1.wav',
            segments: [],
          },
        },
      ],
    });
    saveDb(freshDb);

    resetDbCache();
    const reloaded = loadDb();
    const restoredArt = reloaded.artifacts.find((a) => a.artifactId === 'art_voice_refresh');
    const restoredPayload = restoredArt?.versions[0]?.payload as VoiceArtifactPayload;
    assert.equal(restoredPayload.combinedMediaFileId, 'med_combined_1');
    assert.equal(restoredPayload.combinedMediaUrl, '/api/media/med_combined_1.wav');
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #12: deleting a test project persists tombstone and prevents resurrection on reload/save', () => {
  const tmpDir = createIsolatedRoot();
  try {
    const keepProj = makeTestProject('proj_keep_safe', 'User Existing Project');
    const victimProj = makeTestProject('proj_delete_me', 'Disposable Test Project');
    const db = loadDb();
    db.projects = [keepProj, victimProj];
    saveDb(db);

    const delRes = deleteProjectPersistently('proj_delete_me');
    assert.equal(delRes?.deleted, true);
    assert.equal(delRes?.remainingProjectsCount, 1);

    resetDbCache();
    const afterReload = loadDb();
    assert.equal(afterReload.projects.some((p) => p.id === 'proj_delete_me'), false);
    assert.ok(afterReload.deletedProjectIds?.includes('proj_delete_me'));
    assert.equal(afterReload.projects.some((p) => p.id === 'proj_keep_safe'), true);

    // Even if a stale cache attempts to save deleted project back, saveDb tombstone strips it
    afterReload.projects.push(victimProj);
    saveDb(afterReload);
    resetDbCache();
    const afterForcedSave = loadDb();
    assert.equal(afterForcedSave.projects.some((p) => p.id === 'proj_delete_me'), false);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #13: corrupt audio and corrupt image inputs fail visibly with explicit errors', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    // 1. Corrupt audio buffer -> DECODING_ERROR
    await assert.rejects(
      () =>
        normalizeTtsAudioBuffer({
          buffer: Buffer.from('not-real-audio-data-just-garbage-bytes-1234567890'),
          mimeType: 'audio/wav',
          sourceLabel: 'CorruptAudio',
        }),
      /DECODING_ERROR/
    );

    // 2. Corrupt image buffer -> DECODING_ERROR
    assert.throws(
      () =>
        validateImagePayloadBuffer(
          Buffer.from('corrupt-image-bytes-no-png-jpeg-webp'),
          'image/png',
          'CorruptImage'
        ),
      /DECODING_ERROR/
    );

    // 3. Corrupt PNG written on disk -> rejected by server-side Visual Studio validation gate
    const seeded = await seedApprovedStoryVoiceVisual(makeTestProject('proj_neg_13'));
    const rec = loadDb().mediaFiles.find((m) => m.id === seeded.img1.id)!;
    fs.writeFileSync(path.join(tmpDir, 'media', rec.filename), Buffer.from('corrupt-png-bytes'));

    const gate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project: seeded.project,
      moduleId: 'visual_studio',
      payload: seeded.visualPayload,
    });
    assert.equal(gate.valid, false);
    assert.ok(gate.missingItems.includes('scene_1_image_header'));
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #14: final MP4 record existing in DB while missing physically fails audit and approval gate', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const seeded = await seedApprovedStoryVoiceVisual(makeTestProject('proj_neg_14'));
    const now = new Date().toISOString();

    const db = loadDb();
    db.mediaFiles.push({
      id: 'med_missing_final_mp4',
      projectId: seeded.project.id,
      kind: 'video',
      filename: 'med_missing_final_mp4.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 245000,
      url: '/api/media/med_missing_final_mp4.mp4',
      durationSec: 4,
      width: 1280,
      height: 720,
      createdAt: now,
    });
    const prodPayload: ProducerArtifactPayload = {
      clips: [
        {
          id: 'c1',
          track: 'images',
          label: 'Scene 1',
          mediaFileId: seeded.img1.id,
          mediaUrl: seeded.img1.url,
          startSec: 0,
          durationSec: 2,
          trimStartSec: 0,
          volume: 1,
          fadeInSec: 0,
          fadeOutSec: 0,
          sceneIndex: 1,
        },
      ],
      mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
      renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      renderedVideoFileId: 'med_missing_final_mp4',
      renderedVideoUrl: '/api/media/med_missing_final_mp4.mp4',
      renderedDurationSec: 4,
      renderedFileSizeBytes: 245000,
    };
    db.artifacts.push({
      artifactId: 'art_prod_missing_file',
      projectId: seeded.project.id,
      moduleId: 'ai_producer',
      type: 'final_video',
      activeVersionId: 'ver_p1',
      updatedAt: now,
      versions: [
        {
          versionId: 'ver_p1',
          versionNumber: 1,
          label: 'Missing MP4',
          createdAt: now,
          createdByMode: 'ai',
          status: 'candidate',
          payload: prodPayload,
        },
      ],
    });
    saveDb(db);

    const diskStatus = checkMediaFileDiskStatus(loadDb().mediaFiles, 'med_missing_final_mp4');
    assert.equal(diskStatus.exists, false);

    const producerGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project: seeded.project,
      moduleId: 'ai_producer',
      payload: prodPayload,
    });
    assert.equal(producerGate.valid, false);
    assert.ok(producerGate.missingItems.includes('renderedVideoFileId'));

    const auditReport = await runRealYouTubeAudit(seeded.project);
    const finalVideoCheck = auditReport.checks.find((c) => c.id === 'final_video_presence');
    assert.equal(finalVideoCheck?.status, 'Failed');
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #15: project with approved Story Lab but missing Voice & Visual outputs is blocked with exact missing inputs', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const now = new Date().toISOString();
    const project = makeTestProject('proj_neg_15');
    const script = makeScriptPayload();
    project.stages = approveStageAndAdvance(project.stages, 'story_lab', 'art_story_only', 'ver_s1', now).stages;

    const db = loadDb();
    db.projects = [project];
    db.artifacts = [
      {
        artifactId: 'art_story_only',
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
            label: 'v1',
            createdAt: now,
            createdByMode: 'ai',
            status: 'approved',
            payload: script,
          },
        ],
      },
    ];
    saveDb(db);

    const consistency = validateGlobalStoryConsistency({
      project,
      artifacts: loadDb().artifacts,
      mediaFiles: [],
      mediaFileExistsOnDisk: () => ({ exists: false, sizeBytes: 0 }),
    });
    assert.equal(consistency.hasBlockingErrors, true);
    assert.ok(consistency.checks.some((c) => c.id === 'scenes_visual_completeness' && c.status === 'Failed'));
    assert.ok(consistency.checks.some((c) => c.id === 'audio_scene_alignment' && c.status === 'Failed'));

    const producerApprovalGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'ai_producer',
      payload: {
        clips: [],
        mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
        renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      },
    });
    assert.equal(producerApprovalGate.valid, false);
    assert.ok(producerApprovalGate.missingItems.includes('voice_studio'));
    assert.ok(producerApprovalGate.missingItems.includes('visual_studio'));
    assert.ok(producerApprovalGate.missingItems.includes('dependency_voice_studio'));
    assert.ok(producerApprovalGate.missingItems.includes('dependency_visual_studio'));
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #16: invalid subtitle timestamps (negative start, inverted range, backwards order) are rejected with exact missingItems', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const seeded = await seedApprovedStoryVoiceVisual(makeTestProject('proj_neg_16'));
    const badTimingPayload: SubtitleArtifactPayload = {
      enabled: true,
      cues: [
        { id: 'c1', index: 1, startSec: -2, endSec: 1.5, text: 'Negative start' },
        { id: 'c2', index: 2, startSec: 5, endSec: 3, text: 'Inverted range' },
        { id: 'c3', index: 3, startSec: 2, endSec: 4, text: 'Backwards order' },
      ],
      style: {
        fontFamily: 'Inter',
        fontSize: 22,
        textColor: '#ffffff',
        backgroundColor: '#000000',
        position: 'bottom',
      },
      srtContent: '1\n00:00:00,000 --> 00:00:01,500\nNegative start\n',
      vttContent: 'WEBVTT\n',
    };

    const clientCheck = validateModuleArtifactForApproval({
      project: seeded.project,
      moduleId: 'subtitle_studio',
      payload: badTimingPayload,
      existingMediaFiles: loadDb().mediaFiles,
    });
    assert.equal(clientCheck.valid, false);
    assert.ok(clientCheck.missingItems.includes('cue_1_timing'));
    assert.ok(clientCheck.missingItems.includes('cue_2_timing'));
    assert.ok(clientCheck.missingItems.includes('cue_3_order'));

    const serverCheck = await validateModuleApprovalServerSide({
      db: loadDb(),
      project: seeded.project,
      moduleId: 'subtitle_studio',
      payload: badTimingPayload,
    });
    assert.equal(serverCheck.valid, false);
    assert.ok(serverCheck.missingItems.includes('cue_1_timing'));
    assert.ok(serverCheck.missingItems.includes('cue_2_timing'));
    assert.ok(serverCheck.missingItems.includes('cue_3_order'));
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #17: request timeout classification and active job deduplication prevent stuck/duplicate execution', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const project = makeTestProject('proj_neg_17');
    const db = loadDb();
    db.projects = [project];
    saveDb(db);

    const abortErr = new Error('The operation was aborted due to timeout (AbortError)');
    assert.equal(classifyDetailedErrorCategory(abortErr), 'timeout');

    const job1 = createJob({
      projectId: project.id,
      moduleId: 'ai_producer',
      operation: 'Render MP4',
      operationKey: 'video_render',
      idempotencyKey: `video_render:${project.id}`,
      inputPayload: { projectId: project.id, clips: [] },
    });
    const dupJob = createJob({
      projectId: project.id,
      moduleId: 'ai_producer',
      operation: 'Render MP4 Duplicate',
      operationKey: 'video_render',
      idempotencyKey: `video_render:${project.id}`,
      inputPayload: { projectId: project.id, clips: [] },
    });
    assert.equal(dupJob.id, job1.id);
    assert.equal(findActiveJob(project.id, 'ai_producer', 'video_render')?.id, job1.id);

    const failed = updateJob(job1.id, {
      status: 'failed',
      errorMessage: abortErr.message,
      errorCategory: 'provider',
    });
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.errorCategory, 'provider');
    assert.equal(findActiveJob(project.id, 'ai_producer', 'video_render'), null);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Section 10 #18: mid-job reload/restart marks resumable jobs recoverable and resumes without duplicating job records', () => {
  const tmpDir = createIsolatedRoot();
  try {
    const project = makeTestProject('proj_neg_18');
    const db = loadDb();
    db.projects = [project];
    saveDb(db);

    const job = createJob({
      projectId: project.id,
      moduleId: 'ai_producer',
      operation: 'Render MP4',
      operationKey: 'video_render',
      idempotencyKey: `video_render:${project.id}`,
      resumable: true,
      inputPayload: {
        projectId: project.id,
        clips: [],
        mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
        renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      },
    });
    updateJob(job.id, { status: 'processing', progress: 45, lastCompletedSceneIndex: 1 });

    // Simulate server restart by clearing in-memory cache and reloading from disk
    resetDbCache();
    const afterRestart = getJobById(job.id);
    assert.ok(afterRestart);
    assert.equal(afterRestart?.status, 'recoverable');
    assert.equal(afterRestart?.attempts, 1);

    const resumed = markJobResumed(job.id);
    assert.ok(resumed);
    assert.equal(resumed?.status, 'processing');
    assert.equal(resumed?.attempts, 2);
    assert.equal(loadDb().jobs.filter((j) => j.projectId === project.id).length, 1);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

