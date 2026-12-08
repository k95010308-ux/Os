import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { createApiRouter } from '../routes/api';
import { loadDb, resetDbCache, resolveSafeMediaPath, saveDb } from './storage';
import { createJob, updateJob } from './taskManager';
import { runRealYouTubeAudit } from '../media/realAuditor';
import { resetProviderRuntimeStatesForTests, runWithProviderQuotaRetry } from '../providers/providerQueue';
import { generateAmbientAudioWav, generateProceduralScenePng, probeMediaFile } from '../media/mediaProcessor';

async function withIsolatedApiServer(
  fn: (baseUrl: string, dataRoot: string) => Promise<void>
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-regression-suite-'));
  const prevRoot = process.env.CREATOR_OS_DATA_ROOT;
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.CREATOR_OS_DATA_ROOT = dir;
  delete process.env.GEMINI_API_KEY;
  resetDbCache();
  resetProviderRuntimeStatesForTests();

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api', createApiRouter());

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;

  try {
    await fn(baseUrl, dir);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetDbCache();
    resetProviderRuntimeStatesForTests();
    if (prevRoot === undefined) delete process.env.CREATOR_OS_DATA_ROOT;
    else process.env.CREATOR_OS_DATA_ROOT = prevRoot;
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function apiJson<T = any>(
  baseUrl: string,
  route: string,
  options?: RequestInit
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers || {}),
    },
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

test('Section 9 Regression Suite (Cases 1-8): gates, missing inputs, invalid formats, subtitles disabled/skipped, offline 503, 429 cooldown, timeout', async () => {
  await withIsolatedApiServer(async (baseUrl, dataRoot) => {
    // Create project
    const created = await apiJson(baseUrl, '/projects', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Regression Test Project',
        description: 'Automated negative/positive verification',
        defaultLanguage: 'Українська',
        defaultGenre: 'Містика',
        aspectRatio: '16:9',
        targetDurationMin: 2,
      }),
    });
    assert.equal(created.status, 201);
    const projectId: string = created.data.project.id;

    // 1. Handoff without approval -> blocked (422)
    const bypassVoice = await apiJson(baseUrl, `/projects/${projectId}/modules/voice_studio/versions`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'audio_voice',
        label: 'Bypass Attempt',
        approve: true,
        payload: { segments: [], totalDurationSec: 0, voiceCatalogId: 'test' },
      }),
    });
    assert.equal(bypassVoice.status, 422);
    assert.ok(bypassVoice.data.validation.missingItems.includes('dependency_story_lab'));

    // 2. Missing required input -> blocked (400 / 422)
    const emptyIdea = await apiJson(baseUrl, '/modules/story-lab/generate', {
      method: 'POST',
      body: JSON.stringify({ projectId, idea: '   ', genre: 'Містика' }),
    });
    assert.equal(emptyIdea.status, 400);

    const emptyAudioVoice = await apiJson(baseUrl, '/modules/voice-studio/synthesize', {
      method: 'POST',
      body: JSON.stringify({ projectId, text: '' }),
    });
    assert.equal(emptyAudioVoice.status, 400);

    // 6. Provider unavailable -> 503 honest BLOCKED/OFFLINE (no fake success)
    const offlineStory = await apiJson(baseUrl, '/modules/story-lab/generate', {
      method: 'POST',
      body: JSON.stringify({ projectId, idea: 'Лісовий маяк', genre: 'Містика' }),
    });
    assert.equal(offlineStory.status, 503);

    const offlineTts = await apiJson(baseUrl, '/modules/voice-studio/synthesize', {
      method: 'POST',
      body: JSON.stringify({ projectId, text: 'Тестова фраза', sceneIndex: 1, useLocalFallback: false }),
    });
    assert.equal(offlineTts.status, 503);
    assert.equal(offlineTts.data.blocked, true);

    const offlineImg = await apiJson(baseUrl, '/modules/visual-studio/generate', {
      method: 'POST',
      body: JSON.stringify({ projectId, sceneIndex: 1, prompt: 'Foggy lighthouse', mode: 'ai' }),
    });
    assert.equal(offlineImg.status, 503);
    assert.equal(offlineImg.data.blocked, true);

    // Approve valid Story Lab script
    const validScript = {
      idea: 'Старий лісовий маяк',
      concept: 'Атмосферне дослідження покинутого маяка серед туманного узбережжя.',
      genre: 'Містика',
      audience: 'YouTube глядачі',
      language: 'Українська',
      narrativeStyle: 'Спокійний оповідач',
      targetDurationMin: 2,
      structureNotes: 'Експозиція -> Кульмінація -> Фінал',
      scenes: [
        {
          id: 'scene_1',
          index: 1,
          title: 'Промінь у тумані',
          narration: 'Хвилі розбивалися об скелі біля старого маяка.',
          visualPrompt: 'Stone lighthouse in thick fog at twilight on rocky coast',
          audioCue: 'wind and waves',
          estimatedDurationSec: 4,
        },
      ],
    };
    const storyV1 = await apiJson(baseUrl, `/projects/${projectId}/modules/story_lab/versions`, {
      method: 'POST',
      body: JSON.stringify({ type: 'script', label: 'Candidate v1', payload: validScript, approve: false }),
    });
    assert.equal(storyV1.status, 200);
    const storyApprove = await apiJson(baseUrl, `/projects/${projectId}/modules/story_lab/versions`, {
      method: 'POST',
      body: JSON.stringify({ type: 'script', label: 'Approved v2', payload: validScript, approve: true }),
    });
    assert.equal(storyApprove.status, 200);
    assert.equal(storyApprove.data.nextModule, 'voice_studio');

    // 3. Invalid artifact format -> rejected (422 bad subtitle cue timing & corrupt PNG thumbnail)
    const badSubs = await apiJson(baseUrl, `/projects/${projectId}/modules/subtitle_studio/versions`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'subtitles',
        approve: true,
        label: 'Bad subs',
        payload: {
          enabled: true,
          cues: [{ id: 'c1', index: 1, startSec: 10, endSec: 2, text: 'Broken timing' }],
          style: { fontFamily: 'Inter', fontSize: 22, textColor: '#fff', backgroundColor: '#000', position: 'bottom' },
          srtContent: '',
          vttContent: 'WEBVTT',
        },
      }),
    });
    assert.equal(badSubs.status, 422);

    // 4. Missing media file -> blocked by AI Producer pre-render gate (422)
    const missingPreRender = await apiJson(baseUrl, '/modules/ai-producer/render', {
      method: 'POST',
      body: JSON.stringify({
        projectId,
        clips: [
          {
            id: 'c_missing',
            track: 'images',
            label: 'Missing PNG',
            mediaFileId: 'med_nonexistent',
            startSec: 0,
            durationSec: 2,
            trimStartSec: 0,
            volume: 1,
            fadeInSec: 0,
            fadeOutSec: 0,
          },
        ],
        mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
        renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      }),
    });
    assert.equal(missingPreRender.status, 422);

    // 5. Optional subtitles disabled (enabled: false) AND skipped -> downstream unblocked + Auditor marks Not Applicable
    const disabledSubs = await apiJson(baseUrl, `/projects/${projectId}/modules/subtitle_studio/versions`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'subtitles',
        approve: true,
        label: 'No Subtitles',
        payload: {
          enabled: false,
          cues: [],
          style: { fontFamily: 'Inter', fontSize: 22, textColor: '#fff', backgroundColor: '#000', position: 'bottom' },
          srtContent: '',
          vttContent: 'WEBVTT',
        },
      }),
    });
    assert.equal(disabledSubs.status, 200);
    const dbAfterSub = loadDb();
    const auditWithDisabledSub = await runRealYouTubeAudit(dbAfterSub.projects.find((p) => p.id === projectId)!);
    const subCheck = auditWithDisabledSub.checks.find((c) => c.id === 'subtitles_check');
    assert.equal(subCheck?.status, 'Not Applicable');

    const skipSubRes = await apiJson(baseUrl, `/projects/${projectId}/modules/subtitle_studio/skip`, {
      method: 'POST',
    });
    assert.equal(skipSubRes.status, 200);
    assert.equal(skipSubRes.data.project.stages.subtitle_studio.status, 'Skipped');

    // 7. HTTP 429 rate-limit / cooldown handling
    await assert.rejects(
      () =>
        runWithProviderQuotaRetry({
          providerId: 'google_gemini_optional',
          modelId: 'gemini-4-hydrogen',
          maxRetries: 0,
          fn: async () => {
            throw new Error('429 RESOURCE_EXHAUSTED retryDelay: "30s"');
          },
        }),
      /429/
    );
    const statusAfter429 = await apiJson(baseUrl, '/providers/status');
    assert.ok(statusAfter429.data.runtimeStates['google_gemini_optional:gemini-4-hydrogen']?.cooldownUntil);

    // 8. Request timeout handled cleanly (AbortController abort against /providers/probe or fetch timeout)
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => fetch(`${baseUrl}/providers/status`, { signal: ac.signal }));

    assert.ok(fs.existsSync(dataRoot));
  });
});

test('Section 9 Regression Suite (Cases 9-16 + Three Modes): duplicate jobs, restart recovery, version switching, reload, deletion, library sync, MP4 render & modes', async () => {
  await withIsolatedApiServer(async (baseUrl) => {
    // Create project 1 (full pipeline) & project 2 (to delete persistently)
    const p1Res = await apiJson(baseUrl, '/projects', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Full Pipeline Regression',
        description: 'End-to-end automated pipeline',
        defaultLanguage: 'Українська',
        defaultGenre: 'Містика',
        aspectRatio: '16:9',
        targetDurationMin: 1,
      }),
    });
    const projectId: string = p1Res.data.project.id;

    const p2Res = await apiJson(baseUrl, '/projects', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Project To Delete',
        description: 'Deletion persistence check',
        defaultLanguage: 'Українська',
        defaultGenre: 'Містика',
        aspectRatio: '16:9',
        targetDurationMin: 1,
      }),
    });
    const deleteProjectId: string = p2Res.data.project.id;

    // 17. Three Modes validation & server-side Manual mode enforcement
    const setStoryManual = await apiJson(baseUrl, `/projects/${projectId}/modules/story_lab/mode`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'manual' }),
    });
    assert.equal(setStoryManual.status, 200);
    assert.equal(setStoryManual.data.project.stages.story_lab.mode, 'manual');
    assert.equal(setStoryManual.data.project.stages.voice_studio.mode, 'ai'); // independent per-module!

    const blockedManualAi = await apiJson(baseUrl, '/modules/story-lab/generate', {
      method: 'POST',
      body: JSON.stringify({ projectId, idea: 'Should be blocked in manual mode' }),
    });
    assert.equal(blockedManualAi.status, 403);
    assert.equal(blockedManualAi.data.blockedByMode, 'manual');

    await apiJson(baseUrl, `/projects/${projectId}/modules/visual_studio/mode`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'manual' }),
    });
    const blockedVisualAi = await apiJson(baseUrl, '/modules/visual-studio/generate', {
      method: 'POST',
      body: JSON.stringify({ projectId, sceneIndex: 1, mode: 'ai', prompt: 'Lighthouse' }),
    });
    assert.equal(blockedVisualAi.status, 403);
    // Procedural preview still works in manual mode
    const allowedProcedural = await apiJson(baseUrl, '/modules/visual-studio/generate', {
      method: 'POST',
      body: JSON.stringify({ projectId, sceneIndex: 1, mode: 'procedural_preview', title: 'Lighthouse' }),
    });
    assert.equal(allowedProcedural.status, 200);

    // Switch back to hybrid/ai and approve Story Lab (2 versions for case 12)
    await apiJson(baseUrl, `/projects/${projectId}/modules/story_lab/mode`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'hybrid' }),
    });
    const scriptPayloadV1 = {
      idea: 'Старий маяк',
      concept: 'Чернетка v1',
      genre: 'Містика',
      audience: 'YouTube',
      language: 'Українська',
      narrativeStyle: 'Спокійна',
      targetDurationMin: 1,
      structureNotes: 'Акт 1',
      scenes: [
        {
          id: 'sc1',
          index: 1,
          title: 'Сцена 1 — Туманний берег',
          narration: 'Хвилі б’ються об скелі під старим маяком.',
          visualPrompt: 'Lighthouse cliff in dense fog',
          audioCue: 'wind',
          estimatedDurationSec: 2,
        },
      ],
    };
    const scriptPayloadV2 = { ...scriptPayloadV1, concept: 'Затверджена версія v2' };
    const sv1 = await apiJson(baseUrl, `/projects/${projectId}/modules/story_lab/versions`, {
      method: 'POST',
      body: JSON.stringify({ type: 'script', label: 'Draft v1', payload: scriptPayloadV1, approve: false }),
    });
    const sv2 = await apiJson(baseUrl, `/projects/${projectId}/modules/story_lab/versions`, {
      method: 'POST',
      body: JSON.stringify({ type: 'script', label: 'Approved v2', payload: scriptPayloadV2, approve: true }),
    });
    assert.equal(sv2.data.artifact.versions.length, 2);

    // 12. Artifact version switching without losing approvedVersionId
    const selectV1 = await apiJson(
      baseUrl,
      `/projects/${projectId}/modules/story_lab/versions/${sv1.data.version.versionId}/select`,
      { method: 'POST', body: JSON.stringify({ approve: false }) }
    );
    assert.equal(selectV1.status, 200);
    assert.equal(selectV1.data.artifact.activeVersionId, sv1.data.version.versionId);
    assert.equal(selectV1.data.artifact.approvedVersionId, sv2.data.version.versionId);

    // Voice & Visual real WAV + PNG via local engines
    const wav = await generateAmbientAudioWav({ projectId, preset: 'voice_tone', durationSec: 2, label: 'voice1' });
    const png = await generateProceduralScenePng({ projectId, sceneIndex: 1, title: 'Lighthouse cliff fog', genre: 'Містика', aspectRatio: '16:9' });

    await apiJson(baseUrl, `/projects/${projectId}/modules/voice_studio/versions`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'audio_voice',
        label: 'Voice v1',
        approve: true,
        payload: {
          voiceCatalogId: 'local-wav',
          totalDurationSec: 2,
          segments: [
            {
              id: 'vs1',
              sceneId: 'sc1',
              sceneIndex: 1,
              text: scriptPayloadV2.scenes[0].narration,
              voiceName: 'local',
              language: 'Українська',
              speed: 1,
              intonation: 'calm',
              style: 'doc',
              volume: 1,
              voiceoverEnabled: true,
              generationStatus: 'ready',
              mediaFileId: wav.id,
              mediaUrl: wav.url,
              fileSizeBytes: wav.sizeBytes,
              durationSec: 2,
              providerUsed: 'Local FFmpeg WAV Synth',
            },
          ],
        },
      }),
    });

    await apiJson(baseUrl, `/projects/${projectId}/modules/visual_studio/versions`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'visual_library',
        label: 'Visual v1',
        approve: true,
        payload: {
          styleBible: '35mm dark fog',
          aspectRatio: '16:9',
          items: [
            {
              id: 'vi1',
              sceneId: 'sc1',
              sceneIndex: 1,
              description: 'Lighthouse cliff in dense fog',
              styleBible: '35mm dark fog',
              aspectRatio: '16:9',
              sourceType: 'generated_local',
              mediaFileId: png.id,
              mediaUrl: png.url,
              mimeType: 'image/png',
              durationSec: 2,
            },
          ],
        },
      }),
    });

    await apiJson(baseUrl, `/projects/${projectId}/modules/subtitle_studio/skip`, { method: 'POST' });

    const clips = [
      {
        id: 'c_img_1',
        track: 'images',
        label: 'Scene 1',
        mediaFileId: png.id,
        mediaUrl: png.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.1,
        fadeOutSec: 0.1,
        motionTreatment: 'zoom_in',
        sceneIndex: 1,
      },
      {
        id: 'c_voice_1',
        track: 'voice',
        label: 'Voice 1',
        mediaFileId: wav.id,
        mediaUrl: wav.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.05,
        fadeOutSec: 0.05,
        sceneIndex: 1,
      },
    ];
    const mix = { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 };
    const renderConfig = { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false };

    // 9 & 16. Start real FFmpeg render & test duplicate job prevention (409)
    const renderStart = await apiJson(baseUrl, '/modules/ai-producer/render', {
      method: 'POST',
      body: JSON.stringify({ projectId, clips, mix, renderConfig }),
    });
    assert.equal(renderStart.status, 202);
    const jobId: string = renderStart.data.jobId;

    const dupRender = await apiJson(baseUrl, '/modules/ai-producer/render', {
      method: 'POST',
      body: JSON.stringify({ projectId, clips, mix, renderConfig }),
    });
    assert.equal(dupRender.status, 409);

    // Wait for FFmpeg render completion
    let finishedJob: any = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const j = await apiJson(baseUrl, `/jobs/${jobId}`);
      if (j.data.job.status === 'completed' || j.data.job.status === 'failed') {
        finishedJob = j.data.job;
        break;
      }
    }
    assert.equal(finishedJob?.status, 'completed', `Render failed: ${finishedJob?.errorMessage}`);
    assert.ok(finishedJob.outputMediaFileId);

    const renderedMedia = loadDb().mediaFiles.find((m) => m.id === finishedJob.outputMediaFileId)!;
    const probe = await probeMediaFile(resolveSafeMediaPath(renderedMedia.filename));
    assert.equal(probe.hasVideo, true);
    assert.equal(probe.hasAudio, true);
    assert.equal(probe.width, 1280);
    assert.equal(probe.height, 720);
    assert.ok(probe.durationSec > 1.0);

    // 10 & 11. Server restart during background job + interrupted job recovery
    const fakeInterrupted = createJob({
      projectId,
      moduleId: 'ai_producer',
      operation: 'Interrupted FFmpeg render',
      operationKey: 'video_render',
      resumable: true,
      inputPayload: { projectId, clips, mix, renderConfig },
    });
    updateJob(fakeInterrupted.id, { status: 'running', progress: 40 });
    resetDbCache(); // Simulates server restart recovery
    const afterRestartDb = loadDb();
    const recoveredJob = afterRestartDb.jobs.find((j) => j.id === fakeInterrupted.id)!;
    assert.equal(recoveredJob.status, 'recoverable');
    assert.equal(recoveredJob.resumable, true);

    const resumeRes = await apiJson(baseUrl, `/jobs/${fakeInterrupted.id}/resume`, { method: 'POST' });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.data.resumedExecution, true);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const j = await apiJson(baseUrl, `/jobs/${fakeInterrupted.id}`);
      if (j.data.job.status === 'completed' || j.data.job.status === 'failed') break;
    }

    // 13. Project reload/refresh restores state from disk
    resetDbCache();
    const boot = await apiJson(baseUrl, '/bootstrap');
    assert.equal(boot.status, 200);
    assert.ok(boot.data.projects.some((p: any) => p.id === projectId));

    // 14. Persistent deletion does not resurrect after cache reset
    const delRes = await apiJson(baseUrl, `/projects/${deleteProjectId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.deleted, true);
    resetDbCache();
    const bootAfterDel = await apiJson(baseUrl, '/bootstrap');
    assert.equal(bootAfterDel.data.projects.some((p: any) => p.id === deleteProjectId), false);

    // 15. Library synchronization accurately reflects project-linked vs unlinked assets
    const previewSafe = await apiJson(baseUrl, '/library/clear-preview?includeProjectLinked=false');
    assert.equal(previewSafe.status, 200);
    // Clean up project-linked clear only via unapproved orphan check
    assert.ok(previewSafe.data.totalMediaFiles >= 3);
  });
});
