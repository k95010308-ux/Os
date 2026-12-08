import { ScriptScene, VoiceSegment, VoiceSegmentStatus } from './contracts';

export interface VoiceBatchSummary {
  totalEnabled: number;
  readyCount: number;
  pendingCount: number;
  queuedCount: number;
  generatingCount: number;
  errorCount: number;
  blockedCount: number;
  percentComplete: number;
  isComplete: boolean;
  missingSceneIndices: number[];
}

export function formatVoiceSegmentState(
  status?: VoiceSegmentStatus
): 'PENDING' | 'QUEUED' | 'GENERATING' | 'COMPLETED' | 'FAILED' | 'BLOCKED' {
  switch (status) {
    case 'ready':
      return 'COMPLETED';
    case 'queued':
      return 'QUEUED';
    case 'generating':
      return 'GENERATING';
    case 'error':
      return 'FAILED';
    case 'blocked':
      return 'BLOCKED';
    default:
      return 'PENDING';
  }
}

export function isVoiceoverEnabledScene(scene: Pick<ScriptScene, 'narration' | 'voiceoverEnabled'>): boolean {
  if (scene.voiceoverEnabled === false) return false;
  return Boolean(scene.narration && scene.narration.trim().length > 0);
}

export function syncVoiceSegmentsWithScript(params: {
  scenes: ScriptScene[];
  existingSegments: VoiceSegment[];
  voiceName: string;
  language: string;
  speed: number;
  intonation: string;
  style: string;
}): VoiceSegment[] {
  const { scenes, existingSegments, voiceName, language, speed, intonation, style } = params;

  return scenes.map((scene) => {
    const prev = existingSegments.find((s) => s.sceneId === scene.id || s.sceneIndex === scene.index);
    const scriptEnabled = isVoiceoverEnabledScene(scene);

    if (prev) {
      const isExcludedByUser = prev.voiceoverEnabled === false && prev.handledWithoutAudio === true;
      const enabled = isExcludedByUser ? false : scriptEnabled;
      const hasValidAudio = Boolean(
        prev.mediaFileId && prev.mediaUrl && (prev.fileSizeBytes === undefined || prev.fileSizeBytes > 0)
      );
      const status: VoiceSegmentStatus =
        prev.generationStatus === 'error'
          ? 'error'
          : prev.generationStatus === 'blocked'
            ? 'blocked'
            : prev.generationStatus === 'queued'
              ? 'queued'
              : hasValidAudio
                ? 'ready'
                : 'pending';
      return {
        ...prev,
        sceneId: scene.id,
        sceneIndex: scene.index,
        text: prev.text?.trim() ? prev.text : scene.narration,
        voiceoverEnabled: enabled,
        generationStatus: status,
      };
    }

    return {
      id: `vseg_${scene.id}`,
      sceneId: scene.id,
      sceneIndex: scene.index,
      text: scene.narration,
      voiceName,
      language,
      speed,
      intonation,
      style,
      volume: 1.0,
      voiceoverEnabled: scriptEnabled,
      generationStatus: 'pending',
      durationSec: scene.estimatedDurationSec || 8,
      providerUsed: 'Очікує озвучення',
    };
  });
}

export interface VoiceBatchOptions {
  isMediaAvailable?: (mediaFileId: string) => boolean;
}

function segmentHasValidAudio(seg: VoiceSegment, options?: VoiceBatchOptions): boolean {
  if (!seg.mediaFileId || !seg.mediaUrl) return false;
  if (seg.fileSizeBytes !== undefined && seg.fileSizeBytes <= 0) return false;
  if (seg.durationSec <= 0) return false;
  if (options?.isMediaAvailable && !options.isMediaAvailable(seg.mediaFileId)) {
    return false;
  }
  return true;
}

export function evaluateVoiceBatchCompleteness(
  segments: VoiceSegment[],
  options?: VoiceBatchOptions
): VoiceBatchSummary {
  const enabledSegments = segments.filter(
    (s) => s.voiceoverEnabled !== false && s.text.trim().length > 0
  );

  let readyCount = 0;
  let pendingCount = 0;
  let queuedCount = 0;
  let generatingCount = 0;
  let errorCount = 0;
  let blockedCount = 0;
  const missingSceneIndices: number[] = [];

  for (const seg of enabledSegments) {
    const hasAudio = segmentHasValidAudio(seg, options);

    if (seg.generationStatus === 'generating') {
      generatingCount += 1;
      missingSceneIndices.push(seg.sceneIndex);
    } else if (seg.generationStatus === 'queued') {
      queuedCount += 1;
      missingSceneIndices.push(seg.sceneIndex);
    } else if (seg.generationStatus === 'blocked') {
      blockedCount += 1;
      missingSceneIndices.push(seg.sceneIndex);
    } else if (seg.generationStatus === 'error') {
      errorCount += 1;
      missingSceneIndices.push(seg.sceneIndex);
    } else if (hasAudio) {
      readyCount += 1;
    } else {
      pendingCount += 1;
      missingSceneIndices.push(seg.sceneIndex);
    }
  }

  const totalEnabled = enabledSegments.length;
  const percentComplete = totalEnabled === 0 ? 0 : Math.round((readyCount / totalEnabled) * 100);
  const isComplete =
    totalEnabled > 0 &&
    readyCount === totalEnabled &&
    errorCount === 0 &&
    blockedCount === 0 &&
    generatingCount === 0 &&
    queuedCount === 0;

  return {
    totalEnabled,
    readyCount,
    pendingCount,
    queuedCount,
    generatingCount,
    errorCount,
    blockedCount,
    percentComplete,
    isComplete,
    missingSceneIndices,
  };
}

export function getUnfinishedSegmentsForResume(
  segments: VoiceSegment[],
  options?: VoiceBatchOptions
): VoiceSegment[] {
  return [...segments]
    .sort((a, b) => a.sceneIndex - b.sceneIndex)
    .filter((seg) => {
      if (seg.voiceoverEnabled === false || !seg.text.trim()) return false;
      const hasValidReady =
        seg.generationStatus !== 'error' &&
        seg.generationStatus !== 'blocked' &&
        segmentHasValidAudio(seg, options);
      return !hasValidReady;
    });
}

export function checkTtsLanguageCompatibility(params: {
  ttsBackend: string;
  language: string;
  allowHostedFreeTier: boolean;
}): { compatible: boolean; warning?: string } {
  const lang = params.language.trim().toLowerCase();
  const isUkrainian = lang.includes('укр') || lang.startsWith('uk');

  if (params.ttsBackend === 'kokoro_http' && isUkrainian) {
    return {
      compatible: false,
      warning:
        'Kokoro-82M офіційно НЕ підтримує українську мову (підтримує EN, JA, ZH, ES, FR, HI, IT, PT). Для української оберіть Piper (голоси uk_UA-ukrainian_tts / lada) або увімкніть опційний Hosted Free Tier.',
    };
  }

  if (params.ttsBackend === 'local_wav') {
    return {
      compatible: true,
      warning:
        'Local WAV Synth генерує тонові аудіоплейсхолдери для перевірки таймінгу (без вимови слів). Для реального мовлення підключіть Piper / Qwen3-TTS або увімкніть Hosted Free Tier.',
    };
  }

  if (params.ttsBackend === 'qwen3_tts_http' && isUkrainian) {
    return {
      compatible: true,
      warning:
        'Перевірте підтримані мови конкретної завантаженої ваги Qwen3-TTS (офіційні базові релізи фокусуються на EN/ZH/основних мовах; для української надійнішим локальним вибором є Piper uk_UA).',
    };
  }

  return { compatible: true };
}
