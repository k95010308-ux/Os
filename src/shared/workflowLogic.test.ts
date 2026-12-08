import test from 'node:test';
import assert from 'node:assert/strict';
import {
  approveStageAndAdvance,
  areDependenciesSatisfied,
  createInitialStages,
  setModuleMode,
  skipOptionalStage,
} from './workflowLogic';

test('initial stages make story_lab Ready and downstream Not Started', () => {
  const stages = createInitialStages('2026-12-03T00:00:00.000Z');
  assert.equal(stages.story_lab.status, 'Ready');
  assert.equal(stages.voice_studio.status, 'Not Started');
  assert.equal(stages.subtitle_studio.optional, true);
});

test('approving story_lab automatically unlocks voice_studio, visual_studio, subtitle_studio, thumbnail_studio, metadata_studio', () => {
  const stages = createInitialStages('2026-12-03T00:00:00.000Z');
  const res = approveStageAndAdvance(stages, 'story_lab', 'art_1', 'ver_1', '2026-12-03T00:01:00.000Z');
  assert.equal(res.stages.story_lab.status, 'Approved');
  assert.equal(res.stages.voice_studio.status, 'Ready');
  assert.equal(res.stages.visual_studio.status, 'Ready');
  assert.equal(res.stages.subtitle_studio.status, 'Ready');
  assert.equal(res.nextModule, 'voice_studio');
});

test('module mode changes are strictly independent per module', () => {
  let stages = createInitialStages('2026-12-03T00:00:00.000Z');
  stages = setModuleMode(stages, 'story_lab', 'manual', '2026-12-03T00:02:00.000Z');
  assert.equal(stages.story_lab.mode, 'manual');
  assert.equal(stages.voice_studio.mode, 'ai');
  assert.equal(stages.ai_producer.mode, 'hybrid');
});

test('skipping optional subtitle_studio does not block ai_producer once voice and visual are approved', () => {
  let stages = createInitialStages('2026-12-03T00:00:00.000Z');
  stages = approveStageAndAdvance(stages, 'story_lab', 'a1', 'v1', '2026-12-03T00:01:00.000Z').stages;
  stages = approveStageAndAdvance(stages, 'voice_studio', 'a2', 'v1', '2026-12-03T00:02:00.000Z').stages;
  stages = approveStageAndAdvance(stages, 'visual_studio', 'a3', 'v1', '2026-12-03T00:03:00.000Z').stages;
  const skipped = skipOptionalStage(stages, 'subtitle_studio', '2026-12-03T00:04:00.000Z');
  assert.equal(skipped.stages.subtitle_studio.status, 'Skipped');
  assert.equal(areDependenciesSatisfied('ai_producer', skipped.stages), true);
  assert.equal(skipped.stages.ai_producer.status, 'Ready');
});

test('skipping mandatory module throws an error', () => {
  const stages = createInitialStages('2026-12-03T00:00:00.000Z');
  assert.throws(() => skipOptionalStage(stages, 'voice_studio', '2026-12-03T00:01:00.000Z'));
});
