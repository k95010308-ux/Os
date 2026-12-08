import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cuesToSrt,
  cuesToVtt,
  formatSrtTime,
  generateSubtitleCuesFromScenes,
  splitTextIntoShortChunks,
  wrapSubtitleLines,
} from './subtitleUtils';

test('formatSrtTime formats seconds accurately including millisecond rollover', () => {
  assert.equal(formatSrtTime(65.25), '00:01:05,250');
  assert.equal(formatSrtTime(0), '00:00:00,000');
  assert.equal(formatSrtTime(1.9999), '00:00:02,000');
});

test('wrapSubtitleLines wraps into 2 lines without dropping trailing words', () => {
  const input = 'Hello world this is a long test sentence that wraps cleanly onto line two';
  const wrapped = wrapSubtitleLines(input, 42);
  const lines = wrapped.split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines.join(' '), input);
});

test('long narration splits into readable short subtitle chunks', () => {
  const longText =
    'У глибині старого маяка світло ніколи не згасало до кінця, навіть коли останній доглядач покинув острів назавжди.';
  const chunks = splitTextIntoShortChunks(longText, 50);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 50);
  }
});

test('generateSubtitleCuesFromScenes produces sequential SRT and VTT outputs synced with voice durations', () => {
  const cues = generateSubtitleCuesFromScenes(
    [
      {
        id: 's1',
        index: 1,
        title: 'Intro',
        narration: 'Ніч була тихою. Хвилі били у скелі без зупину.',
        visualPrompt: 'Lighthouse in fog',
        audioCue: 'Wind',
        estimatedDurationSec: 8,
      },
      {
        id: 's2',
        index: 2,
        title: 'Climb',
        narration: 'Сходи вели вгору.',
        visualPrompt: 'Spiral staircase',
        audioCue: 'Footsteps',
        estimatedDurationSec: 8,
      },
    ],
    { 1: 4.5, 2: 3.0 }
  );
  assert.ok(cues.length >= 3);
  for (let i = 1; i < cues.length; i++) {
    assert.ok(cues[i - 1].endSec <= cues[i].startSec + 0.01);
  }
  assert.equal(cues[cues.length - 1].endSec, 7.5);
  const srt = cuesToSrt(cues);
  const vtt = cuesToVtt(cues);
  assert.ok(srt.includes('-->'));
  assert.ok(vtt.startsWith('WEBVTT'));
});
