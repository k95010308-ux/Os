import { ScriptScene, SubtitleCue } from './contracts';

const MAX_CHARS_PER_LINE = 42;
const MAX_LINES_PER_CUE = 2;

export function wrapSubtitleLines(text: string, maxCharsPerLine = MAX_CHARS_PER_LINE): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';

  const lines: string[] = [];
  let currentLine = '';

  for (const word of words) {
    const candidate = currentLine ? `${currentLine} ${word}` : word;
    if (lines.length >= MAX_LINES_PER_CUE - 1) {
      // On the final line, keep appending remaining words instead of truncating them
      currentLine = candidate;
      continue;
    }
    if (candidate.length <= maxCharsPerLine) {
      currentLine = candidate;
    } else {
      if (currentLine) lines.push(currentLine);
      currentLine = word;
    }
  }
  if (currentLine) lines.push(currentLine);
  return lines.slice(0, MAX_LINES_PER_CUE).join('\n');
}

export function splitTextIntoShortChunks(text: string, maxCueChars = MAX_CHARS_PER_LINE * MAX_LINES_PER_CUE): string[] {
  const sentences = text
    .replace(/\n+/g, ' ')
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= maxCueChars) {
      chunks.push(sentence);
      continue;
    }
    const words = sentence.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= maxCueChars) {
        current = candidate;
      } else {
        if (current) chunks.push(current);
        current = word;
      }
    }
    if (current) chunks.push(current);
  }
  return chunks;
}

export function generateSubtitleCuesFromScenes(
  scenes: ScriptScene[],
  sceneDurationsSec?: Record<number, number>
): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  let cursorSec = 0;
  let cueIndex = 1;

  for (const scene of scenes) {
    const totalSceneDur = Math.max(2, sceneDurationsSec?.[scene.index] ?? scene.estimatedDurationSec ?? 8);
    const chunks = splitTextIntoShortChunks(scene.narration);
    if (chunks.length === 0) {
      cursorSec += totalSceneDur;
      continue;
    }

    const totalChars = chunks.reduce((sum, c) => sum + c.length, 0) || 1;
    let cumulativeChars = 0;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const startSec = Number((cursorSec + (cumulativeChars / totalChars) * totalSceneDur).toFixed(2));
      cumulativeChars += chunk.length;
      const rawEnd =
        i === chunks.length - 1
          ? cursorSec + totalSceneDur
          : cursorSec + (cumulativeChars / totalChars) * totalSceneDur;
      const endSec = Number(Math.max(startSec + 0.25, rawEnd).toFixed(2));

      cues.push({
        id: `cue_${cueIndex}`,
        index: cueIndex,
        startSec,
        endSec,
        text: wrapSubtitleLines(chunk),
      });
      cueIndex += 1;
    }
    cursorSec += totalSceneDur;
  }

  return cues;
}

export function formatSrtTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMs = Math.round(safe * 1000);
  const hrs = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function formatVttTime(seconds: number): string {
  return formatSrtTime(seconds).replace(',', '.');
}

export function cuesToSrt(cues: SubtitleCue[]): string {
  return cues
    .map((cue, idx) => `${idx + 1}\n${formatSrtTime(cue.startSec)} --> ${formatSrtTime(cue.endSec)}\n${cue.text}`)
    .join('\n\n')
    .trim() + (cues.length > 0 ? '\n' : '');
}

export function cuesToVtt(cues: SubtitleCue[]): string {
  const body = cues
    .map((cue, idx) => `${idx + 1}\n${formatVttTime(cue.startSec)} --> ${formatVttTime(cue.endSec)}\n${cue.text}`)
    .join('\n\n')
    .trim();
  return `WEBVTT\n\n${body}${cues.length > 0 ? '\n' : ''}`;
}
