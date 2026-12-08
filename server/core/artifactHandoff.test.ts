import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuditReportPayload,
  MediaFileRecord,
  ProjectRecord,
  SubtitleArtifactPayload,
  ThumbnailArtifactPayload,
} from '../../src/shared/contracts';
import { validateModuleArtifactForApproval } from '../../src/shared/artifactValidation';
import { approveStageAndAdvance, createInitialStages } from '../../src/shared/workflowLogic';
import { loadDb, resetDbCache, saveDb } from './storage';
import { validateModuleApprovalServerSide } from './artifactValidator';
import { generateProceduralScenePng } from '../media/mediaProcessor';

function createIsolatedRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-stage5-test-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  return dir;
}

function cleanupIsolatedRoot(dir: string): void {
  resetDbCache();
  delete process.env.CREATOR_OS_DATA_ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
}

test('Stage 5: global validation rejects corrupt thumbnail, invalid subtitles, failed audit, cross-project media, and dependency bypass', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const now = new Date().toISOString();
    const project: ProjectRecord = {
      id: 'proj_stage5',
      title: 'Stage 5 Validation Project',
      description: 'Handoff verification',
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      settings: {
        defaultLanguage: 'uk',
        defaultGenre: 'Documentary',
        aspectRatio: '16:9',
        targetDurationMin: 2,
      },
      stages: createInitialStages(now),
    };

    const otherMedia: MediaFileRecord = {
      id: 'media_other_proj',
      projectId: 'proj_someone_else',
      kind: 'thumbnail',
      filename: 'other.png',
      mimeType: 'image/png',
      sizeBytes: 1200,
      url: '/api/media/media_other_proj',
      createdAt: now,
    };

    const db = loadDb();
    db.projects = [project];
    db.mediaFiles = [otherMedia];
    saveDb(db);

    // 1. Upstream dependency bypass: approving voice_studio while story_lab is still Ready fails
    const bypassGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'voice_studio',
      payload: { segments: [], totalDurationSec: 0, voiceCatalogId: 'v' },
    });
    assert.equal(bypassGate.valid, false);
    assert.ok(bypassGate.missingItems.includes('dependency_story_lab'));

    // Approve story_lab atomically
    const storyApproved = approveStageAndAdvance(project.stages, 'story_lab', 'art_story', 'ver_1', now);
    project.stages = storyApproved.stages;
    assert.equal(project.stages.story_lab.status, 'Approved');
    assert.equal(project.stages.voice_studio.status, 'Ready');
    assert.equal(project.stages.visual_studio.status, 'Ready');

    const freshDb = loadDb();
    freshDb.projects = [project];
    saveDb(freshDb);

    // 2. Subtitle invalid timing rejected
    const badSubPayload: SubtitleArtifactPayload = {
      enabled: true,
      cues: [{ id: 'c1', index: 1, startSec: 5, endSec: 2, text: 'Bad timing' }],
      style: { fontFamily: 'Inter', fontSize: 28, textColor: '#fff', backgroundColor: '#000', position: 'bottom' },
      srtContent: '1\n00:00:05,000 --> 00:00:02,000\nBad timing',
      vttContent: 'WEBVTT',
    };
    const badSubGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'subtitle_studio',
      payload: badSubPayload,
    });
    assert.equal(badSubGate.valid, false);
    assert.ok(badSubGate.missingItems.includes('cue_1_timing'));

    // 3. Cross-project media reference rejected
    const crossThumb = validateModuleArtifactForApproval({
      moduleId: 'thumbnail_studio',
      project,
      payload: {
        concept: 'Cross project test',
        titleText: 'Cross Test',
        subtitleText: 'Sub',
        bgColor: '#111',
        accentColor: '#C81E1E',
        textColor: '#fff',
        mediaFileId: 'media_other_proj',
      } as ThumbnailArtifactPayload,
      existingMediaFiles: [otherMedia],
      mediaFileExistsOnDisk: () => ({ exists: true, sizeBytes: 1200 }),
    });
    assert.equal(crossThumb.valid, false);
    assert.ok(crossThumb.errors.some((e) => e.includes('іншому проєкту')));

    // 4. Corrupt thumbnail PNG bytes on disk rejected by server-side magic byte verification
    const pngMedia = await generateProceduralScenePng({
      projectId: project.id,
      sceneIndex: 1,
      title: 'Thumb OK',
      genre: 'Документальні відео',
      aspectRatio: '16:9',
    });
    const corruptFile = path.join(tmpDir, 'media', pngMedia.filename);
    fs.writeFileSync(corruptFile, Buffer.from('corrupt-not-png-header'));

    const corruptThumbGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'thumbnail_studio',
      payload: {
        concept: 'Corrupt PNG header check',
        titleText: 'Corrupt PNG',
        subtitleText: 'Sub',
        bgColor: '#111',
        accentColor: '#C81E1E',
        textColor: '#fff',
        mediaFileId: pngMedia.id,
        mediaUrl: pngMedia.url,
      } as ThumbnailArtifactPayload,
    });
    assert.equal(corruptThumbGate.valid, false);
    assert.ok(corruptThumbGate.missingItems.includes('thumbnail_header'));

    // 5. Failed YouTube Auditor rejected
    project.stages.ai_producer.status = 'Approved';
    project.stages.thumbnail_studio.status = 'Approved';
    project.stages.metadata_studio.status = 'Approved';
    const failedAudit: AuditReportPayload = {
      overallStatus: 'Failed',
      checkedAt: now,
      checks: [
        {
          id: 'chk_1',
          title: 'Final Video',
          status: 'Failed',
          verifiedBy: 'ffprobe',
          severity: 'critical',
          description: 'Missing stream',
        },
      ],
      summary: { passed: 0, warning: 0, failed: 1, notApplicable: 0 },
    };
    const auditGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'youtube_auditor',
      payload: failedAudit,
    });
    assert.equal(auditGate.valid, false);
    assert.ok(auditGate.missingItems.includes('audit_failed_checks'));
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});

test('Stage 5: full module handoff validates Story -> Voice -> Visual -> Subtitle (enabled or skipped) -> AI Producer render gate', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const now = new Date().toISOString();
    let project: ProjectRecord = {
      id: 'proj_handoff_chain',
      title: 'Handoff Chain Project',
      description: 'Complete boundary verification',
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

    const { generateAmbientAudioWav, renderProjectVideo } = await import('../media/mediaProcessor');
    const { skipOptionalStage } = await import('../../src/shared/workflowLogic');

    const db = loadDb();
    db.projects = [project];
    saveDb(db);

    const scriptPayload = {
      idea: 'Старий маяк',
      concept: 'Історія про покинутий маяк на скелястому березі в тумані.',
      genre: 'Містика',
      audience: 'Любителі містики',
      language: 'uk',
      narrativeStyle: 'Спокійна',
      targetDurationMin: 2,
      structureNotes: 'Три акти: зав’язка, кульмінація, розв’язка.',
      scenes: [
        {
          id: 'sc_1',
          index: 1,
          title: 'Порожній маяк у тумані',
          narration: 'Хвилі розбивалися об скелі біля старого маяка.',
          visualPrompt: 'Abandoned lighthouse on dark coastal cliff in morning fog',
          audioCue: 'wind',
          estimatedDurationSec: 3,
        },
      ],
    };

    const storyGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'story_lab',
      payload: scriptPayload,
    });
    assert.equal(storyGate.valid, true);
    project.stages = approveStageAndAdvance(project.stages, 'story_lab', 'art_story', 'ver_s1', now).stages;
    let curDb = loadDb();
    curDb.projects = [project];
    curDb.artifacts.push({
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
          payload: scriptPayload,
        },
      ],
    });
    saveDb(curDb);

    // Voice & Visual assets created on disk
    const wav = await generateAmbientAudioWav({
      projectId: project.id,
      preset: 'voice_tone',
      durationSec: 2,
      label: 'voice_sc1',
    });
    const png = await generateProceduralScenePng({
      projectId: project.id,
      sceneIndex: 1,
      title: 'Lighthouse cliff fog',
      genre: 'Містика',
      aspectRatio: '16:9',
    });

    const voicePayload = {
      voiceCatalogId: 'uk_UA',
      totalDurationSec: 2,
      segments: [
        {
          id: 'v1',
          sceneId: 'sc_1',
          sceneIndex: 1,
          text: scriptPayload.scenes[0].narration,
          voiceName: 'uk_UA',
          language: 'uk',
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
          providerUsed: 'Local FFmpeg WAV',
        },
      ],
    };
    const voiceGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'voice_studio',
      payload: voicePayload,
    });
    assert.equal(voiceGate.valid, true, `Voice gate failed: ${voiceGate.errors.join('; ')}`);
    project.stages = approveStageAndAdvance(project.stages, 'voice_studio', 'art_voice', 'ver_v1', now).stages;

    const visualPayload = {
      styleBible: 'Dark 35mm fog',
      aspectRatio: '16:9',
      items: [
        {
          id: 'vis_1',
          sceneId: 'sc_1',
          sceneIndex: 1,
          description: 'Abandoned lighthouse on dark coastal cliff in morning fog',
          styleBible: 'Dark 35mm fog',
          aspectRatio: '16:9',
          sourceType: 'generated_local',
          mediaFileId: png.id,
          mediaUrl: png.url,
          mimeType: 'image/png',
          durationSec: 2,
        },
      ],
    };
    const visualGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'visual_studio',
      payload: visualPayload,
    });
    assert.equal(visualGate.valid, true, `Visual gate failed: ${visualGate.errors.join('; ')}`);
    project.stages = approveStageAndAdvance(project.stages, 'visual_studio', 'art_visual', 'ver_vis1', now).stages;

    // Optional Subtitle Studio skipped -> AI Producer is Ready & unblocked!
    project.stages = skipOptionalStage(project.stages, 'subtitle_studio', now).stages;
    assert.equal(project.stages.subtitle_studio.status, 'Skipped');
    assert.equal(project.stages.ai_producer.status, 'Ready');

    curDb = loadDb();
    curDb.projects = [project];
    curDb.artifacts.push(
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
    saveDb(curDb);

    const clips = [
      {
        id: 'clip_vis_1',
        track: 'images' as const,
        label: 'Сцена 1',
        mediaFileId: png.id,
        mediaUrl: png.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.2,
        fadeOutSec: 0.2,
        motionTreatment: 'zoom_in' as const,
        sceneIndex: 1,
      },
      {
        id: 'clip_voice_1',
        track: 'voice' as const,
        label: 'Голос #1',
        mediaFileId: wav.id,
        mediaUrl: wav.url,
        startSec: 0,
        durationSec: 2,
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0.1,
        fadeOutSec: 0.1,
        sceneIndex: 1,
      },
    ];

    const renderRes = await renderProjectVideo({
      projectId: project.id,
      clips,
      mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
      renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
      onProgress: () => undefined,
    });
    const producerGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'ai_producer',
      payload: {
        clips,
        mix: { voiceGain: 1, musicGain: 0.3, ambienceGain: 0.3, sfxGain: 0.7 },
        renderConfig: { resolution: '1280x720', format: 'mp4', fps: 24, includeSubtitles: false },
        renderedVideoFileId: renderRes.mediaFile.id,
        renderedVideoUrl: renderRes.mediaFile.url,
        renderedDurationSec: renderRes.probe.durationSec,
        renderedFileSizeBytes: renderRes.mediaFile.sizeBytes,
      },
    });
    assert.equal(producerGate.valid, true, `Producer gate failed: ${producerGate.errors.join('; ')}`);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});
