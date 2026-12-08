import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MediaFileRecord,
  ProjectRecord,
  ScriptArtifactPayload,
  VoiceArtifactPayload,
  VoiceSegment,
} from '../../src/shared/contracts';
import {
  evaluateVoiceBatchCompleteness,
  formatVoiceSegmentState,
  getUnfinishedSegmentsForResume,
  syncVoiceSegmentsWithScript,
} from '../../src/shared/voiceBatchManager';
import { createInitialStages } from '../../src/shared/workflowLogic';
import { loadDb, resetDbCache, saveDb } from '../core/storage';
import { validateModuleApprovalServerSide } from '../core/artifactValidator';
import { generateAmbientAudioWav, probeMediaFile } from '../media/mediaProcessor';
import { resetProviderRuntimeStatesForTests, runWithProviderQuotaRetry } from './providerQueue';

function createIsolatedRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-stage3-test-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  return dir;
}

function cleanupIsolatedRoot(dir: string): void {
  resetDbCache();
  delete process.env.CREATOR_OS_DATA_ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
}

test('Stage 3: 8-scene batch preserves completed scenes across 429/blocked pause and blocks partial approval until FFprobe-valid 8/8', async () => {
  const tmpDir = createIsolatedRoot();
  resetProviderRuntimeStatesForTests();

  try {
    const now = new Date().toISOString();
    const scenes = Array.from({ length: 8 }, (_, idx) => ({
      id: `sc_${idx + 1}`,
      index: idx + 1,
      title: `Scene ${idx + 1}`,
      narration: `Narration text for scene number ${idx + 1}.`,
      visualPrompt: `Atmospheric shot for scene ${idx + 1}`,
      audioCue: 'wind',
      estimatedDurationSec: 2,
      voiceoverEnabled: true,
    }));

    const scriptPayload: ScriptArtifactPayload = {
      idea: 'Eight scenes test',
      concept: 'Full 8 scene voice batch integrity test scenario.',
      genre: 'Documentary',
      audience: 'General',
      language: 'uk',
      narrativeStyle: 'Calm',
      targetDurationMin: 2,
      structureNotes: 'Standard',
      scenes,
    };

    const project: ProjectRecord = {
      id: 'proj_stage3_test',
      title: 'Stage 3 Control',
      description: 'Batch voice control project',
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

    const db = loadDb();
    db.projects = [project];
    db.artifacts = [
      {
        artifactId: 'art_story_3',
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
            payload: scriptPayload,
          },
        ],
      },
    ];
    saveDb(db);

    let segments: VoiceSegment[] = syncVoiceSegmentsWithScript({
      scenes,
      existingSegments: [],
      voiceName: 'uk_UA-ukrainian_tts-medium',
      language: 'uk',
      speed: 1.0,
      intonation: 'Calm',
      style: 'Documentary',
    });
    assert.equal(segments.length, 8);
    assert.equal(formatVoiceSegmentState(segments[0].generationStatus), 'PENDING');

    // Generate valid WAVs for scenes 1..3
    const generatedMedia: MediaFileRecord[] = [];
    for (let i = 0; i < 3; i++) {
      const media = await generateAmbientAudioWav({
        projectId: project.id,
        preset: 'voice_tone',
        durationSec: 2,
        label: `scene_${i + 1}`,
      });
      generatedMedia.push(media);
      const mediaPath = path.join(tmpDir, 'media', media.filename);
      const probe = await probeMediaFile(mediaPath);
      assert.equal(probe.hasAudio, true);
      assert.ok(probe.durationSec > 0);

      segments[i] = {
        ...segments[i],
        mediaFileId: media.id,
        mediaUrl: media.url,
        fileSizeBytes: media.sizeBytes,
        durationSec: probe.durationSec,
        generationStatus: 'ready',
        audioVerifiedByFfprobe: true,
        providerUsed: 'Test WAV',
      };
    }

    // Scene 4 hits HTTP 429 in provider queue; remaining 5..8 become blocked
    await assert.rejects(
      runWithProviderQuotaRetry({
        providerId: 'gemini-hosted-free',
        modelId: 'gemini-3.8-flash-lite-tts',
        maxRetries: 0,
        fn: async () => {
          throw new Error('HTTP 429 RESOURCE_EXHAUSTED retryDelay: "42s"');
        },
      }),
      /429/
    );
    segments[3] = { ...segments[3], generationStatus: 'blocked', blockedReason: 'HTTP 429 cooldown 42s' };
    for (let i = 4; i < 8; i++) {
      segments[i] = { ...segments[i], generationStatus: 'blocked', blockedReason: 'Halted by 429' };
    }

    const partialSummary = evaluateVoiceBatchCompleteness(segments);
    assert.equal(partialSummary.readyCount, 3);
    assert.equal(partialSummary.blockedCount, 5);
    assert.equal(partialSummary.isComplete, false);
    assert.deepEqual(partialSummary.missingSceneIndices, [4, 5, 6, 7, 8]);

    // Resume queue must ONLY include unfinished scenes 4..8, never 1..3
    const resume = getUnfinishedSegmentsForResume(segments);
    assert.deepEqual(
      resume.map((s) => s.sceneIndex),
      [4, 5, 6, 7, 8]
    );

    // Partial approval strictly rejected on server
    const partialGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'voice_studio',
      payload: {
        segments,
        totalDurationSec: 6,
        voiceCatalogId: 'uk_UA-ukrainian_tts-medium',
      } as VoiceArtifactPayload,
    });
    assert.equal(partialGate.valid, false);
    assert.ok(partialGate.errors.length >= 1);

    // Finish remaining scenes 4..8
    for (let i = 3; i < 8; i++) {
      const media = await generateAmbientAudioWav({
        projectId: project.id,
        preset: 'voice_tone',
        durationSec: 2,
        label: `scene_${i + 1}`,
      });
      segments[i] = {
        ...segments[i],
        mediaFileId: media.id,
        mediaUrl: media.url,
        fileSizeBytes: media.sizeBytes,
        durationSec: media.durationSec || 2,
        generationStatus: 'ready',
        audioVerifiedByFfprobe: true,
        blockedReason: undefined,
        errorMessage: undefined,
        providerUsed: 'Test WAV',
      };
    }

    const fullSummary = evaluateVoiceBatchCompleteness(segments);
    assert.equal(fullSummary.readyCount, 8);
    assert.equal(fullSummary.isComplete, true);

    const fullGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'voice_studio',
      payload: {
        segments,
        totalDurationSec: 16,
        voiceCatalogId: 'uk_UA-ukrainian_tts-medium',
      } as VoiceArtifactPayload,
    });
    assert.equal(fullGate.valid, true, `Unexpected validation errors: ${fullGate.errors.join('; ')}`);

    // Corrupt scene 1 file on disk and verify FFprobe approval gate blocks it
    const scene1Path = path.join(tmpDir, 'media', generatedMedia[0].filename);
    fs.writeFileSync(scene1Path, Buffer.from('not-a-valid-wav-file'));
    const corruptGate = await validateModuleApprovalServerSide({
      db: loadDb(),
      project,
      moduleId: 'voice_studio',
      payload: {
        segments,
        totalDurationSec: 16,
        voiceCatalogId: 'uk_UA-ukrainian_tts-medium',
      } as VoiceArtifactPayload,
    });
    assert.equal(corruptGate.valid, false);
    assert.ok(corruptGate.errors.some((e) => e.includes('FFprobe')));
  } finally {
    cleanupIsolatedRoot(tmpDir);
  }
});
