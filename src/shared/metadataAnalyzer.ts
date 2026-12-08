import { MetadataAnalysisResult, ScriptArtifactPayload, VideoChapter } from './contracts';

function parseTimestampToSeconds(ts: string): number | null {
  const match = ts.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  if (match[3] !== undefined) {
    const h = Number(match[1]);
    const m = Number(match[2]);
    const s = Number(match[3]);
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
  }
  const m = Number(match[1]);
  const s = Number(match[2]);
  if (s >= 60) return null;
  return m * 60 + s;
}

export function analyzeMetadata(params: {
  title: string;
  description: string;
  keywords: string[];
  chapters: VideoChapter[];
  script?: ScriptArtifactPayload | null;
}): MetadataAnalysisResult {
  const title = params.title.trim();
  const titleLength = title.length;
  let titleStatus: 'optimal' | 'short' | 'too_long' = 'optimal';
  if (titleLength < 25) titleStatus = 'short';
  else if (titleLength > 70) titleStatus = 'too_long';

  const words = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3);

  const counts = new Map<string, number>();
  for (const w of words) {
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  const duplicateWords = Array.from(counts.entries())
    .filter(([, count]) => count > 1)
    .map(([word]) => word);

  const chapterErrors: string[] = [];
  if (params.chapters.length > 0) {
    const firstSec = parseTimestampToSeconds(params.chapters[0].timestamp);
    if (firstSec !== 0) {
      chapterErrors.push('Перша глава YouTube повинна починатися з 00:00.');
    }
    let prevSec = -1;
    for (let i = 0; i < params.chapters.length; i++) {
      const ch = params.chapters[i];
      const sec = parseTimestampToSeconds(ch.timestamp);
      if (sec === null) {
        chapterErrors.push(`Некоректний формат часу у главі "${ch.title || i + 1}".`);
      } else {
        if (sec <= prevSec && i > 0) {
          chapterErrors.push(`Час глави "${ch.title}" (${ch.timestamp}) має бути більшим за попередню.`);
        }
        prevSec = sec;
      }
      if (!ch.title.trim()) {
        chapterErrors.push(`Глава #${i + 1} не має назви.`);
      }
    }
    if (params.chapters.length < 3) {
      chapterErrors.push('YouTube вимагає щонайменше 3 глави для відображення таймкодів.');
    }
  }

  const fullText = `${title} ${params.description}`.toLowerCase();
  const matchedKeywords = params.keywords.filter((k) => k.trim() && fullText.includes(k.trim().toLowerCase()));
  const keywordCoveragePercent =
    params.keywords.length > 0 ? Math.round((matchedKeywords.length / params.keywords.length) * 100) : 0;

  let readabilityScore = 100;
  if (titleStatus !== 'optimal') readabilityScore -= 15;
  if (duplicateWords.length > 0) readabilityScore -= duplicateWords.length * 10;
  if (params.description.trim().length < 80) readabilityScore -= 20;
  if (chapterErrors.length > 0) readabilityScore -= 15;
  readabilityScore = Math.max(10, Math.min(100, readabilityScore));

  const warnings: string[] = [];
  if (titleStatus === 'short') warnings.push('Назва закоротка (< 25 символів). Додайте більше контексту.');
  if (titleStatus === 'too_long') warnings.push('Назва задовга (> 70 символів) і може обрізатися у стрічці YouTube.');
  if (duplicateWords.length > 0) warnings.push(`Виявлено повтори слів у назві: ${duplicateWords.join(', ')}.`);
  if (params.description.trim().length < 80) warnings.push('Опис відео занадто короткий для повноцінної індексації.');
  if (params.script) {
    const scriptSample = `${params.script.idea} ${params.script.concept}`.toLowerCase();
    const titleTokens = words.filter((w) => scriptSample.includes(w));
    if (words.length > 0 && titleTokens.length === 0) {
      warnings.push('Назва не містить ключових понять із затвердженого сценарію.');
    }
  }

  return {
    titleLength,
    titleStatus,
    readabilityScore,
    duplicateWords,
    chaptersValid: chapterErrors.length === 0,
    chapterErrors,
    keywordCoveragePercent,
    warnings,
  };
}
