import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getBackupsRoot,
  getMediaRoot,
  loadDb,
  resetDbCache,
  saveDb,
  saveMediaBuffer,
} from './storage';
import { createJob, updateJob } from './taskManager';
import { executeClearLibrary, previewClearLibrary } from './libraryCleanup';
import { createInitialStages } from '../../src/shared/workflowLogic';

test('Safe Clear Library respects dependencies, deletes physical files, preserves projects/backups/settings, and persists across restart', () => {
  const prevRoot = process.env.CREATOR_OS_DATA_ROOT;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-clear-lib-'));
  process.env.CREATOR_OS_DATA_ROOT = tempRoot;
  resetDbCache();

  try {
    const db = loadDb();
    const now = new Date().toISOString();

    // Add a second project and a backup sentinel file
    const secondProjectId = 'proj_second_keep';
    db.projects.push({
      id: secondProjectId,
      title: 'Проєкт що має лишитися',
      description: 'Independent project',
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      settings: {
        defaultLanguage: 'Українська',
        defaultGenre: 'Містика',
        aspectRatio: '16:9',
        targetDurationMin: 3,
      },
      stages: createInitialStages(now),
    });

    const backupsDir = getBackupsRoot();
    const backupSentinel = path.join(backupsDir, 'sentinel_backup.json');
    fs.writeFileSync(backupSentinel, JSON.stringify({ ok: true }), 'utf-8');

    // Update settings to verify settings stay preserved
    db.settings.defaultResolution = '1920x1080';
    saveDb(db);

    const primaryProjId = db.projects[0].id;

    // 1. Candidate media & artifact (safe to delete immediately)
    const candidateMedia = saveMediaBuffer({
      projectId: primaryProjId,
      kind: 'audio',
      originalName: 'candidate_voice.wav',
      mimeType: 'audio/wav',
      buffer: Buffer.from('RIFF_CANDIDATE_AUDIO'),
      durationSec: 2,
    });

    // 2. Approved project stage media & artifact (blocked by default, cleared if includeProjectLinked=true)
    const approvedMedia = saveMediaBuffer({
      projectId: primaryProjId,
      kind: 'image',
      originalName: 'approved_scene.png',
      mimeType: 'image/png',
      buffer: Buffer.from('PNG_APPROVED_SCENE'),
      width: 1280,
      height: 720,
    });

    // 3. Active job media (hard blocked)
    const activeJobMedia = saveMediaBuffer({
      projectId: secondProjectId,
      kind: 'audio',
      originalName: 'active_job_voice.wav',
      mimeType: 'audio/wav',
      buffer: Buffer.from('RIFF_ACTIVE_JOB'),
      durationSec: 3,
    });

    const runningJob = createJob({
      projectId: secondProjectId,
      moduleId: 'voice_studio',
      operation: 'Active synth job',
      operationKey: 'voice_active',
      inputPayload: { mediaId: activeJobMedia.id },
    });
    updateJob(runningJob.id, { status: 'running', outputMediaFileId: activeJobMedia.id });

    // 4. Add candidate artifact, approved artifact, and an unsafe-path media record
    const dbAfterMedia = loadDb();
    dbAfterMedia.artifacts.push(
      {
        artifactId: 'art_candidate_story',
        projectId: primaryProjId,
        moduleId: 'story_lab',
        type: 'script',
        activeVersionId: 'ver_cand_1',
        versions: [
          {
            versionId: 'ver_cand_1',
            versionNumber: 1,
            label: 'Draft 1',
            createdAt: now,
            createdByMode: 'manual',
            status: 'candidate',
            payload: { linkedMedia: candidateMedia.id },
          },
        ],
        updatedAt: now,
      },
      {
        artifactId: 'art_approved_visual',
        projectId: primaryProjId,
        moduleId: 'visual_studio',
        type: 'visual_library',
        activeVersionId: 'ver_vis_1',
        approvedVersionId: 'ver_vis_1',
        versions: [
          {
            versionId: 'ver_vis_1',
            versionNumber: 1,
            label: 'Approved Visuals',
            createdAt: now,
            createdByMode: 'manual',
            status: 'approved',
            payload: {
              items: [{ sceneIndex: 1, mediaFileId: approvedMedia.id, url: approvedMedia.url }],
            },
          },
        ],
        updatedAt: now,
      }
    );

    const primaryProj = dbAfterMedia.projects.find((p) => p.id === primaryProjId)!;
    primaryProj.stages.visual_studio.status = 'Approved';
    primaryProj.stages.visual_studio.approvedArtifactId = 'art_approved_visual';
    primaryProj.stages.visual_studio.approvedVersionId = 'ver_vis_1';

    dbAfterMedia.mediaFiles.push({
      id: 'med_unsafe_test',
      projectId: secondProjectId,
      kind: 'audio',
      filename: '../escape_outside.wav',
      mimeType: 'audio/wav',
      sizeBytes: 123,
      url: '/api/media/escape.wav',
      createdAt: now,
    });
    saveDb(dbAfterMedia);

    // Check preview counts & dependency blocking
    const previewDefault = previewClearLibrary({ includeProjectLinked: false });
    assert.equal(previewDefault.totalProjects, 2);
    assert.equal(previewDefault.totalMediaFiles, 4);
    assert.equal(previewDefault.totalArtifacts, 2);
    assert.equal(previewDefault.deletableMediaFilesCount, 1);
    assert.equal(previewDefault.deletableArtifactsCount, 1);
    assert.equal(previewDefault.deletablePhysicalFilesCount, 1);
    assert.ok(previewDefault.blockedRecords.some((r) => r.id === activeJobMedia.id && r.blockingCategory === 'active_job'));
    assert.ok(previewDefault.blockedRecords.some((r) => r.id === 'med_unsafe_test' && r.blockingCategory === 'unsafe_path'));
    assert.ok(previewDefault.blockedRecords.some((r) => r.id === 'art_approved_visual' && r.blockingCategory === 'approved_project_stage'));

    // Reject wrong confirmation phrase
    assert.throws(() => executeClearLibrary({ confirmationPhrase: 'clear library' }));

    // Execute default safe clear (only candidate records + candidate file deleted)
    const res1 = executeClearLibrary({ confirmationPhrase: 'CLEAR LIBRARY', includeProjectLinked: false });
    assert.equal(res1.deletedMediaCount, 1);
    assert.equal(res1.deletedArtifactsCount, 1);
    assert.equal(res1.deletedPhysicalFilesCount, 1);
    assert.equal(res1.remainingMediaCount, 3);
    assert.equal(res1.remainingArtifactsCount, 1);
    assert.equal(res1.preservedProjectsCount, 2);
    assert.equal(res1.partialFailure, true);

    const mediaRoot = getMediaRoot();
    assert.equal(fs.existsSync(path.join(mediaRoot, candidateMedia.filename)), false);
    assert.equal(fs.existsSync(path.join(mediaRoot, approvedMedia.filename)), true);
    assert.equal(fs.existsSync(path.join(mediaRoot, activeJobMedia.filename)), true);

    // Now finish the running job, and remove the synthetic unsafe record so we can verify full clean clear with includeProjectLinked=true
    updateJob(runningJob.id, { status: 'completed', progress: 100 });
    const dbClean = loadDb();
    dbClean.mediaFiles = dbClean.mediaFiles.filter((m) => m.id !== 'med_unsafe_test');
    saveDb(dbClean);

    const res2 = executeClearLibrary({ confirmationPhrase: 'CLEAR LIBRARY', includeProjectLinked: true });
    assert.equal(res2.deletedMediaCount, 2);
    assert.equal(res2.deletedArtifactsCount, 1);
    assert.equal(res2.deletedPhysicalFilesCount, 2);
    assert.equal(res2.remainingMediaCount, 0);
    assert.equal(res2.remainingArtifactsCount, 0);
    assert.equal(res2.preservedProjectsCount, 2);
    assert.equal(res2.resetProjectStagesCount, 1);
    assert.equal(res2.completeSuccess, true);

    // Verify persistence across full DB cache reset & disk reload
    resetDbCache();
    const reloaded = loadDb();
    assert.equal(reloaded.mediaFiles.length, 0);
    assert.equal(reloaded.artifacts.length, 0);
    assert.equal(reloaded.projects.length, 2);
    assert.equal(reloaded.settings.defaultResolution, '1920x1080');
    assert.equal(fs.existsSync(backupSentinel), true);
    const reloadedPrimary = reloaded.projects.find((p) => p.id === primaryProjId)!;
    assert.equal(reloadedPrimary.stages.visual_studio.status, 'Ready');
    assert.equal(reloadedPrimary.stages.visual_studio.approvedArtifactId, undefined);

    // Verify creating new media after clearing still works cleanly
    const freshMedia = saveMediaBuffer({
      projectId: primaryProjId,
      kind: 'audio',
      originalName: 'after_clear.wav',
      mimeType: 'audio/wav',
      buffer: Buffer.from('RIFF_NEW_AFTER_CLEAR'),
      durationSec: 1.5,
    });
    assert.equal(loadDb().mediaFiles.length, 1);
    assert.equal(fs.existsSync(path.join(mediaRoot, freshMedia.filename)), true);
  } finally {
    resetDbCache();
    if (prevRoot === undefined) {
      delete process.env.CREATOR_OS_DATA_ROOT;
    } else {
      process.env.CREATOR_OS_DATA_ROOT = prevRoot;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
