import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, Loader2, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  ProjectRecord,
  ScriptArtifactPayload,
  SubtitleArtifactPayload,
  SubtitleCue,
  SubtitleStyle,
  VoiceArtifactPayload,
} from '../../shared/contracts';
import { cuesToSrt, cuesToVtt, generateSubtitleCuesFromScenes } from '../../shared/subtitleUtils';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from '../../shared/httpResponse';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

export const SubtitleStudioModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { getApprovedPayload, getActivePayload, getProjectContext, saveModuleVersion, skipModule, notify } = useCreator();
  const stage = project.stages.subtitle_studio;
  const script = getApprovedPayload<ScriptArtifactPayload>(project.id, 'story_lab');
  const voice = getApprovedPayload<VoiceArtifactPayload>(project.id, 'voice_studio');
  const existingSub = getActivePayload<SubtitleArtifactPayload>(project.id, 'subtitle_studio');
  const projectContext = useMemo(() => getProjectContext(project.id), [getProjectContext, project.id]);

  const [enabled, setEnabled] = useState(existingSub?.enabled ?? stage.status !== 'Skipped');
  const [cues, setCues] = useState<SubtitleCue[]>(existingSub?.cues || []);
  const [style, setStyle] = useState<SubtitleStyle>(
    existingSub?.style || {
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 22,
      textColor: '#FFFFFF',
      backgroundColor: 'rgba(15, 23, 42, 0.78)',
      position: 'bottom',
    }
  );
  const [busy, setBusy] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [attribution, setAttribution] = useState<{
    providerId?: string;
    modelId?: string;
    modelUsed?: string;
    modelVersion?: string;
    fallbackUsed?: boolean;
    fallbackReason?: string;
  }>({
    modelUsed: existingSub?.modelUsed,
    modelVersion: existingSub?.modelVersion,
  });

  useEffect(() => {
    setValidationErrors([]);
    if (existingSub) {
      setCues(existingSub.cues || []);
      setStyle(existingSub.style);
      setEnabled(stage.status === 'Skipped' ? false : Boolean(existingSub.enabled));
      setAttribution({
        modelUsed: existingSub.modelUsed,
        modelVersion: existingSub.modelVersion,
      });
      return;
    }
    setCues([]);
    setStyle({
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 22,
      textColor: '#FFFFFF',
      backgroundColor: 'rgba(15, 23, 42, 0.78)',
      position: 'bottom',
    });
    setEnabled(stage.status !== 'Skipped');
    setAttribution({});
  }, [existingSub, project.id, stage.status]);

  const handleGenerateFromScript = () => {
    if (!script) {
      notify('error', 'Спочатку затвердіть сценарій у Story Lab.');
      return;
    }
    const durations: Record<number, number> = {};
    voice?.segments.forEach((seg) => {
      durations[seg.sceneIndex] = seg.durationSec;
    });
    const generated = generateSubtitleCuesFromScenes(script.scenes, durations);
    setCues(generated);
    setEnabled(true);
    setValidationErrors([]);
    setAttribution({
      providerId: 'local_media',
      modelId: 'local-script-sync',
      modelUsed: 'Deterministic Script-to-Subtitle Aligner',
      modelVersion: 'creatoros-subtitle-sync-1.0',
      fallbackUsed: false,
      fallbackReason: undefined,
    });
    notify('success', `Сформовано ${generated.length} коротких читабельних реплік.`);
  };

  const handleTranscribeAudio = async () => {
    const targetAudio = voice?.combinedMediaUrl || voice?.segments.find((s) => s.mediaUrl)?.mediaUrl;
    if (!targetAudio) {
      notify('error', 'Немає згенерованого аудіофайлу у Voice Studio.');
      return;
    }
    setBusy(true);
    setValidationErrors([]);
    try {
      const audioFilename = targetAudio.split('/').pop();
      const sceneDurationsSec: Record<number, number> = {};
      voice?.segments.forEach((seg) => {
        if (seg.durationSec > 0) sceneDurationsSec[seg.sceneIndex] = seg.durationSec;
      });
      const res = await fetch('/api/modules/subtitle-studio/auto-generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          audioFilename,
          language: script?.language || project.settings.defaultLanguage,
          scenes: script?.scenes || [],
          sceneDurationsSec,
        }),
      });
      const parsed = await readJsonResponseSafely<{
        cues?: SubtitleCue[];
        providerId?: string;
        modelId?: string;
        modelUsed?: string;
        modelVersion?: string;
        fallbackUsed?: boolean;
        fallbackReason?: string;
        error?: string;
        retryAfterSec?: number;
      }>(res);
      if (!res.ok || !parsed.data) {
        const fullMsg = extractErrorMessageFromSafeJson(parsed, 'Помилка розпізнавання аудіо');
        setValidationErrors([fullMsg]);
        notify('error', fullMsg);
        return;
      }
      const json = parsed.data;
      setCues(json.cues || []);
      setEnabled(true);
      setAttribution({
        providerId: json.providerId,
        modelId: json.modelId,
        modelUsed: json.modelUsed,
        modelVersion: json.modelVersion,
        fallbackUsed: Boolean(json.fallbackUsed),
        fallbackReason: json.fallbackReason,
      });
      notify('success', `Аудіо розпізнано (${(json.cues || []).length} субтитрів · ${json.modelUsed || 'Zero-Cost STT'}).`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка розпізнавання аудіо');
    } finally {
      setBusy(false);
    }
  };

  const downloadTextFile = (content: string, filename: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const normalizedCues = cues.map((cue, idx) => ({ ...cue, index: idx + 1 }));
  const srtContent = cuesToSrt(normalizedCues);
  const vttContent = cuesToVtt(normalizedCues);

  const buildPayload = (): SubtitleArtifactPayload => ({
    enabled,
    cues: normalizedCues,
    style,
    srtContent,
    vttContent,
    modelUsed: attribution.modelUsed,
    modelVersion: attribution.modelVersion,
  });

  const handleSaveOrApprove = async (approve: boolean) => {
    setValidationErrors([]);
    const res = await saveModuleVersion({
      projectId: project.id,
      moduleId: 'subtitle_studio',
      type: 'subtitles',
      label: approve
        ? enabled
          ? `Субтитри (${cues.length}) · Затверджено`
          : 'Без субтитрів'
        : `Субтитри (${cues.length})`,
      payload: buildPayload(),
      approve,
      ...attribution,
      operation:
        attribution.modelId === 'local-faster-whisper' ? 'speech_transcription' : 'subtitle_generation',
      generationParams: { enabled, cueCount: cues.length },
    });
    if (!res.ok) {
      setValidationErrors(
        res.validation?.errors?.length ? res.validation.errors : [res.error || 'Помилка збереження субтитрів']
      );
    }
  };

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="subtitle_studio"
        title="04. Subtitle Studio"
        subtitle="Необов’язковий етап (Whisper / whisper.cpp / синхронізація сценарію): якщо субтитри вимкнено, основний workflow продовжується без блокування."
        currentMode={stage.mode}
        optional
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableApprove={enabled && cues.length === 0}
      />

      <div className="max-w-7xl mx-auto p-6 space-y-6">
        {validationErrors.length > 0 && (
          <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-1">
            <div className="font-semibold">Помилка Subtitle Studio:</div>
            {validationErrors.map((err, i) => (
              <div key={i}>• {err}</div>
            ))}
          </div>
        )}

        {attribution.fallbackUsed && attribution.fallbackReason && (
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold">STT Fallback ({attribution.modelUsed}): </span>
              {attribution.fallbackReason}
            </div>
          </div>
        )}

        {projectContext && (
          <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 text-xs text-slate-700 flex flex-wrap items-center justify-between gap-2">
            <span>
              <strong>Спільний контекст:</strong> Сцен у сценарії: {projectContext.scenes.length} · Загальний таймінг голосу:{' '}
              {projectContext.totalActualVoiceDurationSec.toFixed(1)}s · Сцен із субтитрами:{' '}
              {projectContext.scenes.filter((s) => s.linkedAssets.subtitleCuesCount > 0).length}
            </span>
            <span className="font-mono text-[11px] text-slate-500">
              Мова: {projectContext.story.language}
            </span>
          </div>
        )}

        {/* Optional Decision Switch */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
          <div className="inline-flex bg-slate-100 p-1 rounded-lg border border-slate-200">
            <button
              type="button"
              onClick={() => setEnabled(true)}
              className={`px-4 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                enabled ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              Add Subtitles (Додати субтитри)
            </button>
            <button
              type="button"
              onClick={() => {
                setEnabled(false);
                void skipModule(project.id, 'subtitle_studio');
              }}
              className={`px-4 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                !enabled ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              No Subtitles (Пропустити етап)
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleGenerateFromScript}
              className="px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
            >
              Зі сценарію (короткі фрагменти)
            </button>
            {stage.mode !== 'manual' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleTranscribeAudio()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                Розпізнати аудіо (Whisper / STT)
              </button>
            )}
            <button
              type="button"
              disabled={cues.length === 0}
              onClick={() => downloadTextFile(srtContent, `${project.id}.srt`)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> SRT
            </button>
            <button
              type="button"
              disabled={cues.length === 0}
              onClick={() => downloadTextFile(vttContent, `${project.id}.vtt`)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> VTT
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
          {/* Style & Preview */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h3 className="text-sm font-semibold text-slate-900">Стиль та попередній перегляд</h3>
            <div className="aspect-video bg-slate-900 rounded-lg relative overflow-hidden flex items-center justify-center p-4">
              <div
                className={`absolute left-4 right-4 text-center px-3 py-1.5 rounded ${
                  style.position === 'top'
                    ? 'top-4'
                    : style.position === 'middle'
                      ? 'top-1/2 -translate-y-1/2'
                      : 'bottom-4'
                }`}
                style={{
                  fontFamily: style.fontFamily,
                  fontSize: `${Math.max(12, Math.min(24, style.fontSize * 0.75))}px`,
                  color: style.textColor,
                  backgroundColor: style.backgroundColor,
                }}
              >
                {cues[0]?.text || 'Приклад читабельних субтитрів\nу 1–2 короткі рядки'}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-slate-600 mb-1">Розмір шрифту (px)</label>
                <input
                  type="number"
                  min={14}
                  max={42}
                  value={style.fontSize}
                  onChange={(e) => {
                    const parsedVal = Number(e.target.value);
                    setStyle({
                      ...style,
                      fontSize: Number.isFinite(parsedVal) && parsedVal > 0 ? Math.min(48, Math.max(12, parsedVal)) : 22,
                    });
                  }}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Позиція</label>
                <select
                  value={style.position}
                  onChange={(e) =>
                    setStyle({ ...style, position: e.target.value as 'bottom' | 'middle' | 'top' })
                  }
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="bottom">Знизу</option>
                  <option value="middle">По центру</option>
                  <option value="top">Згори</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Колір тексту</label>
                <input
                  type="color"
                  value={style.textColor}
                  onChange={(e) => setStyle({ ...style, textColor: e.target.value })}
                  className="w-full h-8 border border-slate-300 rounded cursor-pointer"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Шрифт</label>
                <select
                  value={style.fontFamily}
                  onChange={(e) => setStyle({ ...style, fontFamily: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="Plus Jakarta Sans">Plus Jakarta Sans</option>
                  <option value="DM Sans">DM Sans</option>
                  <option value="JetBrains Mono">JetBrains Mono</option>
                </select>
              </div>
            </div>
          </div>

          {/* Cue Editor */}
          <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Таймінг та редагування реплік ({cues.length})</h3>
              <button
                type="button"
                onClick={() =>
                  setCues((prev) => {
                    const lastEnd = prev[prev.length - 1]?.endSec ?? 0;
                    const idx = prev.length + 1;
                    return [
                      ...prev,
                      {
                        id: `cue_${Date.now()}`,
                        index: idx,
                        startSec: lastEnd,
                        endSec: lastEnd + 3,
                        text: 'Нова репліка',
                      },
                    ];
                  })
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Додати репліку
              </button>
            </div>

            {cues.length === 0 ? (
              <p className="text-xs text-slate-500 py-8 text-center">
                Немає субтитрів. Натисніть «Зі сценарію» або «Розпізнати аудіо».
              </p>
            ) : (
              <div className="space-y-2 max-h-[500px] overflow-y-auto pr-1">
                {cues.map((cue, idx) => (
                  <div key={cue.id} className="flex items-start gap-2 p-2.5 border border-slate-200 rounded-lg bg-slate-50/50">
                    <span className="text-xs font-mono text-slate-400 pt-1.5 tabular-nums">#{idx + 1}</span>
                    <input
                      type="number"
                      step={0.1}
                      aria-label={`Початок репліки ${idx + 1}`}
                      value={cue.startSec}
                      onChange={(e) =>
                        setCues((prev) =>
                          prev.map((c) => (c.id === cue.id ? { ...c, startSec: Number(e.target.value) } : c))
                        )
                      }
                      className="w-16 px-2 py-1 text-xs border border-slate-300 rounded bg-white font-mono tabular-nums"
                    />
                    <input
                      type="number"
                      step={0.1}
                      aria-label={`Кінець репліки ${idx + 1}`}
                      value={cue.endSec}
                      onChange={(e) =>
                        setCues((prev) =>
                          prev.map((c) => (c.id === cue.id ? { ...c, endSec: Number(e.target.value) } : c))
                        )
                      }
                      className="w-16 px-2 py-1 text-xs border border-slate-300 rounded bg-white font-mono tabular-nums"
                    />
                    <textarea
                      rows={2}
                      aria-label={`Текст репліки ${idx + 1}`}
                      value={cue.text}
                      onChange={(e) =>
                        setCues((prev) =>
                          prev.map((c) => (c.id === cue.id ? { ...c, text: e.target.value } : c))
                        )
                      }
                      className="flex-1 px-2.5 py-1 text-xs border border-slate-300 rounded bg-white"
                    />
                    <button
                      type="button"
                      aria-label={`Видалити репліку ${idx + 1}`}
                      onClick={() => setCues((prev) => prev.filter((c) => c.id !== cue.id))}
                      className="p-1.5 text-red-600 hover:bg-red-50 rounded cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
