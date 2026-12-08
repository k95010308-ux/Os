import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobRecord } from '../../src/shared/contracts';
import { logPlatformEvent, redactSecrets } from './logger';
import { createJob, getJobById, markJobResumed, updateJob } from './taskManager';
import { loadDb, resetDbCache, resolveSafeMediaPath, saveDb } from './storage';

function withIsolatedRoot(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-stage4-test-'));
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
  'Stage 4: secret redaction strips API keys/Bearer tokens from payloads, errors, and platform logs',
  withIsolatedRoot(() => {
    const raw = 'Error calling https://api.test?key=AIzaSyDummySecretKey1234567890 with Bearer ya29.SuperSecretTokenValue1234';
    const clean = redactSecrets(raw);
    assert.equal(clean.includes('AIzaSyDummySecretKey1234567890'), false);
    assert.equal(clean.includes('ya29.SuperSecretTokenValue1234'), false);

    const job = createJob({
      projectId: 'proj_sec',
      moduleId: 'story_lab',
      operation: 'Generate script',
      idempotencyKey: 'sec_job_1',
      inputPayload: {
        idea: 'Test story',
        apiKey: 'AIzaSySecretKeyInsidePayload1234567',
        nested: {
          accessToken: 'ya29.NestedTokenSecretValue9999',
          note: 'Bearer abcdefghijklmnop123456',
        },
      },
    });

    assert.equal(job.inputPayload?.apiKey, '[REDACTED]');
    const nested = job.inputPayload?.nested as Record<string, unknown>;
    assert.equal(nested.accessToken, '[REDACTED]');
    assert.equal(String(nested.note).includes('abcdefghijklmnop123456'), false);

    updateJob(job.id, {
      status: 'failed',
      errorCategory: 'provider',
      errorMessage: 'Auth failed with AIzaSyAnotherLeakKey12345678901',
    });

    const db = loadDb();
    const saved = getJobById(job.id)!;
    assert.equal(saved.errorMessage?.includes('AIzaSyAnotherLeakKey12345678901'), false);
    assert.equal(db.logs[0]?.message.includes('AIzaSyAnotherLeakKey12345678901'), false);

    const log = logPlatformEvent({
      level: 'warn',
      moduleId: 'youtube_publisher',
      component: 'OAuthCheck',
      message: 'Rejected header Authorization=Bearer ya29.AnotherOAuthSecret123456',
    });
    assert.equal(log.message.includes('ya29.AnotherOAuthSecret123456'), false);
  })
);

test(
  'Stage 4/7: idempotencyKey deduplicates active jobs, reconciles interrupted payloadless jobs, and blocks unsafe media paths',
  withIsolatedRoot(() => {
    const job1 = createJob({
      projectId: 'proj_idem',
      moduleId: 'ai_producer',
      operation: 'FFmpeg render',
      operationKey: 'video_render',
      idempotencyKey: 'video_render:proj_idem',
      inputPayload: { projectId: 'proj_idem', clips: [{ id: 'c1' }] },
    });
    updateJob(job1.id, { status: 'running', progress: 45 });

    // Second creation with same active idempotencyKey must return the same job ID
    const job2 = createJob({
      projectId: 'proj_idem',
      moduleId: 'ai_producer',
      operation: 'FFmpeg render',
      operationKey: 'video_render',
      idempotencyKey: 'video_render:proj_idem',
      inputPayload: { projectId: 'proj_idem', clips: [{ id: 'c1' }] },
    });
    assert.equal(job2.id, job1.id);

    // Insert legacy payload-less jobs that were interrupted/falsely flagged recoverable
    const db = loadDb();
    const legacyNoPayload: JobRecord = {
      id: 'job_legacy_nopayload',
      projectId: 'proj_idem',
      moduleId: 'voice_studio',
      operation: 'Legacy voice batch',
      status: 'running',
      progress: 12,
      attempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const bogusRecoverableNoPayload: JobRecord = {
      id: 'job_bogus_rec',
      projectId: 'proj_idem',
      moduleId: 'story_lab',
      operation: 'Bogus recoverable',
      status: 'recoverable',
      resumable: true,
      progress: 50,
      attempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const bogusInterruptedResumable: JobRecord = {
      id: 'job_bogus_int',
      projectId: 'proj_idem',
      moduleId: 'story_lab',
      operation: 'Bogus interrupted',
      status: 'interrupted',
      resumable: true,
      progress: 20,
      attempts: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.jobs.push(legacyNoPayload, bogusRecoverableNoPayload, bogusInterruptedResumable);
    saveDb(db);

    // Simulate server restart by clearing cache and reloading DB
    resetDbCache();
    const reloaded = loadDb();

    const recJob = reloaded.jobs.find((j) => j.id === job1.id)!;
    assert.equal(recJob.status, 'recoverable');
    assert.equal(recJob.resumable, true);
    assert.ok(recJob.errorMessage?.includes('FFmpeg'));

    const legJob = reloaded.jobs.find((j) => j.id === 'job_legacy_nopayload')!;
    assert.equal(legJob.status, 'interrupted');
    assert.equal(legJob.resumable, false);

    const bogusJob = reloaded.jobs.find((j) => j.id === 'job_bogus_rec')!;
    assert.equal(bogusJob.status, 'interrupted');
    assert.equal(bogusJob.resumable, false);

    const bogusInt = reloaded.jobs.find((j) => j.id === 'job_bogus_int')!;
    assert.equal(bogusInt.status, 'interrupted');
    assert.equal(bogusInt.resumable, false);

    // Resuming recoverable job works once and prevents duplicate execution when already processing
    const resumed = markJobResumed(job1.id)!;
    assert.equal(resumed.status, 'processing');
    assert.equal(resumed.attempts, 2);
    assert.throws(() => markJobResumed(job1.id), /вже виконується/);

    // Safe path containment rejects empty / parent segments and strips traversal prefixes
    assert.throws(() => resolveSafeMediaPath(''));
    assert.throws(() => resolveSafeMediaPath('.'));
    assert.throws(() => resolveSafeMediaPath('..'));
    const contained = resolveSafeMediaPath('../../evil.mp4');
    assert.equal(path.basename(contained), 'evil.mp4');
  })
);
