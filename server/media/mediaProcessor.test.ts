import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AudioMixSettings, ProjectRecord, RenderConfig, TimelineClip } from '../../src/shared/contracts';
import { createInitialStages } from '../../src/shared/workflowLogic';
import { loadDb, resetDbCache, saveDb } from '../core/storage';
import {
  generateAmbientAudioWav,
  generateProceduralScenePng,
  probeMediaFile,
  renderProjectVideo,
} from './mediaProcessor';

function createIsolatedRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-stage6-test-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  return dir;
}

function cleanupIsolatedRoot(dir: string): void {
  resetDbCache();
  delete process.env.CREATOR_OS_DATA_ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
}

test('Stage 6: FFmpeg renders valid MP4 with video + audio tracks from procedural scenes and WAVs, and fails on missing audio clip', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const now = new Date().toISOString();
    const project: ProjectRecord = {
      id: 'proj_stage6_render',
      title: 'Stage 6 Render Control',
      description: 'FFmpeg MP4 verification',
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      settings: {
        defaultLanguage: 'uk',
        defaultGenre: 'Документальні відео',
        aspectRatio: '16:9',
        targetDurationMin: 1,
      },
      stages: createInitialStages(now),
    };
    const db = loadDb();
    db.projects = [project];
    saveDb(db);

    const png1 = await generateProceduralScenePng({
      projectId: project.id,
      sceneIndex: 1,
      title: 'Intro Scene',
      genre: 'Документальні відео',
      aspectRatio: '16:9',
    });
    const png2 = await generateProceduralScenePng({
      projectId: project.id,
      sceneIndex: 2,
      title: 'Second Scene',
      genre: 'Документальні відео',
      aspectRatio: '16:9',
    });
    const wav1 = await generateAmbientAudioWav({
      projectId: project.id,
      preset: 'voice_tone',
      durationSec: 2,
      label: 'voice_s1',
    });
    const wav2 = await generateAmbientAudioWav({
      projectId: project.id,
      preset: 'dark_drone',
      durationSec: 4,
      label: 'music_bed',
    });

    const clips: TimelineClip[] = [
      {
        id: 'vis_1',
        track: 'images',
        label: 'Scene 1',
        mediaFileId: png1.id,
        mediaUrl: png1.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0,
        fadeOutSec: 0,
        transition: 'fade',
        motionTreatment: 'zoom_in',
        sceneIndex: 1,
      },
      {
        id: 'vis_2',
        track: 'images',
        label: 'Scene 2',
        mediaFileId: png2.id,
        mediaUrl: png2.url,
        startSec: 2,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0,
        fadeOutSec: 0,
        transition: 'crossfade',
        motionTreatment: 'pan_right',
        sceneIndex: 2,
      },
      {
        id: 'aud_1',
        track: 'voice',
        label: 'Voice 1',
        mediaFileId: wav1.id,
        mediaUrl: wav1.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.1,
        fadeOutSec: 0.1,
        sceneIndex: 1,
      },
      {
        id: 'aud_2',
        track: 'music',
        label: 'Music Bed',
        mediaFileId: wav2.id,
        mediaUrl: wav2.url,
        startSec: 0,
        durationSec: 4,
        trimStartSec: 0,
        volume: 0.35,
        fadeInSec: 0.2,
        fadeOutSec: 0.2,
      },
    ];

    const mix: AudioMixSettings = {
      voiceGain: 1.0,
      musicGain: 0.4,
      ambienceGain: 0.3,
      sfxGain: 0.7,
    };
    const renderConfig: RenderConfig = {
      resolution: '1280x720',
      format: 'mp4',
      fps: 24,
      includeSubtitles: false,
    };

    const progressValues: number[] = [];
    const result = await renderProjectVideo({
      projectId: project.id,
      clips,
      mix,
      renderConfig,
      onProgress: (p) => progressValues.push(p),
    });

    assert.ok(result.mediaFile.id.startsWith('med_'));
    assert.ok(result.mediaFile.sizeBytes > 1000);
    assert.equal(result.probe.hasVideo, true);
    assert.equal(result.probe.hasAudio, true);
    assert.equal(result.probe.width, 1280);
    assert.equal(result.probe.height, 720);
    assert.ok(result.probe.durationSec >= 3.5);
    assert.ok(progressValues.includes(100));

    // Verify file persists after DB cache reset and passes direct FFprobe re-check
    resetDbCache();
    const reloadedDb = loadDb();
    const persisted = reloadedDb.mediaFiles.find((m) => m.id === result.mediaFile.id);
    assert.ok(persisted);
    const onDiskPath = path.join(tmpDir, 'media', persisted.filename);
    assert.ok(fs.existsSync(onDiskPath));
    const reProbe = await probeMediaFile(onDiskPath);
    assert.equal(reProbe.hasVideo, true);
    assert.equal(reProbe.hasAudio, true);

    // Missing audio clip MUST throw explicitly rather than silently skipping audio
    await assert.rejects(
      renderProjectVideo({
        projectId: project.id,
        clips: [
          ...clips,
          {
            id: 'aud_missing',
            track: 'voice',
            label: 'Missing Voice Scene 9',
            mediaFileId: 'media_does_not_exist',
            startSec: 2,
            durationSec: 2,
            trimStartSec: 0,
            volume: 1,
            fadeInSec: 0,
            fadeOutSec: 0,
          },
        ],
        mix,
        renderConfig,
        onProgress: () => undefined,
      }),
      /не знайдено у сховищі/
    );

    // Render WITH burned-in SRT subtitles enabled -> must succeed & pass FFprobe
    const subResult = await renderProjectVideo({
      projectId: project.id,
      clips,
      mix,
      renderConfig: { ...renderConfig, includeSubtitles: true },
      subtitlesSrtContent: '1\n00:00:00,000 --> 00:00:02,000\nНічний маяк у тумані\n\n2\n00:00:02,000 --> 00:00:04,000\nДруга сцена\n',
      onProgress: () => undefined,
    });
    assert.equal(subResult.probe.hasVideo, true);
    assert.equal(subResult.probe.hasAudio, true);
    assert.ok(subResult.probe.durationSec >= 3.5);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});
