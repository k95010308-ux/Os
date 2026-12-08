import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ArtifactVersion, ProjectRecord } from '../../src/shared/contracts';
import { createInitialStages } from '../../src/shared/workflowLogic';
import { logPlatformEvent, redactSecrets, sanitizePayloadForStorage } from './logger';
import { loadDb, resetDbCache, saveDb } from './storage';

function createIsolatedRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-stage8-test-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  return dir;
}

function cleanupIsolatedRoot(dir: string): void {
  resetDbCache();
  delete process.env.CREATOR_OS_DATA_ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
}

test('Stage 8: attribution metadata persists cleanly, strips leaked secrets, and keeps legacy versions unattributed', () => {
  const tmpDir = createIsolatedRoot();
  try {
    const rawMsg = 'Failed calling Gemini with key AIzaSyD1234567890abcdefghij and Bearer ya29.secretToken987654';
    const redacted = redactSecrets(rawMsg);
    assert.ok(!redacted.includes('AIzaSyD1234567890abcdefghij'));
    assert.ok(!redacted.includes('ya29.secretToken987654'));
    assert.ok(redacted.includes('[REDACTED'));

    const sanitizedParams = sanitizePayloadForStorage({
      language: 'uk',
      sceneCount: 8,
      apiKey: 'AIzaSyD1234567890abcdefghij',
      authorization: 'Bearer secret_jwt_token_value',
      nested: { accessToken: 'ya29.abc', model: 'qwen2.5:7b-instruct' },
    });
    assert.equal(sanitizedParams.language, 'uk');
    assert.equal(sanitizedParams.sceneCount, 8);
    assert.equal(sanitizedParams.apiKey, '[REDACTED]');
    assert.equal(sanitizedParams.authorization, '[REDACTED]');
    assert.equal((sanitizedParams.nested as Record<string, unknown>).accessToken, '[REDACTED]');
    assert.equal((sanitizedParams.nested as Record<string, unknown>).model, 'qwen2.5:7b-instruct');

    logPlatformEvent({
      level: 'error',
      moduleId: 'story_lab',
      component: 'attribution-test',
      category: 'provider',
      message: rawMsg,
      recoverable: true,
    });

    const now = new Date().toISOString();
    const project: ProjectRecord = {
      id: 'proj_stage8',
      title: 'Stage 8 Attribution',
      description: 'Attribution check',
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

    const legacyVersion: ArtifactVersion<{ text: string }> = {
      versionId: 'ver_legacy',
      versionNumber: 1,
      label: 'Legacy historical version',
      createdAt: now,
      createdByMode: 'ai',
      status: 'archived',
      payload: { text: 'Legacy' },
      attributionStatus: 'unknown',
    };

    const db = loadDb();
    db.projects = [project];
    db.artifacts = [
      {
        artifactId: 'art_s8',
        projectId: project.id,
        moduleId: 'story_lab',
        type: 'script',
        activeVersionId: 'ver_legacy',
        updatedAt: now,
        versions: [legacyVersion],
      },
    ];
    saveDb(db);

    resetDbCache();
    const reloaded = loadDb();
    // Legacy version must NEVER get fabricated modelUsed / providerId on loadDb()
    const reloadedLegacy = reloaded.artifacts[0].versions[0];
    assert.equal(reloadedLegacy.modelUsed, undefined);
    assert.equal(reloadedLegacy.providerId, undefined);
    assert.equal(reloadedLegacy.attributionStatus, 'unknown');

    // Logged secret must be scrubbed in persisted db.logs
    const lastLog = reloaded.logs[0];
    assert.ok(lastLog);
    assert.ok(!lastLog.message.includes('AIzaSyD1234567890abcdefghij'));
    assert.ok(!lastLog.message.includes('ya29.secretToken987654'));
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});
