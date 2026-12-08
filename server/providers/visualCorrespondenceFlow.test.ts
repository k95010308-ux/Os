import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectRecord, ScriptArtifactPayload, VisualArtifactPayload } from '../../src/shared/contracts';
import { evaluateVisualScriptCorrespondence } from '../../src/shared/visualCorrespondence';
import { createInitialStages } from '../../src/shared/workflowLogic';
import { loadDb, resetDbCache, saveDb } from '../core/storage';
import { validateModuleApprovalServerSide } from '../core/artifactValidator';
import { generateProceduralScenePng } from '../media/mediaProcessor';
import { routeTask } from './providerRegistry';
import { EndpointProbeResult } from './localEndpointAdapter';

function createIsolatedRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-stage7-test-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  return dir;
}

function cleanupIsolatedRoot(dir: string): void {
  resetDbCache();
  delete process.env.CREATOR_OS_DATA_ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
}

test('Stage 7: unrelated scene description returns mismatch + blocks approval, and offline AI image blocks without silent placeholder', async () => {
  const tmpDir = createIsolatedRoot();
  try {
    const now = new Date().toISOString();
    const script: ScriptArtifactPayload = {
      idea: 'Dead village night watch',
      concept: 'Atmospheric exploration of an abandoned northern village.',
      genre: 'Містика',
      audience: 'Documentary fans',
      language: 'uk',
      narrativeStyle: 'Slow',
      targetDurationMin: 2,
      structureNotes: 'Act 1-2',
      scenes: [
        {
          id: 'sc_1',
          index: 1,
          title: 'Порожнє перехрестя в тумані',
          narration: 'Ранковий туман опускається на покинуту дорогу біля старого лісу.',
          visualPrompt: 'Abandoned cobblestone crossroads engulfed in morning fog near dark forest',
          audioCue: 'wind',
          estimatedDurationSec: 5,
        },
      ],
    };

    const project: ProjectRecord = {
      id: 'proj_stage7',
      title: 'Stage 7 Visual Check',
      description: 'Visual correspondence',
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
    project.stages.story_lab.status = 'Approved';
    project.stages.story_lab.approvedArtifactId = 'art_story7';
    project.stages.story_lab.approvedVersionId = 'ver_1';

    const png = await generateProceduralScenePng({
      projectId: project.id,
      sceneIndex: 1,
      title: 'Crossroads fog',
      genre: 'Містика',
      aspectRatio: '16:9',
    });

    const db = loadDb();
    db.projects = [project];
    db.artifacts = [
      {
        artifactId: 'art_story7',
        projectId: project.id,
        moduleId: 'story_lab',
        type: 'script',
        activeVersionId: 'ver_1',
        approvedVersionId: 'ver_1',
        updatedAt: now,
        versions: [
          {
            versionId: 'ver_1',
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

    // 1. Unrelated visual prompt (0 shared tokens) must produce mismatch & block approval
    const mismatchedVisual: VisualArtifactPayload = {
      styleBible: 'Neon synthwave anime studio',
      aspectRatio: '16:9',
      items: [
        {
          id: 'vis_1',
          sceneId: 'sc_1',
          sceneIndex: 1,
          description: 'Tropical beach surfboard cocktails sunny paradise ocean resort',
          styleBible: 'Neon synthwave anime studio',
          aspectRatio: '16:9',
          sourceType: 'generated_ai',
          mediaFileId: png.id,
          mediaUrl: png.url,
          mimeType: 'image/png',
          durationSec: 5,
        },
      ],
    };

    const corrMismatch = evaluateVisualScriptCorrespondence({ script, items: mismatchedVisual.items });
    assert.equal(corrMismatch.sceneReports[0].status, 'mismatch');
    assert.equal(corrMismatch.hasBlockingErrors, true);

    const rejectMismatchGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'visual_studio',
      payload: mismatchedVisual,
    });
    assert.equal(rejectMismatchGate.valid, false);
    assert.ok(rejectMismatchGate.missingItems.includes('scene_1'));

    // 2. Offline ComfyUI probe with allowPlaceholderFallback=false blocks AI image route
    const offlineProbes: EndpointProbeResult[] = [
      {
        key: 'image',
        backend: 'comfyui',
        url: 'http://127.0.0.1:8188',
        configured: true,
        online: false,
        capable: false,
        statusText: 'ECONNREFUSED',
        checkedAt: now,
      },
    ];
    const aiDecision = routeTask('image_generation', [], offlineProbes, false);
    assert.equal(aiDecision.allowed, false);
    assert.ok(aiDecision.blockedReason);

    // 3. Explicit procedural preview passes when matched prompt is restored
    const alignedVisual: VisualArtifactPayload = {
      styleBible: '35mm dark fog cinema',
      aspectRatio: '16:9',
      items: [
        {
          ...mismatchedVisual.items[0],
          description: 'Abandoned cobblestone crossroads engulfed in thick morning fog and dark forest',
          styleBible: '35mm dark fog cinema',
          sourceType: 'generated_local',
          modelUsed: 'Local Atmospheric Visual Renderer (PNG)',
        },
      ],
    };
    const alignedGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'visual_studio',
      payload: alignedVisual,
    });
    assert.equal(alignedGate.valid, true, `Unexpected validation failure: ${alignedGate.errors.join('; ')}`);
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});
