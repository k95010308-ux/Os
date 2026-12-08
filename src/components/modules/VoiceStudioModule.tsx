import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Layers,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Upload,
  Volume2,
} from 'lucide-react';
import {
  ProjectRecord,
  ScriptArtifactPayload,
  VoiceArtifactPayload,
  VoiceSegment,
} from '../../shared/contracts';
import {
  checkTtsLanguageCompatibility,
  evaluateVoiceBatchCompleteness,
  formatVoiceSegmentState,
  getUnfinishedSegmentsForResume,
  syncVoiceSegmentsWithScript,
} from '../../shared/voiceBatchManager';
import { evaluateProviderCapabilities } from '../../shared/providerCapabilities';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from '../../shared/httpResponse';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

const VOICE_CATALOG = [
  { id: 'uk_UA-ukrainian_tts-medium', name: 'Piper UK — Ukrainian TTS Medium (Локально)' },
  { id: 'uk_UA-lada-x_low', name: 'Piper UK — Lada (Локально, легкий CPU)' },
  { id: 'Charon', name: 'Charon — Глибокий оповідач (Hosted Optional / Multi)' },
  { id: 'Fenrir', name: 'Fenrir — Драматичний баритон (Hosted Optional / Multi)' },
  { id: 'Kore', name: 'Kore — Чіткий студійний голос (Hosted Optional / Multi)' },
  { id: 'af_heart', name: 'Kokoro af_heart — English ONLY (без української)' },
];

export const VoiceStudioModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { data, t, getApprovedPayload, getActivePayload, getProjectContext, saveModuleVersion, uploadMediaFile, notify } = useCreator();
  const stage = project.stages.voice_studio;
  const approvedScript = getApprovedPayload<ScriptArtifactPayload>(project.id, 'story_lab');
  const existingVoice = getActivePayload<VoiceArtifactPayload>(project.id, 'voice_studio');
  const projectContext = useMemo(() => getProjectContext(project.id), [getProjectContext, project.id]);

  const [voiceName, setVoiceName] = useState(
    existingVoice?.voiceCatalogId ||
      data?.settings.routing.localEndpoints.ttsVoiceId ||
      'uk_UA-ukrainian_tts-medium'
  );
  const [language, setLanguage] = useState(approvedScript?.language || project.settings.defaultLanguage);
  const [speed, setSpeed] = useState(1.0);
  const [intonation, setIntonation] = useState('Спокійна, напружена з паузами');
  const [style, setStyle] = useState('Atmospheric narrator');
  const [segments, setSegments] = useState<VoiceSegment[]>(existingVoice?.segments || []);
  const [combinedUrl, setCombinedUrl] = useState<string | undefined>(existingVoice?.combinedMediaUrl);
  const [combinedFileId, setCombinedFileId] = useState<string | undefined>(existingVoice?.combinedMediaFileId);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchPaused, setBatchPaused] = useState(false);
  const [cooldownSec, setCooldownSec] = useState<number>(0);
  const [cooldownMessage, setCooldownMessage] = useState<string | null>(null);
  const [autoResumeAfterCooldown, setAutoResumeAfterCooldown] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  const segmentsRef = useRef<VoiceSegment[]>(segments);
  segmentsRef.current = segments;
  const batchPausedRef = useRef<boolean>(false);
  const lastBatchModeRef = useRef<boolean>(false);
  const autoResumedOnceRef = useRef<boolean>(false);

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSec]);

  // Sync Voice Studio state when switching projects, loading saved artifact, or updating approved Story Lab script
  useEffect(() => {
    setValidationErrors([]);
    setCooldownSec(0);
    setCooldownMessage(null);
    setLanguage(approvedScript?.language || project.settings.defaultLanguage);
    setCombinedUrl(existingVoice?.combinedMediaUrl);
    setCombinedFileId(existingVoice?.combinedMediaFileId);
    if (existingVoice?.voiceCatalogId) {
      setVoiceName(existingVoice.voiceCatalogId);
    }

    if (approvedScript) {
      const synced = syncVoiceSegmentsWithScript({
        scenes: approvedScript.scenes,
        existingSegments: existingVoice?.segments || [],
        voiceName: existingVoice?.voiceCatalogId || voiceName,
        language: approvedScript.language || project.settings.defaultLanguage,
        speed,
        intonation,
        style,
      });
      setSegments(synced);
    } else {
      setSegments(existingVoice?.segments || []);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, existingVoice, approvedScript]);

  const syncFromScript = () => {
    if (!approvedScript) return;
    const synced = syncVoiceSegmentsWithScript({
      scenes: approvedScript.scenes,
      existingSegments: segmentsRef.current,
      voiceName,
      language,
      speed,
      intonation,
      style,
    });
    setSegments(synced);
    notify('info', 'Сцени синхронізовано зі сценарієм зі збереженням уже озвучених фрагментів.');
  };

  const deriveAttribution = (segs: VoiceSegment[]) => {
    const readySegs = segs.filter((s) => s.voiceoverEnabled !== false && s.mediaFileId);
    const hasPlaceholder = readySegs.some(
      (s) =>
        s.modelId === 'local-wav-synth' ||
        (s.providerUsed || '').toLowerCase().includes('wav') ||
        (s.providerUsed || '').toLowerCase().includes('placeholder')
    );
    const lastSeg = readySegs[readySegs.length - 1];
    return {
      providerId: lastSeg?.providerId,
      modelId: lastSeg?.modelId,
      modelUsed: lastSeg?.providerUsed || voiceName,
      modelVersion: lastSeg?.modelVersion,
      fallbackUsed: hasPlaceholder,
      fallbackReason: hasPlaceholder
        ? 'Принаймні один сегмент згенеровано як тоновий WAV-плейсхолдер (лише для таймінгу).'
        : undefined,
    };
  };

  const isMediaAvailable = React.useCallback(
    (mediaFileId: string): boolean => {
      const map = data?.mediaHealthMap;
      if (!map || !(mediaFileId in map)) return true;
      return Boolean(map[mediaFileId].existsOnDisk && map[mediaFileId].integrityOk);
    },
    [data?.mediaHealthMap]
  );

  const persistProgressImmediately = async (
    nextSegments: VoiceSegment[],
    overrideCombined?: { fileId?: string; url?: string }
  ) => {
    const completeness = evaluateVoiceBatchCompleteness(nextSegments, { isMediaAvailable });
    const attr = deriveAttribution(nextSegments);
    await saveModuleVersion<VoiceArtifactPayload>({
      projectId: project.id,
      moduleId: 'voice_studio',
      type: 'audio_voice',
      label: `${voiceName} · Прогрес (${completeness.readyCount}/${completeness.totalEnabled})`,
      payload: {
        segments: nextSegments,
        combinedMediaFileId: overrideCombined?.fileId ?? combinedFileId,
        combinedMediaUrl: overrideCombined?.url ?? combinedUrl,
        totalDurationSec: nextSegments.reduce((sum, s) => sum + (s.durationSec || 0), 0),
        voiceCatalogId: voiceName,
        ttsProviderId: attr.providerId,
        completenessVerified: completeness.isComplete,
      },
      approve: false,
      replaceLatestCandidate: true,
      ...attr,
    });
  };

  const toggleHandledWithoutAudio = async (seg: VoiceSegment) => {
    const currentlyDisabled = seg.voiceoverEnabled === false;
    const nextSegments = segmentsRef.current.map((item) =>
      item.id === seg.id
        ? {
            ...item,
            voiceoverEnabled: currentlyDisabled,
            handledWithoutAudio: !currentlyDisabled,
            skippedVoiceReason: !currentlyDisabled ? 'Виключено користувачем (сцена без озвучення)' : undefined,
            generationStatus: currentlyDisabled
              ? item.mediaFileId
                ? ('ready' as const)
                : ('pending' as const)
              : item.generationStatus,
            errorMessage: undefined,
            blockedReason: undefined,
          }
        : item
    );
    setSegments(nextSegments);
    segmentsRef.current = nextSegments;
    setValidationErrors([]);
    await persistProgressImmediately(nextSegments);
    notify(
      'info',
      currentlyDisabled
        ? `Сцена #${seg.sceneIndex} повернена до черги озвучення.`
        : `Сцену #${seg.sceneIndex} позначено як «Без озвучення».`
    );
  };

  const synthesizeSegment = async (
    seg: VoiceSegment,
    useLocalFallback = false,
    persistAfter = true
  ): Promise<{ ok: boolean; isRateLimit?: boolean; blocked?: boolean; retryAfterSec?: number; message?: string }> => {
    if (seg.voiceoverEnabled === false || !seg.text.trim()) return { ok: true };
    setBusyId(seg.id);
    setValidationErrors([]);
    setSegments((prev) =>
      prev.map((item) =>
        item.id === seg.id
          ? { ...item, generationStatus: 'generating', errorMessage: undefined, blockedReason: undefined }
          : item
      )
    );

    try {
      const res = await fetch('/api/modules/voice-studio/synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          sceneIndex: seg.sceneIndex,
          text: seg.text,
          voiceName,
          language,
          style: `${style}, ${intonation}`,
          speed,
          label: `scene_${seg.sceneIndex}_voice`,
          useLocalFallback,
        }),
      });
      const parsed = await readJsonResponseSafely<any>(res);
      const json = parsed.data;
      if (!res.ok || !json?.mediaFile) {
        const errMsg = extractErrorMessageFromSafeJson(parsed, 'Помилка синтезу');
        const isRateLimit = res.status === 429 || Boolean(json?.isRateLimit);
        const isBlocked = isRateLimit || res.status === 503 || Boolean(json?.blocked);
        const retryAfterSec =
          typeof json?.retryAfterSec === 'number' ? json.retryAfterSec : isRateLimit ? 30 : undefined;
        const failedSegments = segmentsRef.current.map((item) =>
          item.id === seg.id
            ? {
                ...item,
                generationStatus: isBlocked ? ('blocked' as const) : ('error' as const),
                errorMessage: errMsg,
                blockedReason: isBlocked ? errMsg : undefined,
                retryCount: (item.retryCount || 0) + 1,
              }
            : item
        );
        setSegments(failedSegments);
        segmentsRef.current = failedSegments;
        if (persistAfter) {
          await persistProgressImmediately(failedSegments);
        }
        notify('error', `Сцена #${seg.sceneIndex}: ${errMsg}`);
        return { ok: false, isRateLimit, blocked: isBlocked, retryAfterSec, message: errMsg };
      }

      const nextSegments = segmentsRef.current.map((item) =>
        item.id === seg.id
          ? {
              ...item,
              mediaFileId: json.mediaFile.id,
              mediaUrl: json.mediaFile.url,
              fileSizeBytes: json.mediaFile.sizeBytes,
              durationSec: json.mediaFile.durationSec || item.durationSec,
              providerUsed: json.providerUsed,
              providerId: json.providerId,
              modelId: json.modelId,
              modelVersion: json.modelVersion,
              taskId: json.jobId,
              audioVerifiedByFfprobe: Boolean(json.ffprobeVerified ?? true),
              generationStatus: 'ready' as const,
              errorMessage: undefined,
              blockedReason: undefined,
              voiceName,
              language,
              speed,
              intonation,
              style,
            }
          : item
      );
      setSegments(nextSegments);
      segmentsRef.current = nextSegments;
      setCooldownMessage(null);

      if (persistAfter) {
        await persistProgressImmediately(nextSegments);
      }
      notify('success', `Сцена #${seg.sceneIndex} озвучена (${json.providerUsed})`);
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Помилка озвучення';
      const failedSegments = segmentsRef.current.map((item) =>
        item.id === seg.id
          ? { ...item, generationStatus: 'error' as const, errorMessage: message }
          : item
      );
      setSegments(failedSegments);
      segmentsRef.current = failedSegments;
      if (persistAfter) {
        await persistProgressImmediately(failedSegments);
      }
      notify('error', `Сцена #${seg.sceneIndex}: ${message}`);
      return { ok: false, message };
    } finally {
      setBusyId(null);
    }
  };

  const synthesizeQueue = async (targets: VoiceSegment[], useLocalFallback = false) => {
    const queueIds = new Set(targets.filter((s) => s.voiceoverEnabled !== false && s.text.trim()).map((s) => s.id));
    if (queueIds.size === 0) {
      notify('info', 'Усі активні сцени озвучення уже готові.');
      return;
    }

    lastBatchModeRef.current = useLocalFallback;
    batchPausedRef.current = false;
    setBatchPaused(false);
    setBatchRunning(true);
    setCooldownMessage(null);
    autoResumedOnceRef.current = false;

    // Mark remaining target items cleanly as QUEUED before starting sequential execution
    const queuedInitial = segmentsRef.current.map((item) =>
      queueIds.has(item.id)
        ? { ...item, generationStatus: 'queued' as const, errorMessage: undefined, blockedReason: undefined }
        : item
    );
    setSegments(queuedInitial);
    segmentsRef.current = queuedInitial;

    try {
      const orderedTargets = queuedInitial.filter((s) => queueIds.has(s.id)).sort((a, b) => a.sceneIndex - b.sceneIndex);

      for (let i = 0; i < orderedTargets.length; i++) {
        if (batchPausedRef.current) {
          notify('info', 'Чергу озвучення поставлено на паузу. Завершені сцени збережено.');
          break;
        }
        const seg = orderedTargets[i];
        const result = await synthesizeSegment(seg, useLocalFallback, true);
        if (!result.ok && (result.isRateLimit || result.blocked)) {
          const wait = result.isRateLimit ? result.retryAfterSec || 30 : 0;
          const remainingIds = new Set(orderedTargets.slice(i + 1).map((s) => s.id));
          if (remainingIds.size > 0) {
            const halted = segmentsRef.current.map((item) =>
              remainingIds.has(item.id)
                ? {
                    ...item,
                    generationStatus: 'blocked' as const,
                    blockedReason: result.message || 'Чергу зупинено через блокування або квоту провайдера.',
                  }
                : item
            );
            setSegments(halted);
            segmentsRef.current = halted;
            await persistProgressImmediately(halted);
          }

          if (result.isRateLimit) {
            setCooldownSec(wait);
          }
          setCooldownMessage(
            result.message ||
              `Пакет зупинено на сцені #${seg.sceneIndex} (${result.isRateLimit ? 'HTTP 429' : 'BLOCKED/OFFLINE'}). Завершені сцени збережено.`
          );
          break;
        }
      }
    } finally {
      setBatchRunning(false);
    }
  };

  // Optional single-cycle auto-resume when user enables auto-resume and cooldown reaches 0
  useEffect(() => {
    if (
      autoResumeAfterCooldown &&
      cooldownSec === 0 &&
      cooldownMessage &&
      !batchRunning &&
      !batchPaused &&
      !autoResumedOnceRef.current
    ) {
      const remaining = getUnfinishedSegmentsForResume(segmentsRef.current, { isMediaAvailable });
      if (remaining.length > 0) {
        autoResumedOnceRef.current = true;
        void synthesizeQueue(remaining, lastBatchModeRef.current);
      }
    }
  }, [autoResumeAfterCooldown, batchPaused, batchRunning, cooldownMessage, cooldownSec, isMediaAvailable]);

  const handleTrimSegment = async (seg: VoiceSegment) => {
    if (!seg.mediaUrl) return;
    setBusyId(seg.id);
    try {
      const filename = seg.mediaUrl.split('/').pop();
      const res = await fetch('/api/modules/voice-studio/edit-audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          filename,
          startSec: seg.trimStartSec ?? 0,
          durationSec: seg.trimEndSec ? Math.max(1, seg.trimEndSec - (seg.trimStartSec ?? 0)) : undefined,
          volume: seg.volume,
          outputLabel: `trimmed_scene_${seg.sceneIndex}`,
        }),
      });
      const parsed = await readJsonResponseSafely<{ mediaFile?: any; error?: string }>(res);
      if (!res.ok || !parsed.data?.mediaFile) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка обробки аудіо'));
      }
      const json = parsed.data;
      const next = segmentsRef.current.map((item) =>
        item.id === seg.id
          ? {
              ...item,
              mediaFileId: json.mediaFile.id,
              mediaUrl: json.mediaFile.url,
              fileSizeBytes: json.mediaFile.sizeBytes,
              durationSec: json.mediaFile.durationSec || item.durationSec,
              audioVerifiedByFfprobe: true,
              generationStatus: 'ready' as const,
            }
          : item
      );
      setSegments(next);
      await persistProgressImmediately(next);
      notify('success', `Фрагмент #${seg.sceneIndex} обрізано та нормалізовано`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка обробки');
    } finally {
      setBusyId(null);
    }
  };

  const handleMergeAll = async () => {
    const readyFiles = segments.map((s) => s.mediaUrl?.split('/').pop()).filter(Boolean) as string[];
    if (readyFiles.length === 0) {
      notify('error', 'Спочатку створіть або завантажте аудіо для фрагментів.');
      return;
    }
    setBusyId('merge');
    try {
      const res = await fetch('/api/modules/voice-studio/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          filenames: readyFiles,
          outputLabel: `${project.title}_voiceover`,
        }),
      });
      const parsed = await readJsonResponseSafely<{ mediaFile?: any; error?: string }>(res);
      if (!res.ok || !parsed.data?.mediaFile) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка об’єднання аудіо'));
      }
      const json = parsed.data;
      setCombinedFileId(json.mediaFile.id);
      setCombinedUrl(json.mediaFile.url);
      await persistProgressImmediately(segmentsRef.current, {
        fileId: json.mediaFile.id,
        url: json.mediaFile.url,
      });
      notify('success', `Об’єднано ${readyFiles.length} фрагментів у майстер-доріжку`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка об’єднання');
    } finally {
      setBusyId(null);
    }
  };

  const handleUploadForSegment = async (segId: string, file: File) => {
    setBusyId(segId);
    try {
      const mediaFile = await uploadMediaFile(project.id, 'audio', file, file.name);
      const next = segmentsRef.current.map((s) =>
        s.id === segId
          ? {
              ...s,
              mediaFileId: mediaFile.id,
              mediaUrl: mediaFile.url,
              fileSizeBytes: mediaFile.sizeBytes,
              durationSec: mediaFile.durationSec || s.durationSec,
              providerUsed: 'Завантажено користувачем',
              audioVerifiedByFfprobe: Boolean(mediaFile.durationSec && mediaFile.durationSec > 0),
              generationStatus: 'ready' as const,
              errorMessage: undefined,
              blockedReason: undefined,
            }
          : s
      );
      setSegments(next);
      await persistProgressImmediately(next);
      notify('success', `Файл ${file.name} прив’язано до фрагмента`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка завантаження');
    } finally {
      setBusyId(null);
    }
  };

  const completeness = useMemo(
    () => evaluateVoiceBatchCompleteness(segments, { isMediaAvailable }),
    [isMediaAvailable, segments]
  );
  const unfinishedQueue = useMemo(
    () => getUnfinishedSegmentsForResume(segments, { isMediaAvailable }),
    [isMediaAvailable, segments]
  );
  const failedOrBlockedQueue = useMemo(
    () =>
      unfinishedQueue.filter((s) => s.generationStatus === 'error' || s.generationStatus === 'blocked'),
    [unfinishedQueue]
  );
  const langCheck = useMemo(
    () =>
      checkTtsLanguageCompatibility({
        ttsBackend: data?.settings.routing.localEndpoints.ttsBackend || 'piper_http',
        language,
        allowHostedFreeTier: Boolean(data?.settings.routing.allowHostedFreeTier),
      }),
    [data?.settings.routing.allowHostedFreeTier, data?.settings.routing.localEndpoints.ttsBackend, language]
  );
  const ttsCapEval = useMemo(
    () =>
      evaluateProviderCapabilities(data?.models || [], {
        operation: 'voice_tts',
        language,
        requireIntelligibleSpeech: true,
      }),
    [data?.models, language]
  );

  const attr = useMemo(() => deriveAttribution(segments), [segments, voiceName]);

  const buildPayload = (): VoiceArtifactPayload => ({
    segments,
    combinedMediaFileId: combinedFileId,
    combinedMediaUrl: combinedUrl,
    totalDurationSec: segments.reduce((sum, s) => sum + (s.durationSec || 0), 0),
    voiceCatalogId: voiceName,
    ttsProviderId: attr.providerId,
    completenessVerified: completeness.isComplete,
  });

  const handleSaveOrApprove = async (approve: boolean) => {
    setValidationErrors([]);
    const res = await saveModuleVersion({
      projectId: project.id,
      moduleId: 'voice_studio',
      type: 'audio_voice',
      label: approve
        ? `${voiceName} · Затверджено (100%)`
        : `${voiceName} · Варіант (${completeness.readyCount}/${completeness.totalEnabled})`,
      payload: buildPayload(),
      approve,
      ...attr,
      operation: 'voice_tts',
      generationParams: { voiceCatalogId: voiceName, language, sceneCount: segments.length },
    });
    if (!res.ok) {
      setValidationErrors(
        res.validation?.errors?.length ? res.validation.errors : [res.error || 'Помилка збереження версії']
      );
    }
  };

  const canApprove =
    segments.length > 0 ? completeness.isComplete : Boolean(combinedFileId);

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="voice_studio"
        title="02. Voice Studio"
        subtitle="Пакетне пофрагментне озвучення всіх сцен зі збереженням після кожного фрагмента, відновленням та перевіркою 100% повноти."
        currentMode={stage.mode}
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableApprove={!canApprove}
      />

      <div className="max-w-7xl mx-auto p-6 space-y-6">
        {!approvedScript && (
          <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
            Сценарій у Story Lab ще не затверджено. Затвердьте сценарій для автоматичного розпізнавання всіх сцен озвучення.
          </div>
        )}

        {validationErrors.length > 0 && (
          <div
            data-testid="voice-validation-errors"
            className="p-4 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-1"
          >
            <div className="font-semibold">Затвердження відхилено валідацією:</div>
            {validationErrors.map((err, i) => (
              <div key={i}>• {err}</div>
            ))}
          </div>
        )}

        {cooldownMessage && (
          <div
            data-testid="voice-cooldown-banner"
            className="p-4 bg-amber-50 border border-amber-300 rounded-lg text-xs text-amber-900 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="flex items-start gap-2">
              <Clock className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">{cooldownMessage}</div>
                {cooldownSec > 0 && (
                  <div className="mt-0.5 font-mono tabular-nums">
                    Очікування cooldown провайдера: {cooldownSec}s (усі попередні готові сцени збережено)
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {cooldownSec > 0 && (
                <label className="inline-flex items-center gap-1.5 text-[11px] font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoResumeAfterCooldown}
                    onChange={(e) => setAutoResumeAfterCooldown(e.target.checked)}
                  />
                  Авто-продовжити після cooldown (1 цикл)
                </label>
              )}
              <button
                type="button"
                disabled={batchRunning || cooldownSec > 0 || unfinishedQueue.length === 0}
                onClick={() => void synthesizeQueue(unfinishedQueue, lastBatchModeRef.current)}
                className="px-3 py-1.5 font-semibold text-white bg-amber-800 rounded-md hover:bg-amber-900 disabled:opacity-50 cursor-pointer"
              >
                {cooldownSec > 0
                  ? `Продовжити через ${cooldownSec}s`
                  : `Продовжити незавершені (${unfinishedQueue.length})`}
              </button>
            </div>
          </div>
        )}

        {/* Language Compatibility & Completeness Banner */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-900">
                Стан пакетного озвучення (SceneVoiceBatchManager)
              </span>
              <span
                className={`font-mono font-semibold tabular-nums ${
                  completeness.isComplete ? 'text-emerald-700' : 'text-amber-700'
                }`}
              >
                {completeness.readyCount} / {completeness.totalEnabled} готово ({completeness.percentComplete}%)
              </span>
            </div>
            <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
              <div
                className={`h-full transition-all ${completeness.isComplete ? 'bg-emerald-600' : 'bg-slate-900'}`}
                style={{ width: `${completeness.percentComplete}%` }}
              />
            </div>
            <div className="flex flex-wrap gap-3 text-[11px] text-slate-600 pt-1">
              <span>COMPLETED: <strong>{completeness.readyCount}</strong></span>
              <span>QUEUED: <strong>{completeness.queuedCount}</strong></span>
              <span>GENERATING: <strong>{completeness.generatingCount}</strong></span>
              <span>PENDING: <strong>{completeness.pendingCount}</strong></span>
              <span className={completeness.blockedCount > 0 ? 'text-amber-800 font-semibold' : ''}>
                BLOCKED: <strong>{completeness.blockedCount}</strong>
              </span>
              <span className={completeness.errorCount > 0 ? 'text-red-700 font-semibold' : ''}>
                FAILED: <strong>{completeness.errorCount}</strong>
              </span>
              {!completeness.isComplete && completeness.missingSceneIndices.length > 0 && (
                <span className="text-amber-800">
                  Бракує аудіо для сцен: #{completeness.missingSceneIndices.join(', #')}
                </span>
              )}
            </div>
            {segments.length > 0 && !completeness.isComplete && (
              <div className="pt-1 text-[11px] font-medium text-amber-800">
                {t('voice_incomplete_block')}
              </div>
            )}
          </div>

          <div
            className={`border rounded-lg p-4 text-xs flex items-start gap-2.5 ${
              !langCheck.compatible
                ? 'bg-red-50 border-red-200 text-red-900'
                : langCheck.warning
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-900'
            }`}
          >
            {langCheck.compatible && !langCheck.warning ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <div>
              <div className="font-semibold">
                Перевірка мови та провайдера ({data?.settings.routing.localEndpoints.ttsBackend || 'piper_http'} · {language})
              </div>
              <div className="mt-0.5 leading-relaxed">
                {langCheck.warning ||
                  'Обраний провайдер і голос сумісні з мовою проєкту. Прогрес зберігається автоматично після кожної сцени.'}
              </div>
              <div className="mt-1 text-[11px] opacity-90">
                Capability Match ({language}): {ttsCapEval.summary}{' '}
                {ttsCapEval.matchedReadyCount === 0 &&
                  'Локальний WAV-синтезатор створює лише тонову таймінг-доріжку без людської мови.'}
              </div>
            </div>
          </div>
        </div>

        {/* Voice Controls Panel */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 grid grid-cols-1 md:grid-cols-4 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="voice-select">
              Голос із каталогу
            </label>
            <select
              id="voice-select"
              value={voiceName}
              onChange={(e) => setVoiceName(e.target.value)}
              className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
            >
              {VOICE_CATALOG.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="voice-lang">
              Мова
            </label>
            <input
              id="voice-lang"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="voice-speed">
              Швидкість: <span className="tabular-nums">{speed.toFixed(2)}x</span>
            </label>
            <input
              id="voice-speed"
              type="range"
              min={0.75}
              max={1.3}
              step={0.05}
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
              className="w-full"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="voice-intonation">
              Інтонація та стиль мовлення
            </label>
            <input
              id="voice-intonation"
              value={intonation}
              onChange={(e) => setIntonation(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
            />
          </div>

          <div className="md:col-span-4 flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
            <div className="flex flex-wrap items-center gap-2">
              {stage.mode !== 'manual' && (
                <>
                  <button
                    type="button"
                    data-testid="voice-generate-all-required-btn"
                    disabled={batchRunning || busyId !== null || segments.length === 0 || cooldownSec > 0}
                    onClick={() =>
                      void synthesizeQueue(
                        unfinishedQueue.length > 0 ? unfinishedQueue : segments,
                        false
                      )
                    }
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                  >
                    {batchRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                    Згенерувати всі обов’язкові сцени
                  </button>
                  <button
                    type="button"
                    data-testid="voice-generate-missing-btn"
                    disabled={batchRunning || busyId !== null || unfinishedQueue.length === 0 || cooldownSec > 0}
                    onClick={() => void synthesizeQueue(unfinishedQueue, false)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-300 rounded-lg hover:bg-slate-200 disabled:opacity-50 cursor-pointer"
                  >
                    {unfinishedQueue.length > 0
                      ? `${t('voice_gen_missing')} (${unfinishedQueue.length})`
                      : 'Відсутніх сцен немає'}
                  </button>
                  {failedOrBlockedQueue.length > 0 && (
                    <button
                      type="button"
                      data-testid="voice-retry-failed-btn"
                      disabled={batchRunning || busyId !== null || cooldownSec > 0}
                      onClick={() => void synthesizeQueue(failedOrBlockedQueue, false)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-red-800 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 disabled:opacity-50 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Повторити помилкові/заблоковані ({failedOrBlockedQueue.length})
                    </button>
                  )}
                  {batchRunning ? (
                    <button
                      type="button"
                      data-testid="voice-pause-queue-btn"
                      onClick={() => {
                        batchPausedRef.current = true;
                        setBatchPaused(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-amber-900 bg-amber-100 border border-amber-300 rounded-lg hover:bg-amber-200 cursor-pointer"
                    >
                      <Pause className="w-3.5 h-3.5" />
                      Пауза черги
                    </button>
                  ) : (
                    batchPaused &&
                    unfinishedQueue.length > 0 && (
                      <button
                        type="button"
                        data-testid="voice-resume-queue-btn"
                        disabled={cooldownSec > 0}
                        onClick={() => void synthesizeQueue(unfinishedQueue, lastBatchModeRef.current)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-emerald-900 bg-emerald-100 border border-emerald-300 rounded-lg hover:bg-emerald-200 disabled:opacity-50 cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5" />
                        Продовжити чергу ({unfinishedQueue.length})
                      </button>
                    )
                  )}
                </>
              )}
              <button
                type="button"
                disabled={batchRunning || busyId !== null || segments.length === 0}
                onClick={() => void synthesizeQueue(unfinishedQueue.length ? unfinishedQueue : segments, true)}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                <Volume2 className="w-3.5 h-3.5" />
                Локальний WAV таймінг-синтез (0 $)
              </button>
              {approvedScript && (
                <button
                  type="button"
                  onClick={syncFromScript}
                  className="px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 hover:text-slate-900 cursor-pointer"
                >
                  Оновити сцени зі сценарію
                </button>
              )}
            </div>

            <button
              type="button"
              disabled={busyId !== null}
              onClick={() => void handleMergeAll()}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 border border-slate-300 rounded-lg hover:bg-slate-200 cursor-pointer"
            >
              <Layers className="w-3.5 h-3.5" />
              Об’єднати всі фрагменти (FFmpeg)
            </button>
          </div>
        </div>

        {combinedUrl && (() => {
          const combinedHealth = combinedFileId ? data?.mediaHealthMap?.[combinedFileId] : undefined;
          const combinedMissing = Boolean(combinedHealth && !combinedHealth.existsOnDisk);
          return (
            <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
              <div className="text-xs font-semibold text-slate-900">Об’єднана майстер-доріжка озвучення</div>
              {combinedMissing ? (
                <span className="text-xs text-red-700 font-medium">
                  Файл майстер-доріжки відсутній на диску ({combinedFileId}). Натисніть «Об’єднати всі фрагменти» після озвучення.
                </span>
              ) : (
                <audio controls src={combinedUrl} className="w-full max-w-md h-9" />
              )}
            </div>
          );
        })()}

        {/* Segment List with Explicit Per-Scene States */}
        <div className="space-y-3">
          {segments.map((seg) => {
            const isExcluded = seg.voiceoverEnabled === false;
            const segHealth = seg.mediaFileId ? data?.mediaHealthMap?.[seg.mediaFileId] : undefined;
            const isMissingOnDisk = Boolean(seg.mediaFileId && segHealth && !segHealth.existsOnDisk);
            const isCorruptOnDisk = Boolean(
              seg.mediaFileId && segHealth && segHealth.existsOnDisk && !segHealth.integrityOk
            );
            const status =
              seg.generationStatus === 'generating'
                ? 'generating'
                : seg.generationStatus === 'queued'
                  ? 'queued'
                  : seg.generationStatus === 'blocked'
                    ? 'blocked'
                    : seg.generationStatus === 'error' || isCorruptOnDisk
                      ? 'error'
                      : isMissingOnDisk
                        ? 'pending'
                        : seg.generationStatus || (seg.mediaFileId ? 'ready' : 'pending');
            const stateCode = formatVoiceSegmentState(status);
            const isPlaceholder =
              seg.modelId === 'local-wav-synth' ||
              (seg.providerUsed || '').toLowerCase().includes('wav') ||
              (seg.providerUsed || '').toLowerCase().includes('placeholder');
            const sceneCtx = projectContext?.scenes.find(
              (s) => s.sceneId === seg.sceneId || s.sceneIndex === seg.sceneIndex
            );

            return (
              <div
                key={seg.id}
                data-testid={`voice-segment-${seg.sceneIndex}`}
                className={`bg-white border border-slate-200 rounded-lg p-4 space-y-3 ${
                  isExcluded ? 'opacity-70' : ''
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-900">
                    <span>Сцена #{seg.sceneIndex}</span>
                    <span
                      className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${
                        isExcluded
                          ? 'bg-slate-100 border-slate-300 text-slate-600'
                          : isMissingOnDisk
                            ? 'bg-red-50 border-red-200 text-red-800'
                            : status === 'ready'
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                              : status === 'generating'
                                ? 'bg-sky-50 border-sky-200 text-sky-800'
                                : status === 'queued'
                                  ? 'bg-indigo-50 border-indigo-200 text-indigo-800'
                                  : status === 'blocked'
                                    ? 'bg-amber-50 border-amber-300 text-amber-900'
                                    : status === 'error'
                                      ? 'bg-red-50 border-red-200 text-red-800'
                                      : 'bg-slate-100 border-slate-200 text-slate-700'
                      }`}
                    >
                      {isExcluded
                        ? 'Без озвучення'
                        : isMissingOnDisk
                          ? 'MISSING FILE'
                          : isCorruptOnDisk
                            ? 'CORRUPT FILE'
                            : `${stateCode}`}
                    </span>
                    {isPlaceholder && !isExcluded && (
                      <span
                        title={t('voice_placeholder_warn')}
                        className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-medium"
                      >
                        Tone WAV Placeholder
                      </span>
                    )}
                    <span className="text-slate-500 font-normal">
                      {seg.providerUsed}
                      {seg.modelVersion ? ` (${seg.modelVersion})` : ''}
                    </span>
                    <span className="font-mono tabular-nums text-slate-600">
                      {seg.durationSec.toFixed(1)}s
                      {typeof seg.fileSizeBytes === 'number' && seg.fileSizeBytes > 0
                        ? ` · ${(seg.fileSizeBytes / 1024).toFixed(1)} KB`
                        : ''}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {stage.mode !== 'manual' && !isExcluded && (
                      <button
                        type="button"
                        disabled={busyId === seg.id || batchRunning || cooldownSec > 0}
                        onClick={() => void synthesizeSegment(seg, false, true)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                      >
                        {busyId === seg.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Mic className="w-3 h-3" />}
                        {status === 'error' || status === 'blocked'
                          ? 'Повторити помилкову сцену'
                          : status === 'ready'
                            ? 'Переозвучити сцену'
                            : 'Озвучити (TTS)'}
                      </button>
                    )}
                    {!isExcluded && (
                      <>
                        <button
                          type="button"
                          disabled={busyId === seg.id || batchRunning}
                          onClick={() => void synthesizeSegment(seg, true, true)}
                          className="px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer"
                        >
                          Локальний WAV
                        </button>
                        <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer">
                          <Upload className="w-3 h-3" />
                          Завантажити аудіо
                          <input
                            type="file"
                            accept="audio/*"
                            className="sr-only"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) void handleUploadForSegment(seg.id, file);
                            }}
                          />
                        </label>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={busyId === seg.id || batchRunning}
                      onClick={() => void toggleHandledWithoutAudio(seg)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer"
                    >
                      <Ban className="w-3 h-3" />
                      {isExcluded ? 'Увімкнути озвучення' : 'Обробити без аудіо'}
                    </button>
                  </div>
                </div>

                {(seg.errorMessage || seg.blockedReason) && (
                  <div
                    className={`p-2.5 rounded text-xs border ${
                      status === 'blocked'
                        ? 'bg-amber-50 border-amber-200 text-amber-900'
                        : 'bg-red-50 border-red-200 text-red-800'
                    }`}
                  >
                    {seg.blockedReason || seg.errorMessage}
                  </div>
                )}

                {isPlaceholder && !isExcluded && (
                  <div className="p-2 bg-amber-50 border border-amber-200 rounded text-[11px] text-amber-800">
                    {t('voice_placeholder_warn')}
                  </div>
                )}

                {sceneCtx && (
                  <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-100 rounded text-[11px] text-slate-600 flex flex-wrap gap-3">
                    <span><strong>Подія:</strong> {sceneCtx.whatHappens}</span>
                    {sceneCtx.whereItHappens && (
                      <span><strong>Локація:</strong> {sceneCtx.whereItHappens.name}</span>
                    )}
                    {sceneCtx.whoAppears.length > 0 && (
                      <span>
                        <strong>Персонажі:</strong> {sceneCtx.whoAppears.map((c) => c.name).join(', ')}
                      </span>
                    )}
                  </div>
                )}

                <textarea
                  rows={2}
                  aria-label={`Текст озвучення сцени ${seg.sceneIndex}`}
                  value={seg.text}
                  onChange={(e) =>
                    setSegments((prev) =>
                      prev.map((item) => (item.id === seg.id ? { ...item, text: e.target.value } : item))
                    )
                  }
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />

                {seg.mediaUrl && (
                  <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100">
                    {isMissingOnDisk || isCorruptOnDisk ? (
                      <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2 flex-1">
                        {isMissingOnDisk
                          ? `Аудіофайл (${seg.mediaFileId}) відсутній у data/media/. Натисніть «Озвучити (TTS)», «Локальний WAV» або завантажте аудіо.`
                          : `Аудіофайл (${seg.mediaFileId}) пошкоджено на диску (${segHealth?.integrityError || 'invalid header'}).`}
                      </div>
                    ) : (
                      <audio controls src={seg.mediaUrl} className="h-9 max-w-sm flex-1" />
                    )}
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <label className="text-slate-500">Старт (с):</label>
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        value={seg.trimStartSec ?? 0}
                        onChange={(e) =>
                          setSegments((prev) =>
                            prev.map((item) =>
                              item.id === seg.id ? { ...item, trimStartSec: Number(e.target.value) } : item
                            )
                          )
                        }
                        className="w-16 px-2 py-1 border border-slate-300 rounded tabular-nums"
                      />
                      <label className="text-slate-500">Гучність:</label>
                      <input
                        type="number"
                        min={0.1}
                        max={2.5}
                        step={0.1}
                        value={seg.volume}
                        onChange={(e) =>
                          setSegments((prev) =>
                            prev.map((item) =>
                              item.id === seg.id ? { ...item, volume: Number(e.target.value) } : item
                            )
                          )
                        }
                        className="w-16 px-2 py-1 border border-slate-300 rounded tabular-nums"
                      />
                      <button
                        type="button"
                        onClick={() => void handleTrimSegment(seg)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                      >
                        <Scissors className="w-3 h-3" /> Застосувати FFmpeg
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
