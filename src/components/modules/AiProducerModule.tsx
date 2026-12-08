import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardList,
  Film,
  Loader2,
  Music,
  Pause,
  Play,
  Scissors,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  AudioMixSettings,
  MotionTreatment,
  ProducerArtifactPayload,
  ProducerEditPlan,
  ProjectRecord,
  RenderConfig,
  ScriptArtifactPayload,
  SubtitleArtifactPayload,
  TimelineClip,
  TimelineTrackType,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from '../../shared/contracts';
import { evaluateVoiceBatchCompleteness } from '../../shared/voiceBatchManager';
import { validateGlobalStoryConsistency } from '../../shared/globalConsistencyValidator';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from '../../shared/httpResponse';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

const TRACK_META: Array<{ id: TimelineTrackType; label: string; color: string }> = [
  { id: 'video', label: 'Відео', color: 'bg-sky-100 border-sky-300 text-sky-900' },
  { id: 'images', label: 'Зображення', color: 'bg-indigo-100 border-indigo-300 text-indigo-900' },
  { id: 'voice', label: 'Голос (Озвучення)', color: 'bg-emerald-100 border-emerald-300 text-emerald-900' },
  { id: 'music', label: 'Музика', color: 'bg-amber-100 border-amber-300 text-amber-900' },
  { id: 'ambience', label: 'Атмосфера', color: 'bg-teal-100 border-teal-300 text-teal-900' },
  { id: 'sfx', label: 'Звукові ефекти (SFX)', color: 'bg-rose-100 border-rose-300 text-rose-900' },
  { id: 'subtitles', label: 'Субтитри', color: 'bg-slate-200 border-slate-400 text-slate-900' },
];

export const AiProducerModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const {
    data,
    t,
    getArtifact,
    getApprovedPayload,
    getActivePayload,
    getProjectContext,
    saveModuleVersion,
    uploadMediaFile,
    setActiveModuleId,
    pauseJob,
    resumeJob,
    cancelJob,
    refresh,
    notify,
  } = useCreator();
  const stage = project.stages.ai_producer;

  const script = getApprovedPayload<ScriptArtifactPayload>(project.id, 'story_lab');
  const voice = getApprovedPayload<VoiceArtifactPayload>(project.id, 'voice_studio');
  const visual = getApprovedPayload<VisualArtifactPayload>(project.id, 'visual_studio');
  const rawSubtitles = getApprovedPayload<SubtitleArtifactPayload>(project.id, 'subtitle_studio');
  const subtitles = project.stages.subtitle_studio.status === 'Skipped' ? undefined : rawSubtitles;
  const subtitlesAvailable = Boolean(subtitles?.enabled && subtitles.cues.length > 0);
  const producerArtifact = getArtifact<ProducerArtifactPayload>(project.id, 'ai_producer');
  const existingProducer = getActivePayload<ProducerArtifactPayload>(project.id, 'ai_producer');

  const [clips, setClips] = useState<TimelineClip[]>(existingProducer?.clips || []);
  const [editPlan, setEditPlan] = useState<ProducerEditPlan | undefined>(existingProducer?.editPlan);
  const [mix, setMix] = useState<AudioMixSettings>(
    existingProducer?.mix || {
      voiceGain: 1.0,
      musicGain: 0.3,
      ambienceGain: 0.35,
      sfxGain: 0.7,
    }
  );
  const [renderConfig, setRenderConfig] = useState<RenderConfig>(
    existingProducer?.renderConfig || {
      resolution: project.settings.aspectRatio === '9:16' ? '1080x1920' : '1280x720',
      format: 'mp4',
      fps: 24,
      includeSubtitles: subtitlesAvailable,
    }
  );
  const [renderedVideoFileId, setRenderedVideoFileId] = useState<string | undefined>(
    existingProducer?.renderedVideoFileId
  );
  const [renderedVideoUrl, setRenderedVideoUrl] = useState<string | undefined>(
    existingProducer?.renderedVideoUrl
  );
  const [renderedDurationSec, setRenderedDurationSec] = useState<number | undefined>(
    existingProducer?.renderedDurationSec
  );
  const [renderedFileSizeBytes, setRenderedFileSizeBytes] = useState<number | undefined>(
    existingProducer?.renderedFileSizeBytes
  );
  const [finalReviewConfirmed, setFinalReviewConfirmed] = useState(false);

  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const [activeRenderJobId, setActiveRenderJobId] = useState<string | undefined>(
    existingProducer?.renderJobId
  );
  const [planningBusy, setPlanningBusy] = useState(false);
  const [aiSuggestions, setAiSuggestions] = useState<string[]>(existingProducer?.aiSuggestions || []);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  const isMediaAvailable = React.useCallback(
    (mediaFileId: string): boolean => {
      if (!mediaFileId) return false;
      const map = data?.mediaHealthMap;
      if (!map || !(mediaFileId in map)) return true;
      return Boolean(map[mediaFileId].existsOnDisk && map[mediaFileId].integrityOk);
    },
    [data?.mediaHealthMap]
  );

  const voiceCheck = useMemo(
    () => (voice?.segments?.length ? evaluateVoiceBatchCompleteness(voice.segments, { isMediaAvailable }) : null),
    [isMediaAvailable, voice?.segments]
  );
  const voiceBlocked = Boolean(
    !voice ||
      (voiceCheck && !voiceCheck.isComplete) ||
      (!voice.segments?.length && !voice.combinedMediaFileId)
  );
  const visualMissingDiskItems = useMemo(
    () => (visual?.items || []).filter((i) => !i.mediaFileId || !isMediaAvailable(i.mediaFileId)),
    [isMediaAvailable, visual?.items]
  );
  const visualHasMedia = Boolean(
    visual?.items?.some((i) => Boolean(i.mediaFileId) && isMediaAvailable(i.mediaFileId))
  );
  const missingClipFiles = useMemo(
    () => clips.filter((c) => Boolean(c.mediaFileId) && !isMediaAvailable(c.mediaFileId!)),
    [clips, isMediaAvailable]
  );
  const renderedVideoMissingOnDisk = Boolean(
    renderedVideoFileId &&
      data?.mediaHealthMap?.[renderedVideoFileId] &&
      (!data.mediaHealthMap[renderedVideoFileId].existsOnDisk || !data.mediaHealthMap[renderedVideoFileId].integrityOk)
  );
  const upstreamBlocked =
    voiceBlocked || !visualHasMedia || visualMissingDiskItems.length > 0 || missingClipFiles.length > 0;
  const projectContext = useMemo(() => getProjectContext(project.id), [getProjectContext, project.id]);
  const consistencyReport = useMemo(() => {
    const baseArtifacts = (data?.artifacts || []).filter(
      (a) => a.projectId === project.id && a.moduleId !== 'ai_producer'
    );
    const liveProducerArt = {
      artifactId: producerArtifact?.artifactId || `art_live_${project.id}`,
      projectId: project.id,
      moduleId: 'ai_producer' as const,
      type: 'final_video' as const,
      activeVersionId: 'ver_live',
      approvedVersionId: producerArtifact?.approvedVersionId,
      updatedAt: new Date().toISOString(),
      versions: [
        {
          versionId: 'ver_live',
          versionNumber: 1,
          createdAt: new Date().toISOString(),
          createdByMode: stage.mode,
          status: producerArtifact?.approvedVersionId ? ('approved' as const) : ('candidate' as const),
          label: 'Live Timeline',
          payload: {
            clips,
            mix,
            renderConfig,
            editPlan,
            renderedVideoFileId,
            renderedVideoUrl,
            renderedDurationSec,
            renderedFileSizeBytes,
            aiSuggestions,
          },
          approved: Boolean(producerArtifact?.approvedVersionId),
          metrics: {},
        },
      ],
    };
    return validateGlobalStoryConsistency({
      project,
      artifacts: [...baseArtifacts, liveProducerArt],
      mediaFiles: data?.mediaFiles || [],
      mediaFileExistsOnDisk: (id) => ({
        exists: isMediaAvailable(id),
        sizeBytes: isMediaAvailable(id) ? 1 : 0,
      }),
      context: projectContext || undefined,
    });
  }, [
    aiSuggestions,
    clips,
    data?.artifacts,
    data?.mediaFiles,
    editPlan,
    isMediaAvailable,
    mix,
    producerArtifact?.approvedVersionId,
    producerArtifact?.artifactId,
    project,
    projectContext,
    renderConfig,
    renderedDurationSec,
    renderedFileSizeBytes,
    renderedVideoFileId,
    renderedVideoUrl,
  ]);

  const projectProducerJobs = useMemo(
    () => (data?.jobs || []).filter((j) => j.projectId === project.id && j.moduleId === 'ai_producer'),
    [data?.jobs, project.id]
  );

  // Recover background render job automatically if user reloaded or navigated away
  useEffect(() => {
    const runningOrRecent = data?.jobs.find(
      (j) =>
        j.projectId === project.id &&
        j.moduleId === 'ai_producer' &&
        (j.status === 'running' || j.status === 'queued')
    );
    if (runningOrRecent) {
      setActiveRenderJobId(runningOrRecent.id);
      setRendering(true);
      setRenderProgress(runningOrRecent.progress || 5);
    }
  }, [data?.jobs, project.id]);

  // Poll active background render job until completed/failed/cancelled
  useEffect(() => {
    if (!activeRenderJobId || !rendering) return;
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/jobs/${activeRenderJobId}`);
        if (!res.ok) return;
        const parsed = await readJsonResponseSafely<{ job?: any }>(res);
        const job = parsed.data?.job;
        if (!job) return;
        setRenderProgress(job.progress ?? 0);
        if (job.status === 'completed') {
          setRendering(false);
          setRenderProgress(100);
          setRenderedVideoFileId(job.outputMediaFileId);
          setRenderedVideoUrl(job.outputMediaUrl);
          setRenderedDurationSec(job.outputDurationSec);
          setRenderedFileSizeBytes(job.outputSizeBytes);
          await refresh();
          notify('success', `Фоновий рендеринг завершено (${Number(job.outputDurationSec || 0).toFixed(1)} с).`);
          clearInterval(interval);
        } else if (job.status === 'paused' || job.status === 'interrupted') {
          setRendering(false);
          await refresh();
          clearInterval(interval);
        } else if (job.status === 'failed' || job.status === 'cancelled') {
          setRendering(false);
          notify('error', job.errorMessage || 'Рендеринг зупинився.');
          clearInterval(interval);
        }
      } catch {
        // Retry on next poll
      }
    }, 1200);
    return () => clearInterval(interval);
  }, [activeRenderJobId, notify, refresh, rendering]);

  const assembleFromUpstream = () => {
    const assembled: TimelineClip[] = [];
    let cursor = 0;

    const visualItems = visual?.items.filter((i) => i.mediaFileId) || [];
    const voiceSegs = voice?.segments || [];
    const motions: MotionTreatment[] = ['zoom_in', 'pan_right', 'zoom_out', 'pan_left'];

    const sceneIndices = Array.from(
      new Set<number>([
        ...(script?.scenes.map((s) => s.index) || []),
        ...visualItems.map((i) => i.sceneIndex),
        ...voiceSegs.map((s) => s.sceneIndex),
      ])
    ).sort((a, b) => a - b);

    for (let i = 0; i < sceneIndices.length; i++) {
      const sceneIndex = sceneIndices[i];
      const vItem = visualItems.find((item) => item.sceneIndex === sceneIndex);
      const aSeg = voiceSegs.find((seg) => seg.sceneIndex === sceneIndex);
      if (!vItem && !aSeg) continue;
      const dur = Math.max(2, aSeg?.durationSec ?? vItem?.durationSec ?? 8);

      if (vItem) {
        const isVideo = vItem.mimeType.startsWith('video/');
        assembled.push({
          id: `clip_vis_${sceneIndex}`,
          track: isVideo ? 'video' : 'images',
          label: `Сцена ${vItem.sceneIndex}`,
          mediaFileId: vItem.mediaFileId,
          mediaUrl: vItem.mediaUrl,
          startSec: Number(cursor.toFixed(2)),
          durationSec: Number(dur.toFixed(2)),
          trimStartSec: 0,
          volume: 1,
          fadeInSec: 0.4,
          fadeOutSec: 0.4,
          transition: i === 0 ? 'fade' : 'crossfade',
          motionTreatment: isVideo ? 'static' : motions[i % motions.length],
          sceneIndex: vItem.sceneIndex,
        });
      }

      if (aSeg?.mediaFileId && aSeg.voiceoverEnabled !== false) {
        assembled.push({
          id: `clip_voice_${sceneIndex}`,
          track: 'voice',
          label: `Голос #${aSeg.sceneIndex}`,
          mediaFileId: aSeg.mediaFileId,
          mediaUrl: aSeg.mediaUrl,
          startSec: Number(cursor.toFixed(2)),
          durationSec: Number((aSeg.durationSec || dur).toFixed(2)),
          trimStartSec: 0,
          volume: aSeg.volume ?? 1,
          fadeInSec: 0.1,
          fadeOutSec: 0.1,
          sceneIndex: aSeg.sceneIndex,
        });
      }
      cursor += dur;
    }

    if (subtitlesAvailable && subtitles) {
      assembled.push({
        id: 'clip_subtitles_track',
        track: 'subtitles',
        label: `Субтитри (${subtitles.cues.length} реплік)`,
        startSec: 0,
        durationSec: Math.max(5, cursor),
        trimStartSec: 0,
        volume: 1,
        fadeInSec: 0,
        fadeOutSec: 0,
      });
    }

    setClips(assembled);
    setFinalReviewConfirmed(false);
    setAiSuggestions([
      `Автоматично розкладено ${visualItems.length} візуальних сцен (з Ken Burns рухом) та ${voiceSegs.filter((s) => s.mediaFileId).length} голосових фрагментів (~${cursor.toFixed(1)} с).`,
      'Рекомендація: сформуйте Edit Plan для перевірки темпу, переходів, музики й SFX cues.',
      'Аудіодоріжки відстежують джерело та ліцензію (Zero-Cost Audio Attribution).',
    ]);
    notify('success', 'Монтажну шкалу зібрано із затверджених артефактів.');
  };

  useEffect(() => {
    setValidationErrors([]);
    setSelectedClipId(null);
    setFinalReviewConfirmed(false);
    if (existingProducer) {
      setClips(existingProducer.clips || []);
      setEditPlan(existingProducer.editPlan);
      setMix(
        existingProducer.mix || {
          voiceGain: 1.0,
          musicGain: 0.3,
          ambienceGain: 0.35,
          sfxGain: 0.7,
        }
      );
      setRenderConfig({
        ...(existingProducer.renderConfig || {
          resolution: project.settings.aspectRatio === '9:16' ? '1080x1920' : '1280x720',
          format: 'mp4',
          fps: 24,
          includeSubtitles: subtitlesAvailable,
        }),
        includeSubtitles: subtitlesAvailable ? Boolean(existingProducer.renderConfig?.includeSubtitles) : false,
      });
      setRenderedVideoFileId(existingProducer.renderedVideoFileId);
      setRenderedVideoUrl(existingProducer.renderedVideoUrl);
      setRenderedDurationSec(existingProducer.renderedDurationSec);
      setRenderedFileSizeBytes(existingProducer.renderedFileSizeBytes);
      setActiveRenderJobId(existingProducer.renderJobId);
      setAiSuggestions(existingProducer.aiSuggestions || []);
      return;
    }

    setEditPlan(undefined);
    setMix({
      voiceGain: 1.0,
      musicGain: 0.3,
      ambienceGain: 0.35,
      sfxGain: 0.7,
    });
    setRenderConfig({
      resolution: project.settings.aspectRatio === '9:16' ? '1080x1920' : '1280x720',
      format: 'mp4',
      fps: 24,
      includeSubtitles: subtitlesAvailable,
    });
    setRenderedVideoFileId(undefined);
    setRenderedVideoUrl(undefined);
    setRenderedDurationSec(undefined);
    setRenderedFileSizeBytes(undefined);
    setActiveRenderJobId(undefined);
    setAiSuggestions([]);

    if (visual?.items.some((i) => i.mediaFileId) || voice?.segments.some((s) => s.mediaFileId)) {
      assembleFromUpstream();
    } else {
      setClips([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, producerArtifact?.activeVersionId, existingProducer, subtitlesAvailable]);

  const handleGenerateEditPlan = async () => {
    setPlanningBusy(true);
    try {
      const res = await fetch('/api/modules/ai-producer/edit-plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          script,
          clips,
          subtitlesEnabled: Boolean(renderConfig.includeSubtitles && subtitlesAvailable),
          genre: script?.genre || project.settings.defaultGenre,
        }),
      });
      const parsed = await readJsonResponseSafely<{ editPlan?: ProducerEditPlan; error?: string }>(res);
      if (!res.ok || !parsed.data?.editPlan) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка побудови Edit Plan'));
      }
      const plan = parsed.data.editPlan;
      setEditPlan(plan);

      // Apply Edit Plan transitions & motion treatments onto timeline clips automatically
      setClips((prev) =>
        prev.map((c) => {
          if (c.track !== 'images' && c.track !== 'video') return c;
          const planned = plan.scenes.find((s) => s.sceneIndex === c.sceneIndex);
          if (!planned) return c;
          return {
            ...c,
            transition: planned.transition,
            motionTreatment: c.track === 'video' ? 'static' : planned.motionTreatment,
          };
        })
      );
      notify('success', `Edit Plan сформовано (${plan.reasoningModelUsed}) та застосовано до сцен.`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка Edit Plan');
    } finally {
      setPlanningBusy(false);
    }
  };

  const handleGenerateAudioBed = async (
    track: 'music' | 'ambience' | 'sfx',
    preset: 'dark_drone' | 'rain_mist' | 'warm_pad' | 'sfx_whoosh'
  ) => {
    const totalDur = Math.max(
      8,
      clips.filter((c) => c.track === 'video' || c.track === 'images').reduce((s, c) => s + c.durationSec, 0)
    );
    const dur = track === 'sfx' ? 2.5 : Math.min(120, Math.ceil(totalDur));
    try {
      const res = await fetch('/api/modules/ai-producer/generate-audio-bed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          preset,
          durationSec: dur,
          label: `${track}_${preset}`,
        }),
      });
      const parsed = await readJsonResponseSafely<{ mediaFile?: any; error?: string }>(res);
      if (!res.ok || !parsed.data?.mediaFile) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка створення аудіо'));
      }
      const json = parsed.data;
      setClips((prev) => [
        ...prev,
        {
          id: `clip_${track}_${Date.now()}`,
          track,
          label:
            preset === 'dark_drone'
              ? 'Темний дрон'
              : preset === 'rain_mist'
                ? 'Дощ і туман'
                : preset === 'sfx_whoosh'
                  ? 'SFX Перехід (Whoosh)'
                  : 'Теплий пед',
          mediaFileId: json.mediaFile.id,
          mediaUrl: json.mediaFile.url,
          startSec: track === 'sfx' ? 2 : 0,
          durationSec: json.mediaFile.durationSec || dur,
          trimStartSec: 0,
          volume: track === 'sfx' ? 0.8 : 0.6,
          fadeInSec: track === 'sfx' ? 0.1 : 1.0,
          fadeOutSec: track === 'sfx' ? 0.2 : 1.5,
          audioAttribution: json.mediaFile.audioAttribution || {
            source: 'Creator OS Local FFmpeg Synthesizer',
            licence: 'Zero-Cost Self-Generated (LGPL/GPL FFmpeg)',
            commercialUseAllowed: true,
            originType: 'generated_local',
          },
        },
      ]);
      notify('success', 'Аудіодоріжку згенеровано з прив’язкою джерела й ліцензії.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка створення аудіо');
    }
  };

  const handleUploadTrackMedia = async (track: TimelineTrackType, file: File) => {
    try {
      const kind =
        track === 'video' ? 'video' : track === 'images' ? 'image' : 'audio';
      const audioMeta =
        kind === 'audio'
          ? {
              source: `Користувацький / вільний асет: ${file.name}`,
              licence: 'Перевірено користувачем (CC0 / CC-BY / Власний запис)',
            }
          : undefined;
      const mediaFile = await uploadMediaFile(project.id, kind, file, file.name, audioMeta);
      const lastEnd = clips
        .filter((c) => c.track === track)
        .reduce((max, c) => Math.max(max, c.startSec + c.durationSec), 0);
      setClips((prev) => [
        ...prev,
        {
          id: `clip_${Date.now()}`,
          track,
          label: file.name.slice(0, 28),
          mediaFileId: mediaFile.id,
          mediaUrl: mediaFile.url,
          startSec: Number(lastEnd.toFixed(2)),
          durationSec: mediaFile.durationSec || 6,
          trimStartSec: 0,
          volume: 1,
          fadeInSec: 0.2,
          fadeOutSec: 0.2,
          audioAttribution: mediaFile.audioAttribution,
        },
      ]);
      notify('success', `${file.name} додано на доріжку ${track}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка завантаження');
    }
  };

  const splitSelectedClip = (clip: TimelineClip) => {
    if (clip.durationSec < 2) return;
    const half = Number((clip.durationSec / 2).toFixed(2));
    const first: TimelineClip = { ...clip, durationSec: half };
    const second: TimelineClip = {
      ...clip,
      id: `${clip.id}_part2_${Date.now()}`,
      label: `${clip.label} (ч.2)`,
      startSec: Number((clip.startSec + half).toFixed(2)),
      trimStartSec: Number((clip.trimStartSec + half).toFixed(2)),
      durationSec: Number((clip.durationSec - half).toFixed(2)),
    };
    setClips((prev) => prev.flatMap((c) => (c.id === clip.id ? [first, second] : [c])));
    notify('info', `Фрагмент «${clip.label}» розділено на дві частини.`);
  };

  const handleRealRender = async () => {
    setValidationErrors([]);
    setRendering(true);
    setRenderProgress(5);
    setFinalReviewConfirmed(false);
    try {
      const res = await fetch('/api/modules/ai-producer/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          clips,
          mix,
          renderConfig: {
            ...renderConfig,
            includeSubtitles: Boolean(renderConfig.includeSubtitles && subtitlesAvailable),
          },
          editPlan,
          aiSuggestions,
          subtitlesSrtContent:
            renderConfig.includeSubtitles && subtitlesAvailable ? subtitles?.srtContent : undefined,
        }),
      });
      const parsed = await readJsonResponseSafely<{
        jobId?: string;
        error?: string;
        errors?: string[];
        validation?: { errors?: string[] };
        retryAfterSec?: number;
      }>(res);
      const json = parsed.data;
      if (res.status === 409 && json?.jobId) {
        setActiveRenderJobId(json.jobId);
        setRendering(true);
        notify('info', json.error || 'Підключено до активного завдання рендерингу.');
        return;
      }
      if (!res.ok || !json?.jobId) {
        const msg = extractErrorMessageFromSafeJson(parsed, 'Не вдалося запустити рендеринг');
        const errs: string[] =
          Array.isArray(json?.errors) && json.errors.length > 0
            ? json.errors
            : Array.isArray(json?.validation?.errors) && json.validation.errors.length > 0
              ? json.validation.errors
              : [msg];
        setValidationErrors(errs);
        setRendering(false);
        notify('error', msg);
        return;
      }
      setActiveRenderJobId(json.jobId);
      notify('info', 'Серверний фоновий рендеринг запущено. Стан зберігається навіть при оновленні сторінки.');
    } catch (err) {
      setRendering(false);
      notify('error', err instanceof Error ? err.message : 'Помилка рендерингу');
    }
  };

  const selectedClip = clips.find((c) => c.id === selectedClipId) || null;
  const maxTimelineSec = Math.max(15, ...clips.map((c) => c.startSec + c.durationSec));
  const audioClipsWithAttribution = clips.filter(
    (c) => c.track === 'music' || c.track === 'ambience' || c.track === 'sfx'
  );

  const buildPayload = (): ProducerArtifactPayload => ({
    clips,
    mix,
    renderConfig,
    editPlan,
    renderJobId: activeRenderJobId,
    renderedVideoFileId,
    renderedVideoUrl,
    renderedDurationSec,
    renderedFileSizeBytes,
    renderedAt: renderedVideoUrl ? new Date().toISOString() : undefined,
    aiSuggestions,
  });

  const handleSaveOrApprove = async (approve: boolean) => {
    setValidationErrors([]);
    const res = await saveModuleVersion({
      projectId: project.id,
      moduleId: 'ai_producer',
      type: 'final_video',
      label: approve
        ? `Фінальне відео ${renderConfig.resolution}`
        : `Монтаж (${renderConfig.resolution})`,
      payload: buildPayload(),
      approve,
      providerId: renderedVideoFileId ? 'local_media' : undefined,
      modelId: renderedVideoFileId ? 'local-ffmpeg-engine' : undefined,
      modelUsed: renderedVideoFileId ? 'Local FFmpeg Media & Render Engine' : editPlan?.reasoningModelUsed,
      modelVersion: renderedVideoFileId ? 'ffmpeg-4.4+' : editPlan?.reasoningModelVersion,
      operation: renderedVideoFileId ? 'video_rendering' : 'producer_planning',
      generationParams: {
        resolution: renderConfig.resolution,
        format: renderConfig.format,
        fps: renderConfig.fps,
        includeSubtitles: renderConfig.includeSubtitles,
        clipCount: clips.length,
      },
      taskId: activeRenderJobId,
    });
    if (!res.ok) {
      setValidationErrors(
        res.validation?.errors?.length ? res.validation.errors : [res.error || 'Помилка збереження версії']
      );
    }
  };

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="ai_producer"
        title="05. AI Producer"
        subtitle="Інтелектуальний Edit Plan, Ken Burns рух камери, облік ліцензій музики/SFX, багатодоріжкова шкала та фоновий рендеринг FFmpeg."
        currentMode={stage.mode}
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableApprove={!renderedVideoFileId || renderedVideoMissingOnDisk || !finalReviewConfirmed || upstreamBlocked}
        approveLabel="Підтвердити готове відео"
      />

      <div className="max-w-7xl mx-auto p-6 space-y-6">
        {upstreamBlocked && (
          <div
            data-testid="producer-upstream-gate"
            className="p-4 bg-amber-50 border border-amber-300 rounded-lg text-xs text-amber-900 space-y-2"
          >
            <div className="font-semibold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              {t('producer_upstream_block')}
            </div>
            <div className="flex flex-col gap-1.5">
              {voiceBlocked && (
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    • Voice Studio:{' '}
                    {voiceCheck
                      ? `${voiceCheck.readyCount}/${voiceCheck.totalEnabled} сцен доступно на диску (відсутні/неготові: #${voiceCheck.missingSceneIndices.join(', #')})`
                      : 'немає готового озвучення'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveModuleId('voice_studio')}
                    className="inline-flex items-center gap-1 font-semibold underline cursor-pointer"
                  >
                    До Voice Studio <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
              )}
              {(!visualHasMedia || visualMissingDiskItems.length > 0) && (
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    • Visual Studio:{' '}
                    {!visualHasMedia
                      ? 'відсутні зображення або відеофрагменти на диску'
                      : `відсутні на диску кадри сцен #${visualMissingDiskItems.map((i) => i.sceneIndex).join(', #')}`}
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveModuleId('visual_studio')}
                    className="inline-flex items-center gap-1 font-semibold underline cursor-pointer"
                  >
                    До Visual Studio <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
              )}
              {missingClipFiles.length > 0 && (
                <div className="text-red-800 font-medium">
                  • Монтажна шкала: {missingClipFiles.length} кліпів посилаються на відсутні на диску файли (
                  {missingClipFiles.slice(0, 4).map((c) => c.label).join(', ')}
                  {missingClipFiles.length > 4 ? '…' : ''}). Натисніть «Зібрати шкалу зі сцен та голосу» після відновлення файлів.
                </div>
              )}
            </div>
          </div>
        )}

        {validationErrors.length > 0 && (
          <div
            data-testid="producer-validation-errors"
            className="p-4 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-1"
          >
            <div className="font-semibold">Помилка AI Producer:</div>
            {validationErrors.map((err, i) => (
              <div key={i}>• {err}</div>
            ))}
          </div>
        )}

        {/* Global Story Consistency Validation Panel */}
        <div
          data-testid="producer-global-consistency-panel"
          className={`border rounded-lg p-4 text-xs space-y-2.5 ${
            consistencyReport.overallStatus === 'Failed'
              ? 'bg-red-50 border-red-200 text-red-900'
              : consistencyReport.overallStatus === 'Warning'
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-emerald-50 border-emerald-200 text-emerald-900'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold flex items-center gap-2">
              {consistencyReport.overallStatus === 'Passed' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              )}
              Глобальна перевірка узгодженості історії (Pre-Render Gate · {consistencyReport.checks.length} перевірок)
            </div>
            <span className="font-mono text-[11px] font-semibold uppercase">
              {consistencyReport.overallStatus} ({consistencyReport.summary.passed} OK / {consistencyReport.summary.warning} Warn / {consistencyReport.summary.failed} Fail)
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {consistencyReport.checks.map((chk) => (
              <div
                key={chk.id}
                className="bg-white/80 border border-slate-200/80 rounded p-2.5 flex items-start justify-between gap-2 text-slate-800"
              >
                <div className="min-w-0">
                  <div className="font-semibold flex items-center gap-1.5">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                        chk.status === 'Passed'
                          ? 'bg-emerald-100 text-emerald-800'
                          : chk.status === 'Warning'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-red-100 text-red-800'
                      }`}
                    >
                      {chk.status}
                    </span>
                    <span className="truncate">{chk.title}</span>
                  </div>
                  <div className="text-[11px] text-slate-600 mt-1">{chk.details}</div>
                </div>
                {chk.status !== 'Passed' && (
                  <button
                    type="button"
                    onClick={() => setActiveModuleId(chk.targetModule)}
                    className="shrink-0 text-[11px] font-semibold underline cursor-pointer"
                  >
                    Відкрити
                  </button>
                )}
              </div>
            ))}
          </div>
          {consistencyReport.placeholderDetections.length > 0 && (
            <div className="text-[11px] pt-1 border-t border-amber-200/70">
              <strong>Попередження про таймінг/прев’ю-режим:</strong>{' '}
              {consistencyReport.placeholderDetections.join(' ')}
            </div>
          )}
        </div>

        {/* Top Toolbar */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={assembleFromUpstream}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Зібрати шкалу зі сцен та голосу
            </button>
            {stage.mode !== 'manual' && (
              <button
                type="button"
                disabled={planningBusy || clips.length === 0}
                onClick={() => void handleGenerateEditPlan()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                {planningBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ClipboardList className="w-3.5 h-3.5" />}
                Сформувати Edit Plan (Zero-Cost)
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleGenerateAudioBed('ambience', 'rain_mist')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              <Music className="w-3.5 h-3.5" /> + Атмосфера
            </button>
            <button
              type="button"
              onClick={() => void handleGenerateAudioBed('music', 'dark_drone')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              <Music className="w-3.5 h-3.5" /> + Музика (Drone)
            </button>
            <button
              type="button"
              onClick={() => void handleGenerateAudioBed('sfx', 'sfx_whoosh')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              <Music className="w-3.5 h-3.5" /> + SFX
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              aria-label="Роздільна здатність"
              value={renderConfig.resolution}
              onChange={(e) =>
                setRenderConfig({ ...renderConfig, resolution: e.target.value as RenderConfig['resolution'] })
              }
              className="px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
            >
              <option value="1280x720">720p (1280×720)</option>
              <option value="1920x1080">1080p (1920×1080)</option>
              <option value="1080x1920">Shorts (1080×1920)</option>
            </select>
            <select
              aria-label="Формат відео"
              value={renderConfig.format}
              onChange={(e) =>
                setRenderConfig({ ...renderConfig, format: e.target.value as 'mp4' | 'webm' })
              }
              className="px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
            >
              <option value="mp4">MP4 (H.264 / AAC)</option>
              <option value="webm">WebM (VP8 / Vorbis)</option>
            </select>
            <select
              aria-label="Частота кадрів"
              value={renderConfig.fps}
              onChange={(e) => setRenderConfig({ ...renderConfig, fps: Number(e.target.value) as 24 | 30 })}
              className="px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
            >
              <option value={24}>24 fps</option>
              <option value={30}>30 fps</option>
            </select>
            <label className="inline-flex items-center gap-1.5 px-2.5 py-2 border border-slate-200 rounded-lg bg-slate-50 cursor-pointer">
              <input
                type="checkbox"
                disabled={!subtitlesAvailable}
                checked={subtitlesAvailable ? renderConfig.includeSubtitles : false}
                onChange={(e) => setRenderConfig({ ...renderConfig, includeSubtitles: e.target.checked })}
              />
              Вшити субтитри {!subtitlesAvailable && <span className="text-slate-400">(пропущено/немає)</span>}
            </label>
            <button
              type="button"
              disabled={rendering || upstreamBlocked || consistencyReport.hasBlockingErrors || clips.length === 0}
              onClick={() => void handleRealRender()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer"
            >
              {rendering ? <Loader2 className="w-4 h-4 animate-spin" /> : <Film className="w-4 h-4" />}
              {rendering ? `Фоновий рендеринг ${renderProgress}%...` : 'Рендерити відео (FFmpeg)'}
            </button>
            {rendering && activeRenderJobId && (
              <>
                <button
                  type="button"
                  onClick={async () => {
                    await pauseJob(activeRenderJobId);
                    setRendering(false);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-amber-800 border border-amber-300 rounded-lg hover:bg-amber-50 cursor-pointer"
                >
                  <Pause className="w-3.5 h-3.5" /> {t('pause_job')}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await cancelJob(activeRenderJobId);
                    setRendering(false);
                    setActiveRenderJobId(undefined);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-red-700 border border-red-200 rounded-lg hover:bg-red-50 cursor-pointer"
                >
                  <XCircle className="w-3.5 h-3.5" /> {t('cancel')}
                </button>
              </>
            )}
          </div>
        </div>

        {/* Project Render Jobs Queue (Resumable Control) */}
        {projectProducerJobs.length > 0 && (
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2 text-xs">
            <div className="font-semibold text-slate-900">Фонові завдання рендерингу ({projectProducerJobs.length})</div>
            <div className="space-y-1.5">
              {projectProducerJobs.slice(0, 4).map((job) => (
                <div
                  key={job.id}
                  className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded border border-slate-100 bg-slate-50"
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-slate-900">{job.operation}</span>
                    <span className="ml-2 font-mono text-slate-500 tabular-nums">
                      [{job.status} · {job.progress}%]
                    </span>
                    {(job.resultSummary || job.errorMessage) && (
                      <div className="text-[11px] text-slate-600 truncate">{job.resultSummary || job.errorMessage}</div>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {(job.status === 'running' || job.status === 'queued') && (
                      <button
                        type="button"
                        onClick={async () => {
                          await pauseJob(job.id);
                          setRendering(false);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 border border-amber-300 text-amber-800 rounded hover:bg-amber-50 cursor-pointer"
                      >
                        <Pause className="w-3 h-3" /> {t('pause_job')}
                      </button>
                    )}
                    {job.resumable !== false &&
                      (job.status === 'paused' || job.status === 'interrupted' || job.status === 'recoverable' || job.status === 'failed') && (
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await resumeJob(job.id);
                          if (res.ok && res.resumedExecution) {
                            setActiveRenderJobId(job.id);
                            setRendering(true);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 border border-emerald-300 text-emerald-800 rounded hover:bg-emerald-50 cursor-pointer"
                      >
                        <Play className="w-3 h-3" /> {t('resume_job')}
                      </button>
                    )}
                    {job.resumable === false && (job.status === 'interrupted' || job.status === 'failed') && (
                      <span
                        title="Завдання перервано без збереженого вхідного payload — запустіть рендеринг повторно"
                        className="px-2 py-1 text-[10px] font-medium bg-slate-100 text-slate-500 border border-slate-200 rounded"
                      >
                        Не можна відновити
                      </span>
                    )}
                    {(job.status === 'running' || job.status === 'queued' || job.status === 'paused' || job.status === 'interrupted' || job.status === 'recoverable') && (
                      <button
                        type="button"
                        onClick={async () => {
                          await cancelJob(job.id);
                          if (activeRenderJobId === job.id) {
                            setRendering(false);
                            setActiveRenderJobId(undefined);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 border border-red-200 text-red-700 rounded hover:bg-red-50 cursor-pointer"
                      >
                        <XCircle className="w-3 h-3" /> {t('cancel')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Structured AI Producer Edit Plan */}
        {editPlan && (
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                План монтажу (Edit Plan · {editPlan.reasoningModelUsed})
              </h3>
              <span className="text-xs text-slate-500">
                {editPlan.overallPacing} · Субтитри: {editPlan.subtitlesSynced ? 'синхронізовано' : 'вимкнено'}
              </span>
            </div>
            <div className="text-xs text-slate-700 bg-slate-50 border border-slate-100 rounded p-3 space-y-1">
              <div><strong>Настрій:</strong> {editPlan.storyMood}</div>
              <div><strong>Стратегія аудіоміксу:</strong> {editPlan.audioMixStrategy}</div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-3 py-2 font-medium">Сцена</th>
                    <th className="px-3 py-2 font-medium">Таймінг</th>
                    <th className="px-3 py-2 font-medium">Перехід / Рух камери</th>
                    <th className="px-3 py-2 font-medium">Темп / Озвучення</th>
                    <th className="px-3 py-2 font-medium">Музика / SFX Cue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {editPlan.scenes.map((s) => (
                    <tr key={s.sceneIndex}>
                      <td className="px-3 py-2 font-medium text-slate-900">
                        #{s.sceneIndex} {s.title}
                      </td>
                      <td className="px-3 py-2 font-mono tabular-nums text-slate-600">
                        {s.startSec.toFixed(1)}s (+{s.durationSec.toFixed(1)}s)
                      </td>
                      <td className="px-3 py-2 text-slate-700">
                        {s.transition} · <code>{s.motionTreatment}</code>
                      </td>
                      <td className="px-3 py-2 text-slate-600">{s.pacingNote} · {s.narrationSyncNote}</td>
                      <td className="px-3 py-2 text-slate-600">{s.musicAmbienceCue} / {s.sfxCue}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* AI Assembly Recommendations */}
        {aiSuggestions.length > 0 && stage.mode !== 'manual' && (
          <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 text-xs text-slate-700 space-y-1">
            <div className="font-semibold text-slate-900">Рекомендації AI Producer:</div>
            {aiSuggestions.map((s, idx) => (
              <div key={idx}>• {s}</div>
            ))}
          </div>
        )}

        {/* 7-Track Multi-Layer Timeline Editor */}
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between text-xs text-slate-500">
            <span className="font-semibold text-slate-900">Монтажна часова шкала (7 доріжок)</span>
            <span className="font-mono tabular-nums">Загальна тривалість шкали: {maxTimelineSec.toFixed(1)} с</span>
          </div>

          <div className="divide-y divide-slate-200 overflow-x-auto">
            {TRACK_META.map((track) => {
              const trackClips = clips.filter((c) => c.track === track.id);
              return (
                <div key={track.id} className="flex items-stretch min-w-[760px]">
                  <div className="w-48 shrink-0 px-3 py-2.5 bg-slate-50 border-r border-slate-200 flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-800 truncate">{track.label}</span>
                    {track.id !== 'subtitles' && (
                      <label
                        title={`Завантажити файл на доріжку ${track.label}`}
                        className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <input
                          type="file"
                          accept={
                            track.id === 'video'
                              ? 'video/*'
                              : track.id === 'images'
                                ? 'image/*'
                                : 'audio/*'
                          }
                          className="sr-only"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handleUploadTrackMedia(track.id, f);
                          }}
                        />
                      </label>
                    )}
                  </div>
                  <div className="flex-1 relative h-12 bg-white p-1.5">
                    {trackClips.map((clip) => {
                      const leftPct = Math.min(95, (clip.startSec / maxTimelineSec) * 100);
                      const widthPct = Math.max(6, (clip.durationSec / maxTimelineSec) * 100);
                      const isSel = selectedClipId === clip.id;
                      return (
                        <button
                          key={clip.id}
                          type="button"
                          onClick={() => setSelectedClipId(clip.id)}
                          style={{ left: `${leftPct}%`, width: `${Math.min(100 - leftPct, widthPct)}%` }}
                          className={`absolute top-1.5 bottom-1.5 px-2 rounded border text-[11px] font-medium truncate text-left cursor-pointer ${track.color} ${
                            isSel ? 'ring-2 ring-slate-900' : ''
                          }`}
                        >
                          {clip.label} ({clip.durationSec.toFixed(1)}s)
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Selected Clip Inspector + Audio Mixer */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h3 className="text-sm font-semibold text-slate-900">Редагування вибраного кліпу</h3>
            {!selectedClip ? (
              <p className="text-xs text-slate-500 py-4">
                Натисніть на будь-який фрагмент на монтажній шкалі, щоб змінити таймінг, рух камери (Zoom/Pan), гучність, fade або джерело ліцензії.
              </p>
            ) : (
              <div className="space-y-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900">{selectedClip.label}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => splitSelectedClip(selectedClip)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                    >
                      <Scissors className="w-3 h-3" /> Розділити
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setClips((prev) => prev.filter((c) => c.id !== selectedClip.id));
                        setSelectedClipId(null);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-red-600 border border-red-200 rounded hover:bg-red-50 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" /> Видалити
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="block text-slate-600 mb-1">Початок (с)</label>
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={selectedClip.startSec}
                      onChange={(e) =>
                        setClips((prev) =>
                          prev.map((c) =>
                            c.id === selectedClip.id ? { ...c, startSec: Number(e.target.value) } : c
                          )
                        )
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">Тривалість (с)</label>
                    <input
                      type="number"
                      min={1}
                      step={0.5}
                      value={selectedClip.durationSec}
                      onChange={(e) =>
                        setClips((prev) =>
                          prev.map((c) =>
                            c.id === selectedClip.id ? { ...c, durationSec: Number(e.target.value) } : c
                          )
                        )
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">Fade In (с)</label>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      step={0.1}
                      value={selectedClip.fadeInSec}
                      onChange={(e) =>
                        setClips((prev) =>
                          prev.map((c) =>
                            c.id === selectedClip.id ? { ...c, fadeInSec: Number(e.target.value) } : c
                          )
                        )
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">Гучність</label>
                    <input
                      type="number"
                      min={0}
                      max={2}
                      step={0.1}
                      value={selectedClip.volume}
                      onChange={(e) =>
                        setClips((prev) =>
                          prev.map((c) =>
                            c.id === selectedClip.id ? { ...c, volume: Number(e.target.value) } : c
                          )
                        )
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded tabular-nums"
                    />
                  </div>
                </div>

                {selectedClip.track === 'images' && (
                  <div>
                    <label className="block text-slate-600 mb-1">Рух камери (FFmpeg Ken Burns)</label>
                    <select
                      value={selectedClip.motionTreatment || 'static'}
                      onChange={(e) =>
                        setClips((prev) =>
                          prev.map((c) =>
                            c.id === selectedClip.id
                              ? { ...c, motionTreatment: e.target.value as MotionTreatment }
                              : c
                          )
                        )
                      }
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                    >
                      <option value="static">Статичний кадр</option>
                      <option value="zoom_in">Плавне наближення (Zoom In)</option>
                      <option value="zoom_out">Плавне віддалення (Zoom Out)</option>
                      <option value="pan_right">Панорама праворуч (Pan Right)</option>
                      <option value="pan_left">Панорама ліворуч (Pan Left)</option>
                    </select>
                  </div>
                )}

                {(selectedClip.track === 'music' || selectedClip.track === 'ambience' || selectedClip.track === 'sfx') && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-100">
                    <div>
                      <label className="block text-slate-600 mb-1">Джерело аудіо</label>
                      <input
                        value={selectedClip.audioAttribution?.source || ''}
                        onChange={(e) =>
                          setClips((prev) =>
                            prev.map((c) =>
                              c.id === selectedClip.id
                                ? {
                                    ...c,
                                    audioAttribution: {
                                      source: e.target.value,
                                      licence: c.audioAttribution?.licence || 'CC0 / Local',
                                      commercialUseAllowed: c.audioAttribution?.commercialUseAllowed ?? true,
                                      originType: c.audioAttribution?.originType || 'free_library',
                                    },
                                  }
                                : c
                            )
                          )
                        }
                        placeholder="Напр.: Freesound / ACE-Step / Local Synth"
                        className="w-full px-2 py-1 border border-slate-300 rounded"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 mb-1">Ліцензія / умови використання</label>
                      <input
                        value={selectedClip.audioAttribution?.licence || ''}
                        onChange={(e) =>
                          setClips((prev) =>
                            prev.map((c) =>
                              c.id === selectedClip.id
                                ? {
                                    ...c,
                                    audioAttribution: {
                                      source: c.audioAttribution?.source || 'Вказано користувачем',
                                      licence: e.target.value,
                                      commercialUseAllowed: c.audioAttribution?.commercialUseAllowed ?? true,
                                      originType: c.audioAttribution?.originType || 'free_library',
                                    },
                                  }
                                : c
                            )
                          )
                        }
                        placeholder="CC0 / CC-BY 4.0 / Apache-2.0"
                        className="w-full px-2 py-1 border border-slate-300 rounded"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 4-Channel Audio Mixer + Audio Licence Tracker */}
          <div className="space-y-4">
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">Аудіомікшер (пріоритет розбірливості голосу)</h3>
              <div className="grid grid-cols-2 gap-4 text-xs">
                {[
                  { key: 'voiceGain' as const, label: 'Голос (Voice)' },
                  { key: 'musicGain' as const, label: 'Музика (Music)' },
                  { key: 'ambienceGain' as const, label: 'Атмосфера (Ambience)' },
                  { key: 'sfxGain' as const, label: 'Ефекти (SFX)' },
                ].map((ch) => (
                  <div key={ch.key}>
                    <div className="flex justify-between mb-1">
                      <span className="text-slate-700 font-medium">{ch.label}</span>
                      <span className="font-mono tabular-nums text-slate-500">
                        {Math.round(mix[ch.key] * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label={ch.label}
                      min={0}
                      max={1.5}
                      step={0.05}
                      value={mix[ch.key]}
                      onChange={(e) => setMix({ ...mix, [ch.key]: Number(e.target.value) })}
                      className="w-full"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2 text-xs">
              <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                <ShieldCheck className="w-4 h-4 text-emerald-700" />
                Облік джерел та ліцензій музики / SFX ({audioClipsWithAttribution.length})
              </div>
              {audioClipsWithAttribution.length === 0 ? (
                <div className="text-slate-500">
                  Додайте музику, атмосферу або SFX (локальний синтез, ACE-Step або CC0/CC-BY файли) — тут відобразиться їх ліцензія.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {audioClipsWithAttribution.map((c) => (
                    <div key={c.id} className="p-2 bg-slate-50 border border-slate-200 rounded flex justify-between gap-2">
                      <span className="font-medium text-slate-800">{c.label}</span>
                      <span className="text-slate-600">
                        {c.audioAttribution?.source || 'Локальний синтез'} ·{' '}
                        <strong>{c.audioAttribution?.licence || 'Zero-Cost'}</strong>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Real Final Video Player & Explicit Review Confirmation */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Фінальний перегляд готового відеофайлу</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Рендеринг виконується у фоновому процесі на сервері та зберігає стан навіть при оновленні сторінки.
              </p>
            </div>
            {renderedVideoUrl && (
              <div className="text-xs font-mono text-slate-600 tabular-nums">
                {renderedDurationSec?.toFixed(1)}s · {((renderedFileSizeBytes || 0) / 1024).toFixed(0)} KB
              </div>
            )}
          </div>

          {!renderedVideoUrl ? (
            <div className="py-12 bg-slate-50 border border-dashed border-slate-300 rounded-lg text-center text-xs text-slate-500">
              {rendering
                ? `Виконується фоновий рендеринг FFmpeg (${renderProgress}%)...`
                : 'Відео ще не відрендерено. Натисніть «Рендерити відео (FFmpeg)», щоб створити реальний відеофайл.'}
            </div>
          ) : renderedVideoMissingOnDisk ? (
            <div className="p-5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-900 space-y-1.5">
              <div className="font-semibold">
                Попередній фінальний відеофайл ({renderedVideoFileId}) відсутній у data/media/.
              </div>
              <p>
                Система заблокувала відтворення та затвердження відсутнього MP4. Відновіть файли Voice/Visual Studio, перезберіть шкалу та виконайте повторний рендеринг.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <video
                key={renderedVideoUrl}
                controls
                src={renderedVideoUrl}
                className="w-full max-h-[460px] bg-black rounded-lg"
              />
              <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={finalReviewConfirmed}
                    onChange={(e) => setFinalReviewConfirmed(e.target.checked)}
                  />
                  Я переглянув фінальне відео, перевірив звук і синхронізацію та підтверджую готовність до фінального пакування.
                </label>

                <div className="flex items-center gap-2">
                  <a
                    href={renderedVideoUrl}
                    download={`creator_os_${project.id}.${renderConfig.format}`}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
                  >
                    Завантажити файл
                  </a>
                  {finalReviewConfirmed && (
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                      <CheckCircle2 className="w-4 h-4" /> Готово до затвердження
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
