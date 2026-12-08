import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkTtsLanguageCompatibility,
  evaluateVoiceBatchCompleteness,
  getUnfinishedSegmentsForResume,
  syncVoiceSegmentsWithScript,
} from './voiceBatchManager';
import { ScriptScene, VoiceSegment } from './contracts';

const SCENES: ScriptScene[] = [
  {
    id: 's1',
    index: 1,
    title: 'Intro',
    narration: 'Перша сцена тексту.',
    visualPrompt: 'Foggy coast',
    audioCue: 'Wind',
    estimatedDurationSec: 10,
  },
  {
    id: 's2',
    index: 2,
    title: 'Middle',
    narration: 'Друга сцена тексту.',
    visualPrompt: 'Lighthouse interior',
    audioCue: 'Creak',
    estimatedDurationSec: 12,
  },
  {
    id: 's3',
    index: 3,
    title: 'Silent visual transition',
    narration: '',
    visualPrompt: 'Waves',
    audioCue: 'Ocean',
    estimatedDurationSec: 4,
    voiceoverEnabled: false,
  },
];

test('syncVoiceSegmentsWithScript detects scenes and preserves completed audio', () => {
  const existing: VoiceSegment[] = [
    {
      id: 'vseg_s1',
      sceneId: 's1',
      sceneIndex: 1,
      text: 'Перша сцена тексту.',
      voiceName: 'uk_UA-lada',
      language: 'Українська',
      speed: 1,
      intonation: 'Calm',
      style: 'Documentary',
      volume: 1,
      mediaFileId: 'med_1',
      mediaUrl: '/api/media/med_1.wav',
      fileSizeBytes: 24000,
      durationSec: 10.2,
      providerUsed: 'Piper TTS',
      generationStatus: 'ready',
    },
  ];

  const synced = syncVoiceSegmentsWithScript({
    scenes: SCENES,
    existingSegments: existing,
    voiceName: 'uk_UA-lada',
    language: 'Українська',
    speed: 1,
    intonation: 'Calm',
    style: 'Documentary',
  });

  assert.equal(synced.length, 3);
  assert.equal(synced[0].generationStatus, 'ready');
  assert.equal(synced[1].generationStatus, 'pending');
  assert.equal(synced[2].voiceoverEnabled, false);

  const summaryBefore = evaluateVoiceBatchCompleteness(synced);
  assert.equal(summaryBefore.totalEnabled, 2);
  assert.equal(summaryBefore.readyCount, 1);
  assert.equal(summaryBefore.isComplete, false);
  assert.deepEqual(summaryBefore.missingSceneIndices, [2]);

  const toResume = getUnfinishedSegmentsForResume(synced);
  assert.deepEqual(toResume.map((s) => s.sceneIndex), [2]);
});

test('completeness check rejects empty/0-byte audio and passes only at 100% valid audio', () => {
  const segments: VoiceSegment[] = [
    {
      id: 'v1',
      sceneId: 's1',
      sceneIndex: 1,
      text: 'One',
      voiceName: 'v',
      language: 'uk',
      speed: 1,
      intonation: '',
      style: '',
      volume: 1,
      mediaFileId: 'm1',
      mediaUrl: '/api/media/1.wav',
      fileSizeBytes: 0, // Empty file invalid!
      durationSec: 5,
      providerUsed: 'Piper',
      generationStatus: 'ready',
    },
  ];
  assert.equal(evaluateVoiceBatchCompleteness(segments).isComplete, false);

  segments[0].fileSizeBytes = 10240;
  assert.equal(evaluateVoiceBatchCompleteness(segments).isComplete, true);
});

test('flags Kokoro as incompatible with Ukrainian narration', () => {
  const res = checkTtsLanguageCompatibility({
    ttsBackend: 'kokoro_http',
    language: 'Українська',
    allowHostedFreeTier: false,
  });
  assert.equal(res.compatible, false);
  assert.ok(res.warning?.includes('Piper'));
});
