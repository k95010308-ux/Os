import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProjectRecord } from '../../src/shared/contracts';
import { createInitialStages } from '../../src/shared/workflowLogic';
import { resetAuditStoreCache } from './auditStore';
import { loadDb, resetDbCache, saveDb } from './storage';
import { runSystemAuditAndWait } from './systemAuditor';

async function withIsolatedDataRoot(fn: (root: string) => Promise<void>) {
  const prev = process.env.CREATOR_OS_DATA_ROOT;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'creator_os_audit_test_'));
  process.env.CREATOR_OS_DATA_ROOT = tmpDir;
  resetDbCache();
  resetAuditStoreCache();
  try {
    await fn(tmpDir);
  } finally {
    resetDbCache();
    resetAuditStoreCache();
    if (prev === undefined) delete process.env.CREATOR_OS_DATA_ROOT;
    else process.env.CREATOR_OS_DATA_ROOT = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Stage 9 Audit marks REAL_PROJECT_TEST and END_TO_END_TEST as Not Tested when 0 active projects exist', async () => {
  await withIsolatedDataRoot(async () => {
    const db = loadDb();
    db.projects = [];
    saveDb(db);

    const report = await runSystemAuditAndWait();
    assert.ok(['completed', 'partial'].includes(report.status));

    const realTest = report.functionalTests?.find((t) => t.level === 'REAL_PROJECT_TEST');
    const e2eTest = report.functionalTests?.find((t) => t.level === 'END_TO_END_TEST');
    const unitTest = report.functionalTests?.find((t) => t.level === 'UNIT_TEST');

    assert.equal(unitTest?.status, 'Passed');
    assert.equal(realTest?.status, 'Not Tested');
    assert.equal(e2eTest?.status, 'Not Tested');
    assert.ok(report.reportText.includes('REAL_PROJECT_TEST'));
    assert.ok(report.reportText.includes('END_TO_END_TEST'));
    assert.ok(report.reportText.includes('7.1. ПІДТВЕРДЖЕНІ ПОМИЛКИ'));
  });
});

test('Stage 9 Audit does not let synthetic unit tests mask incomplete real project Voice Studio', async () => {
  await withIsolatedDataRoot(async () => {
    const db = loadDb();
    const now = new Date().toISOString();
    const project: ProjectRecord = {
      id: 'proj_broken_voice',
      title: 'Broken Voice Test Project',
      description: 'Test',
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      settings: {
        defaultLanguage: 'uk',
        defaultGenre: 'Doc',
        aspectRatio: '16:9',
        targetDurationMin: 1,
      },
      stages: createInitialStages(now),
    };
    project.stages.story_lab.status = 'Approved';
    project.stages.voice_studio.status = 'Approved'; // Inconsistent approved state with missing audio
    db.projects = [project];
    db.artifacts = [
      {
        artifactId: 'art_script_1',
        projectId: project.id,
        moduleId: 'story_lab',
        type: 'script',
        activeVersionId: 'v1',
        approvedVersionId: 'v1',
        updatedAt: now,
        versions: [
          {
            versionId: 'v1',
            versionNumber: 1,
            label: 'v1',
            createdAt: now,
            createdByMode: 'manual',
            status: 'approved',
            payload: {
              idea: 'Test',
              concept: 'Test',
              genre: 'Doc',
              audience: 'All',
              language: 'uk',
              narrativeStyle: 'Neutral',
              targetDurationMin: 1,
              structureNotes: 'Act 1',
              scenes: [
                { id: 'sc1', index: 1, title: 'S1', narration: 'Hello one', visualPrompt: 'Forest', audioCue: '', estimatedDurationSec: 5 },
                { id: 'sc2', index: 2, title: 'S2', narration: 'Hello two', visualPrompt: 'River', audioCue: '', estimatedDurationSec: 5 },
              ],
            },
          },
        ],
      },
      {
        artifactId: 'art_voice_1',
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
            label: 'vv1',
            createdAt: now,
            createdByMode: 'manual',
            status: 'approved',
            payload: {
              voiceCatalogId: 'uk',
              totalDurationSec: 5,
              segments: [
                {
                  id: 'seg1',
                  sceneId: 'sc1',
                  sceneIndex: 1,
                  text: 'Hello one',
                  voiceName: 'uk',
                  language: 'uk',
                  speed: 1,
                  intonation: 'neutral',
                  style: 'doc',
                  volume: 1,
                  voiceoverEnabled: true,
                  generationStatus: 'ready',
                  mediaFileId: 'med_missing_audio_1',
                  durationSec: 5,
                  providerUsed: 'manual',
                },
              ],
            },
          },
        ],
      },
    ];
    saveDb(db);

    const report = await runSystemAuditAndWait();
    const unitGate = report.functionalTests?.find((t) => t.id === 'ft_validation_gate');
    const realTest = report.functionalTests?.find((t) => t.level === 'REAL_PROJECT_TEST');
    const e2eTest = report.functionalTests?.find((t) => t.level === 'END_TO_END_TEST');

    assert.equal(unitGate?.status, 'Passed');
    assert.equal(realTest?.status, 'Failed');
    assert.notEqual(e2eTest?.status, 'Passed');
    assert.ok(report.conclusion.includes('синтетичні unit-тести не перекривають'));
  });
});
