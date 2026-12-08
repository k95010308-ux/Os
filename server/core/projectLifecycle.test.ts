import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInitialStages } from '../../src/shared/workflowLogic';
import { deleteProjectPersistently } from './projectLifecycle';
import {
  getTasksSnapshotPath,
  isProjectDeleted,
  loadDb,
  resetDbCache,
  saveDb,
  saveMediaBuffer,
} from './storage';
import { createJob, updateJob } from './taskManager';

function withIsolatedRoot(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-proj-del-test-'));
    process.env.CREATOR_OS_DATA_ROOT = tmpDir;
    resetDbCache();
    try {
      await fn(tmpDir);
    } finally {
      resetDbCache();
      delete process.env.CREATOR_OS_DATA_ROOT;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

test(
  'Persistent project deletion prevents resurrection across restarts, jobs, tasks snapshot, and stale writes while keeping other projects and media intact',
  withIsolatedRoot(() => {
    const db = loadDb();
    const now = new Date().toISOString();

    const survivorProj = {
      id: 'proj_survivor_1',
      title: 'Проєкт що залишається',
      description: 'Повинен зберегтися без змін',
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      settings: {
        defaultLanguage: 'Українська',
        defaultGenre: 'Містика',
        aspectRatio: '16:9' as const,
        targetDurationMin: 3,
      },
      stages: createInitialStages(now),
    };

    const targetProj = {
      id: 'proj_delete_me',
      title: 'Тимчасовий проєкт для видалення',
      description: 'Має зникнути назавжди',
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      settings: {
        defaultLanguage: 'Українська',
        defaultGenre: 'Містика',
        aspectRatio: '16:9' as const,
        targetDurationMin: 2,
      },
      stages: createInitialStages(now),
    };

    db.projects = [targetProj, survivorProj];
    db.artifacts.push({
      artifactId: 'art_del_1',
      projectId: targetProj.id,
      moduleId: 'story_lab',
      type: 'script',
      activeVersionId: 'ver_1',
      versions: [
        {
          versionId: 'ver_1',
          versionNumber: 1,
          label: 'v1',
          createdAt: now,
          createdByMode: 'manual',
          status: 'candidate',
          payload: { concept: 'test', scenes: [] },
        },
      ],
      updatedAt: now,
    });
    saveDb(db);

    // Add media file (Library must NOT be cleared when deleting a project)
    const pngPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const mediaRec = saveMediaBuffer({
      projectId: survivorProj.id,
      kind: 'image',
      originalName: 'keep_me.png',
      mimeType: 'image/png',
      buffer: pngPayload,
    });

    // Create active running job for target project (writes creator-os-tasks.json too)
    const job = createJob({
      projectId: targetProj.id,
      moduleId: 'ai_producer',
      operation: 'Render test',
      operationKey: 'video_render',
      inputPayload: { projectId: targetProj.id, clips: [{ id: 'c1' }] },
    });
    updateJob(job.id, { status: 'running', progress: 50 });

    // Execute persistent deletion
    const delResult = deleteProjectPersistently(targetProj.id);
    assert.ok(delResult);
    assert.equal(delResult.deleted, true);
    assert.equal(delResult.deletedProjectId, targetProj.id);
    assert.equal(delResult.removedArtifactsCount, 1);
    assert.equal(delResult.removedJobsCount, 1);
    assert.equal(delResult.remainingProjectsCount, 1);
    assert.equal(delResult.preservedMediaCount, 1);

    // 1. Simulate application restart (clear in-memory cache + reload from disk)
    resetDbCache();
    const afterRestart = loadDb();
    assert.equal(afterRestart.projects.some((p) => p.id === targetProj.id), false);
    assert.equal(afterRestart.artifacts.some((a) => a.projectId === targetProj.id), false);
    assert.equal(afterRestart.jobs.some((j) => j.projectId === targetProj.id), false);
    assert.equal(isProjectDeleted(afterRestart, targetProj.id), true);

    // 2. Verify survivor project and Library media remain intact
    assert.equal(afterRestart.projects.some((p) => p.id === survivorProj.id), true);
    assert.equal(afterRestart.mediaFiles.some((m) => m.id === mediaRec.id), true);

    // 3. Verify tasks snapshot on disk no longer contains the deleted project's job
    const tasksRaw = JSON.parse(fs.readFileSync(getTasksSnapshotPath(), 'utf-8')) as {
      jobs: Array<{ projectId?: string }>;
    };
    assert.equal(tasksRaw.jobs.some((j) => j.projectId === targetProj.id), false);

    // 4. Attempting to create a new job or update stale job for deleted project is blocked
    assert.throws(() => {
      createJob({
        projectId: targetProj.id,
        moduleId: 'story_lab',
        operation: 'Zombie job',
      });
    });
    assert.equal(updateJob(job.id, { status: 'completed', progress: 100 }), null);

    // 5. Even if stale state tries to pass the deleted project back into saveDb, tombstone invariant strips it
    const staleAttempt = loadDb();
    staleAttempt.projects.push(targetProj);
    saveDb(staleAttempt);
    resetDbCache();
    const afterStaleSave = loadDb();
    assert.equal(afterStaleSave.projects.some((p) => p.id === targetProj.id), false);

    // 6. Deleting second time returns null (idempotent 404 semantics)
    assert.equal(deleteProjectPersistently(targetProj.id), null);
  })
);
