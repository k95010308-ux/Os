import { ScriptArtifactPayload, VisualAssetItem } from './contracts';

export type VisualCorrespondenceStatus = 'aligned' | 'warning' | 'mismatch' | 'missing';

export interface SceneDimensionChecks {
  location: 'matched' | 'missing' | 'not_specified';
  atmosphere: 'matched' | 'missing' | 'not_specified';
  charactersOrSubjects: 'matched' | 'missing' | 'not_specified';
  eventsAndAction: 'matched' | 'missing' | 'not_specified';
}

export interface SceneVisualCorrespondence {
  sceneId: string;
  sceneIndex: number;
  sceneTitle: string;
  status: VisualCorrespondenceStatus;
  overlapRatio: number;
  matchedTokens: string[];
  dimensions: SceneDimensionChecks;
  missingDimensions: string[];
  message: string;
}

export interface VisualCorrespondenceReport {
  overallStatus: VisualCorrespondenceStatus;
  hasBlockingErrors: boolean;
  blockingErrors: string[];
  warnings: string[];
  continuityWarnings: string[];
  missingSceneIndices: number[];
  sceneReports: SceneVisualCorrespondence[];
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'over', 'under', 'near', 'that', 'this', 'are', 'was',
  'але', 'для', 'про', 'над', 'під', 'біля', 'через', 'після', 'перед', 'його', 'вона', 'вони', 'що', 'як',
  'або', 'також', 'коли', 'тут', 'там', 'дуже', 'вже', 'ще',
]);

const LOCATION_KEYWORDS = [
  'lighthouse', 'forest', 'village', 'road', 'crossroads', 'church', 'tower', 'room', 'house', 'street', 'sea',
  'coast', 'shore', 'cliff', 'sky', 'interior', 'hall', 'window', 'door', 'corridor', 'grove', 'cabin',
  'маяк', 'ліс', 'село', 'дорога', 'церква', 'вежа', 'кімната', 'будинок', 'вулиця', 'море', 'берег', 'скеля',
  'небо', 'вікно', 'двері', 'коридор', 'інтер', 'хата', 'подвір', 'міст', 'річка', 'поле', 'галявина',
];

const ATMOSPHERE_KEYWORDS = [
  'fog', 'mist', 'rain', 'storm', 'dark', 'shadow', 'light', 'glow', 'cold', 'overcast', 'wind', 'night', 'dawn',
  'dusk', 'silent', 'eerie', 'moody', 'muted', 'golden', 'grain', 'cinematic', 'warm', 'lantern',
  'туман', 'імла', 'дощ', 'шторм', 'тінь', 'темрява', 'світло', 'холод', 'вітер', 'ніч', 'світанок', 'сутінки',
  'тиша', 'моторош', 'атмосфер', 'ліхтар', 'хмар', 'дощов', 'містич', 'приглуш', 'контраст',
];

function extractMeaningfulTokens(text: string): string[] {
  const matches = (text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return Array.from(new Set(matches));
}

function hasAnyKeywordMatch(sourceTokens: string[], targetTokens: Set<string>, keywords: string[]): 'matched' | 'missing' | 'not_specified' {
  const expected = sourceTokens.filter((tok) => keywords.some((kw) => tok.includes(kw)));
  if (expected.length === 0) return 'not_specified';
  const hit = expected.some((tok) =>
    Array.from(targetTokens).some((t) => t === tok || t.includes(tok.slice(0, 4)))
  );
  return hit ? 'matched' : 'missing';
}

export function evaluateVisualScriptCorrespondence(params: {
  script: ScriptArtifactPayload;
  items: VisualAssetItem[];
}): VisualCorrespondenceReport {
  const { script, items } = params;
  const blockingErrors: string[] = [];
  const warnings: string[] = [];
  const continuityWarnings: string[] = [];
  const missingSceneIndices: number[] = [];
  const sceneReports: SceneVisualCorrespondence[] = [];

  const declaredAspectRatios = new Set(items.map((i) => i.aspectRatio).filter(Boolean));
  if (declaredAspectRatios.size > 1) {
    continuityWarnings.push(
      `Невідповідність формату кадру (aspect ratio) між сценами: ${Array.from(declaredAspectRatios).join(', ')}.`
    );
  }

  for (const scene of script.scenes || []) {
    const item = items.find((i) => i.sceneId === scene.id || i.sceneIndex === scene.index);
    if (!item) {
      missingSceneIndices.push(scene.index);
      const msg = `Visual Studio: відсутній кадр для сцени #${scene.index} ("${scene.title}").`;
      blockingErrors.push(msg);
      sceneReports.push({
        sceneId: scene.id,
        sceneIndex: scene.index,
        sceneTitle: scene.title,
        status: 'missing',
        overlapRatio: 0,
        matchedTokens: [],
        dimensions: {
          location: 'missing',
          atmosphere: 'missing',
          charactersOrSubjects: 'missing',
          eventsAndAction: 'missing',
        },
        missingDimensions: ['location', 'atmosphere', 'subjects', 'events'],
        message: msg,
      });
      continue;
    }

    const itemDesc = [
      item.description,
      item.directorPrompt,
      item.charactersNote,
      item.locationNote,
      item.atmosphereNote,
      item.styleBible,
    ]
      .filter(Boolean)
      .join(' ')
      .trim();

    if (!item.description?.trim() && !item.directorPrompt?.trim()) {
      const msg = `Visual Studio: сцена #${scene.index} ("${scene.title}") не має візуального опису чи промпту (порожній опис).`;
      blockingErrors.push(msg);
      missingSceneIndices.push(scene.index);
      sceneReports.push({
        sceneId: scene.id,
        sceneIndex: scene.index,
        sceneTitle: scene.title,
        status: 'mismatch',
        overlapRatio: 0,
        matchedTokens: [],
        dimensions: {
          location: 'missing',
          atmosphere: 'missing',
          charactersOrSubjects: 'missing',
          eventsAndAction: 'missing',
        },
        missingDimensions: ['description'],
        message: msg,
      });
      continue;
    }

    const expectedTokens = extractMeaningfulTokens(`${scene.title} ${scene.visualPrompt} ${scene.narration}`);
    const actualTokensList = extractMeaningfulTokens(itemDesc);
    const actualTokens = new Set(actualTokensList);
    const matchedTokens = expectedTokens.filter((tok) => actualTokens.has(tok));
    const overlapRatio = expectedTokens.length > 0 ? matchedTokens.length / expectedTokens.length : 1;

    const locationCheck = hasAnyKeywordMatch(expectedTokens, actualTokens, LOCATION_KEYWORDS);
    const atmosphereCheck = hasAnyKeywordMatch(expectedTokens, actualTokens, ATMOSPHERE_KEYWORDS);
    const narrationTokens = extractMeaningfulTokens(scene.narration);
    const visualPromptTokens = extractMeaningfulTokens(scene.visualPrompt);
    const subjectMatched =
      visualPromptTokens.length === 0
        ? 'not_specified'
        : visualPromptTokens.some((tok) => actualTokens.has(tok))
          ? 'matched'
          : 'missing';
    const eventMatched =
      narrationTokens.length === 0
        ? 'not_specified'
        : matchedTokens.length > 0 || narrationTokens.some((tok) => actualTokens.has(tok))
          ? 'matched'
          : 'missing';

    const dimensions: SceneDimensionChecks = {
      location: locationCheck,
      atmosphere: atmosphereCheck,
      charactersOrSubjects: subjectMatched,
      eventsAndAction: eventMatched,
    };

    const missingDimensions: string[] = [];
    if (dimensions.location === 'missing') missingDimensions.push('локація');
    if (dimensions.atmosphere === 'missing') missingDimensions.push('атмосфера');
    if (dimensions.charactersOrSubjects === 'missing') missingDimensions.push('персонажі/об’єкти');
    if (dimensions.eventsAndAction === 'missing') missingDimensions.push('подія/дія');

    if (item.sourceType === 'generated_local' && (item.modelUsed || '').toLowerCase().includes('procedural')) {
      warnings.push(
        `Сцена #${scene.index}: використано локальний процедурний PNG-рендер замість дифузійної моделі (FLUX/SDXL).`
      );
    }

    if (!item.styleBible?.trim()) {
      continuityWarnings.push(`Сцена #${scene.index}: не вказано styleBible для візуальної послідовності.`);
    }

    if (expectedTokens.length >= 3 && matchedTokens.length === 0) {
      const errMsg = `Visual Studio: сцена #${scene.index} ("${scene.title}") не відповідає сценарію (0 спільних ключових понять${missingDimensions.length ? `; бракує: ${missingDimensions.join(', ')}` : ''}). Оновіть промпт під сцену.`;
      blockingErrors.push(errMsg);
      missingSceneIndices.push(scene.index);
      sceneReports.push({
        sceneId: scene.id,
        sceneIndex: scene.index,
        sceneTitle: scene.title,
        status: 'mismatch',
        overlapRatio,
        matchedTokens,
        dimensions,
        missingDimensions,
        message: errMsg,
      });
      continue;
    }

    if (missingDimensions.length >= 2) {
      const warnMsg = `Сцена #${scene.index} ("${scene.title}"): частковий збіг, бажано уточнити (${missingDimensions.join(', ')}).`;
      warnings.push(warnMsg);
      sceneReports.push({
        sceneId: scene.id,
        sceneIndex: scene.index,
        sceneTitle: scene.title,
        status: 'warning',
        overlapRatio,
        matchedTokens,
        dimensions,
        missingDimensions,
        message: warnMsg,
      });
      continue;
    }

    sceneReports.push({
      sceneId: scene.id,
      sceneIndex: scene.index,
      sceneTitle: scene.title,
      status: 'aligned',
      overlapRatio,
      matchedTokens,
      dimensions,
      missingDimensions,
      message: `Узгоджено зі сценарієм (${matchedTokens.length} ключових збігів).`,
    });
  }

  let overallStatus: VisualCorrespondenceStatus = 'aligned';
  if (sceneReports.some((r) => r.status === 'missing')) {
    overallStatus = 'missing';
  } else if (sceneReports.some((r) => r.status === 'mismatch')) {
    overallStatus = 'mismatch';
  } else if (
    sceneReports.some((r) => r.status === 'warning') ||
    warnings.length > 0 ||
    continuityWarnings.length > 0
  ) {
    overallStatus = 'warning';
  }

  return {
    overallStatus,
    hasBlockingErrors: blockingErrors.length > 0,
    blockingErrors,
    warnings: [...warnings, ...continuityWarnings],
    continuityWarnings,
    missingSceneIndices,
    sceneReports,
  };
}
