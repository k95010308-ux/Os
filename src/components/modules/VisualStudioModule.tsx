import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clapperboard, ImagePlus, Loader2, Upload } from 'lucide-react';
import {
  ProjectRecord,
  ScriptArtifactPayload,
  VisualArtifactPayload,
  VisualAssetItem,
} from '../../shared/contracts';
import { evaluateVisualScriptCorrespondence } from '../../shared/visualCorrespondence';
import { composeSceneContextNotes } from '../../shared/projectContext';
import {
  describeVisualConsistencySupport,
  evaluateProviderCapabilities,
} from '../../shared/providerCapabilities';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from '../../shared/httpResponse';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

export const VisualStudioModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { data, t, getApprovedPayload, getActivePayload, getProjectContext, saveModuleVersion, uploadMediaFile, notify } = useCreator();
  const stage = project.stages.visual_studio;
  const script = getApprovedPayload<ScriptArtifactPayload>(project.id, 'story_lab');
  const existingVisual = getActivePayload<VisualArtifactPayload>(project.id, 'visual_studio');
  const projectContext = useMemo(() => getProjectContext(project.id), [getProjectContext, project.id]);

  const [styleBible, setStyleBible] = useState(
    existingVisual?.styleBible ||
      'Кінематографічне 35mm світло, приглушені холодні тони, глибокі тіні, єдина візуальна атмосфера між сценами'
  );
  const [aspectRatio, setAspectRatio] = useState<'16:9' | '9:16' | '1:1'>(
    existingVisual?.aspectRatio || project.settings.aspectRatio || '16:9'
  );
  const [directorSummary, setDirectorSummary] = useState<string>(existingVisual?.directorSummary || '');
  const [items, setItems] = useState<VisualAssetItem[]>(existingVisual?.items || []);
  const [busySceneId, setBusySceneId] = useState<string | null>(null);
  const [directorBusy, setDirectorBusy] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [attribution, setAttribution] = useState<{
    providerId?: string;
    modelId?: string;
    modelUsed?: string;
    modelVersion?: string;
    fallbackUsed?: boolean;
    fallbackReason?: string;
  }>({});

  useEffect(() => {
    if (existingVisual) {
      setStyleBible(
        existingVisual.styleBible ||
          'Кінематографічне 35mm світло, приглушені холодні тони, глибокі тіні, єдина візуальна атмосфера між сценами'
      );
      setAspectRatio(existingVisual.aspectRatio || project.settings.aspectRatio || '16:9');
      setDirectorSummary(existingVisual.directorSummary || '');

      if (script?.scenes?.length) {
        const existingByScene = new Map<string, VisualAssetItem>();
        for (const it of existingVisual.items || []) {
          existingByScene.set(it.sceneId || `idx_${it.sceneIndex}`, it);
        }
        setItems(
          script.scenes.map((scene) => {
            const matched =
              existingByScene.get(scene.id) ||
              (existingVisual.items || []).find((i) => i.sceneIndex === scene.index);
            if (matched) {
              return { ...matched, sceneId: scene.id, sceneIndex: scene.index };
            }
            return {
              id: `vis_${scene.id}`,
              sceneId: scene.id,
              sceneIndex: scene.index,
              description: scene.visualPrompt || scene.title,
              styleBible: existingVisual.styleBible,
              aspectRatio: existingVisual.aspectRatio || project.settings.aspectRatio || '16:9',
              sourceType: 'generated_local',
              mediaFileId: '',
              mediaUrl: '',
              mimeType: 'image/png',
              durationSec: scene.estimatedDurationSec,
            };
          })
        );
      } else {
        setItems(existingVisual.items || []);
      }
      return;
    }

    const defaultStyleBible =
      projectContext?.visualStyleBible.stylePrompt ||
      'Кінематографічне 35mm світло, приглушені холодні тони, глибокі тіні, єдина візуальна атмосфера між сценами';
    const defaultAspect = project.settings.aspectRatio || '16:9';
    setStyleBible(defaultStyleBible);
    setAspectRatio(defaultAspect);
    setDirectorSummary('');
    setAttribution({});
    setValidationErrors([]);

    if (script) {
      setItems(
        script.scenes.map((scene) => {
          const notes = composeSceneContextNotes(scene, projectContext || undefined);
          return {
            id: `vis_${scene.id}`,
            sceneId: scene.id,
            sceneIndex: scene.index,
            description: notes.directorPrompt || scene.visualPrompt || scene.title,
            sceneGoal: notes.sceneGoal,
            charactersNote: notes.charactersNote,
            locationNote: notes.locationNote,
            timeAndLightingNote: notes.timeAndLightingNote,
            atmosphereNote: notes.atmosphereNote,
            continuityNote: notes.continuityNote,
            referenceCharacterIds: notes.referenceCharacterIds,
            referenceLocationId: notes.referenceLocationId,
            referenceImageFileId: notes.referenceImageFileId,
            consistencySeed: notes.consistencySeed,
            styleBible: defaultStyleBible,
            aspectRatio: defaultAspect,
            sourceType: 'generated_local',
            mediaFileId: '',
            mediaUrl: '',
            mimeType: 'image/png',
            durationSec: scene.estimatedDurationSec,
          };
        })
      );
    } else {
      setItems([]);
    }
  }, [existingVisual, project.id, project.settings.aspectRatio, projectContext, script]);

  const runVisualDirector = async () => {
    if (!script) {
      notify('error', 'Для Visual Director спочатку затвердіть сценарій у Story Lab.');
      return;
    }
    setDirectorBusy(true);
    try {
      const res = await fetch('/api/modules/visual-studio/director-prompts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id, script, styleBible }),
      });
      const parsed = await readJsonResponseSafely<{
        summary?: string;
        modelUsed?: string;
        fallbackUsed?: boolean;
        fallbackReason?: string;
        items?: any[];
        error?: string;
        retryAfterSec?: number;
      }>(res);
      if (!res.ok || !parsed.data) {
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Помилка Visual Director'));
        return;
      }
      const json = parsed.data;
      setDirectorSummary(`${json.summary || ''} (${json.modelUsed || ''})`);
      if (json.fallbackUsed) {
        setAttribution((prev) => ({
          ...prev,
          fallbackUsed: true,
          fallbackReason: json.fallbackReason || prev.fallbackReason,
        }));
      }
      const byScene = new Map<number, any>();
      (json.items || []).forEach((d: any) => byScene.set(d.sceneIndex, d));

      setItems((prev) =>
        prev.map((it) => {
          const dir = byScene.get(it.sceneIndex);
          if (!dir) return it;
          return {
            ...it,
            description: dir.directorPrompt || it.description,
            directorPrompt: dir.directorPrompt,
            sceneGoal: dir.sceneGoal || it.sceneGoal,
            charactersNote: dir.charactersNote,
            locationNote: dir.locationNote,
            timeAndLightingNote: dir.timeAndLightingNote || it.timeAndLightingNote,
            atmosphereNote: dir.atmosphereNote,
            continuityNote: dir.continuityNote || it.continuityNote,
            referenceCharacterIds: dir.referenceCharacterIds || it.referenceCharacterIds,
            referenceLocationId: dir.referenceLocationId || it.referenceLocationId,
            referenceImageFileId: dir.referenceImageFileId || it.referenceImageFileId,
            consistencySeed: dir.consistencySeed || it.consistencySeed,
          };
        })
      );
      notify('success', `Visual Director сформував детальні промпти для ${json.items?.length || 0} сцен.`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка Visual Director');
    } finally {
      setDirectorBusy(false);
    }
  };

  const isMediaAvailable = React.useCallback(
    (mediaFileId: string): boolean => {
      if (!mediaFileId) return false;
      const map = data?.mediaHealthMap;
      if (!map || !(mediaFileId in map)) return true;
      return Boolean(map[mediaFileId].existsOnDisk && map[mediaFileId].integrityOk);
    },
    [data?.mediaHealthMap]
  );

  const generateVisualForScene = async (
    item: VisualAssetItem,
    genMode: 'ai' | 'procedural_preview' = 'ai'
  ): Promise<boolean> => {
    setBusySceneId(item.id);
    setValidationErrors([]);
    try {
      const res = await fetch('/api/modules/visual-studio/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          sceneId: item.sceneId,
          sceneIndex: item.sceneIndex,
          title: item.locationNote || item.description,
          prompt: item.directorPrompt || item.description,
          directorPrompt: item.directorPrompt,
          charactersNote: item.charactersNote,
          locationNote: item.locationNote,
          timeAndLightingNote: item.timeAndLightingNote,
          atmosphereNote: item.atmosphereNote,
          seed: item.consistencySeed,
          referenceCharacterIds: item.referenceCharacterIds,
          referenceLocationId: item.referenceLocationId,
          referenceImageFileId: item.referenceImageFileId,
          styleBible,
          genre: script?.genre || project.settings.defaultGenre,
          aspectRatio,
          mode: genMode,
        }),
      });
      const parsed = await readJsonResponseSafely<any>(res);
      if (!res.ok || !parsed.data) {
        const msg = extractErrorMessageFromSafeJson(parsed, 'Помилка генерації зображення');
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id ? { ...it, errorDetails: msg } : it
          )
        );
        setValidationErrors((prev) => (prev.includes(msg) ? prev : [...prev, msg]));
        notify('error', msg);
        return false;
      }
      const json = parsed.data;
      setItems((prev) =>
        prev.map((it) =>
          it.id === item.id
            ? {
                ...it,
                mediaFileId: json.mediaFile.id,
                mediaUrl: json.mediaFile.url,
                mimeType: json.mediaFile.mimeType,
                sourceType: json.sourceType,
                providerId: json.providerId,
                modelId: json.modelId,
                modelUsed: json.modelUsed,
                modelVersion: json.modelVersion,
                consistencySeed: json.consistencySeed ?? it.consistencySeed,
                consistencySupportLevel: json.consistencySupportLevel,
                consistencyLimitation: json.consistencyLimitation,
                referenceCharacterIds: json.referenceCharacterIds || it.referenceCharacterIds,
                referenceLocationId: json.referenceLocationId || it.referenceLocationId,
                referenceImageFileId: json.referenceImageFileId || it.referenceImageFileId,
                taskId: json.jobId,
                errorDetails: undefined,
                generatedAt: new Date().toISOString(),
                styleBible,
                aspectRatio,
              }
            : it
        )
      );
      setAttribution({
        providerId: json.providerId,
        modelId: json.modelId,
        modelUsed: json.modelUsed,
        modelVersion: json.modelVersion,
        fallbackUsed: Boolean(json.fallbackUsed),
        fallbackReason: json.fallbackReason,
      });
      notify('success', `Сцена #${item.sceneIndex} готова (${json.modelUsed})`);
      return true;
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка генерації');
      return false;
    } finally {
      setBusySceneId(null);
    }
  };

  const generateMissingLocal = async (genMode: 'ai' | 'procedural_preview' = 'procedural_preview') => {
    const missing = items.filter((it) => !it.mediaFileId || !isMediaAvailable(it.mediaFileId));
    if (missing.length === 0) {
      notify('info', 'Усі сцени вже мають валідні візуальні файли на диску.');
      return;
    }
    for (const item of missing) {
      const ok = await generateVisualForScene(item, genMode);
      if (!ok) break;
    }
  };

  const generateAllScenes = async (genMode: 'ai' | 'procedural_preview') => {
    for (const item of items) {
      const ok = await generateVisualForScene(item, genMode);
      if (!ok) break;
    }
  };

  const handleUploadVisual = async (itemId: string, file: File) => {
    setBusySceneId(itemId);
    try {
      const kind = file.type.startsWith('video/') ? 'video' : 'image';
      const mediaFile = await uploadMediaFile(project.id, kind, file, file.name);
      setItems((prev) =>
        prev.map((it) =>
          it.id === itemId
            ? {
                ...it,
                mediaFileId: mediaFile.id,
                mediaUrl: mediaFile.url,
                mimeType: mediaFile.mimeType,
                sourceType: 'uploaded',
                modelUsed: 'Завантажено користувачем',
                errorDetails: undefined,
              }
            : it
        )
      );
      notify('success', `Файл ${file.name} завантажено`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка завантаження');
    } finally {
      setBusySceneId(null);
    }
  };

  const buildPayload = (): VisualArtifactPayload => ({
    styleBible,
    aspectRatio,
    directorSummary,
    items,
  });

  const correspondence = useMemo(
    () => (script ? evaluateVisualScriptCorrespondence({ script, items }) : null),
    [script, items]
  );

  const missingOnDiskItems = useMemo(
    () => items.filter((i) => !i.mediaFileId || !isMediaAvailable(i.mediaFileId)),
    [isMediaAvailable, items]
  );
  const hasAnyVisual = items.some((i) => Boolean(i.mediaFileId) && isMediaAvailable(i.mediaFileId));
  const allVisualsValidOnDisk = items.length > 0 && missingOnDiskItems.length === 0;
  const imageBackend = data?.settings.routing.localEndpoints.imageBackend || 'comfyui';
  const imageCapEval = useMemo(
    () =>
      evaluateProviderCapabilities(data?.models || [], {
        operation: 'image_generation',
        requireSceneDiffusion: true,
      }),
    [data?.models]
  );
  const activeVisualModelId =
    imageBackend === 'local_procedural'
      ? 'local-procedural-visual'
      : imageBackend === 'automatic1111'
        ? 'local-sdxl-checkpoint'
        : 'local-comfyui-flux';
  const consistencySupport = useMemo(
    () => describeVisualConsistencySupport(activeVisualModelId),
    [activeVisualModelId]
  );

  const handleSaveOrApprove = async (approve: boolean) => {
    setValidationErrors([]);
    const hasProcedural = items.some(
      (i) =>
        i.modelId === 'local-procedural-visual' ||
        i.consistencySupportLevel === 'procedural_non_diffusion' ||
        (i.sourceType === 'generated_local' && (i.modelUsed || '').toLowerCase().includes('procedural'))
    );
    const res = await saveModuleVersion({
      projectId: project.id,
      moduleId: 'visual_studio',
      type: 'visual_library',
      label: approve ? `${aspectRatio} · Затверджено` : `${aspectRatio} · Варіант`,
      payload: buildPayload(),
      approve,
      providerId: attribution.providerId,
      modelId: attribution.modelId,
      modelUsed: attribution.modelUsed || items.find((i) => i.modelUsed)?.modelUsed,
      modelVersion: attribution.modelVersion || items.find((i) => i.modelVersion)?.modelVersion,
      operation: hasProcedural ? 'image_generation_procedural_preview' : 'image_generation',
      generationParams: { aspectRatio, sceneCount: items.length, imageBackend },
      fallbackUsed: attribution.fallbackUsed ?? hasProcedural,
      fallbackReason:
        attribution.fallbackReason ||
        (hasProcedural ? 'Процедурний локальний PNG-рендер (дифузійна модель не підключена).' : undefined),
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
        moduleId="visual_studio"
        title="03. Visual Studio"
        subtitle="Visual Director Agent (аналіз персонажів, локацій і атмосфери), локальні open-weight моделі (FLUX.1-schnell / SDXL через ComfyUI/Diffusers) та процедурний прев’ю-рендер без платних API."
        currentMode={stage.mode}
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableApprove={!allVisualsValidOnDisk || !hasAnyVisual || Boolean(correspondence?.hasBlockingErrors)}
      />

      <div className="max-w-7xl mx-auto p-6 space-y-6">
        {missingOnDiskItems.length > 0 && (
          <div
            data-testid="visual-missing-disk-banner"
            className="p-4 bg-red-50 border border-red-200 rounded-lg text-xs text-red-900 flex flex-wrap items-center justify-between gap-3"
          >
            <div>
              <div className="font-semibold">
                Відсутні або пошкоджені фізичні зображення на диску ({missingOnDiskItems.length} з {items.length} сцен):
              </div>
              <div className="mt-0.5">
                Сцени #{missingOnDiskItems.map((m) => m.sceneIndex).join(', #')} не мають валідного файлу у data/media/. Затвердження та фінальний рендер заблоковано до відновлення.
              </div>
            </div>
            <button
              type="button"
              disabled={busySceneId !== null}
              onClick={() => void generateMissingLocal()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 font-semibold text-white bg-red-700 rounded-md hover:bg-red-800 disabled:opacity-50 cursor-pointer"
            >
              <ImagePlus className="w-3.5 h-3.5" />
              Перегенерувати відсутні ({missingOnDiskItems.length})
            </button>
          </div>
        )}

        {validationErrors.length > 0 && (
          <div
            data-testid="visual-validation-errors"
            className="p-4 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-1"
          >
            <div className="font-semibold">Помилка валідації Visual Studio:</div>
            {validationErrors.map((err, i) => (
              <div key={i}>• {err}</div>
            ))}
          </div>
        )}

        {projectContext && (
          <div
            data-testid="visual-shared-context-panel"
            className="bg-slate-50 border border-slate-200 rounded-lg p-4 text-xs space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-900">
                Спільний контекст проєкту та міжсценна узгодженість
              </span>
              <span className="font-mono text-[11px] text-slate-600">
                Персонажів: {projectContext.characters.length} · Локацій: {projectContext.locations.length} · Дифузійних моделей онлайн: {imageCapEval.matchedReadyCount}
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px] text-slate-700">
              <div>
                <strong>Атмосфера та світло:</strong> {projectContext.visualStyleBible.atmosphere} · {projectContext.visualStyleBible.lightingPalette}
              </div>
              <div>
                <strong>Режим узгодженості ({consistencySupport.level}):</strong>{' '}
                {consistencySupport.limitation || 'Reference/Seed підтримка активна'}
              </div>
            </div>
            {projectContext.characters.length > 0 && (
              <div className="text-[11px] text-slate-600">
                <strong>Якірні персонажі:</strong>{' '}
                {projectContext.characters.map((c) => `${c.name} (${c.clothingAndFeatures})`).join(' | ')}
              </div>
            )}
          </div>
        )}

        {correspondence && (
          <div
            data-testid="visual-correspondence-panel"
            className={`border rounded-lg p-4 text-xs space-y-2 ${
              correspondence.hasBlockingErrors
                ? 'bg-red-50 border-red-200 text-red-900'
                : correspondence.overallStatus === 'warning'
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-900'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold flex items-center gap-1.5">
                {correspondence.overallStatus === 'aligned' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                )}
                {t('visual_correspondence_title')}
              </span>
              <span className="font-mono uppercase text-[11px] font-semibold">
                {correspondence.overallStatus}
              </span>
            </div>
            {correspondence.blockingErrors.length > 0 && (
              <div className="space-y-0.5">
                {correspondence.blockingErrors.map((e, i) => (
                  <div key={i}>• {e}</div>
                ))}
              </div>
            )}
            {correspondence.warnings.length > 0 && (
              <div className="space-y-0.5 text-[11px]">
                {correspondence.warnings.slice(0, 4).map((w, i) => (
                  <div key={i}>• {w}</div>
                ))}
              </div>
            )}
          </div>
        )}
        {/* Visual Style Bible & Visual Director Bar */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
            <div className="md:col-span-3">
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="style-bible">
                Єдиний візуальний стиль між сценами (Style Bible — персонажі, локації, палітра, оптика)
              </label>
              <input
                id="style-bible"
                value={styleBible}
                onChange={(e) => setStyleBible(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="vis-aspect">
                Формат кадру
              </label>
              <select
                id="vis-aspect"
                value={aspectRatio}
                onChange={(e) => setAspectRatio(e.target.value as '16:9' | '9:16' | '1:1')}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
              >
                <option value="16:9">16:9 (1280×720 / FullHD)</option>
                <option value="9:16">9:16 (Vertical Shorts)</option>
                <option value="1:1">1:1 (Square)</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
            <div className="flex flex-wrap items-center gap-2">
              {stage.mode !== 'manual' && (
                <button
                  type="button"
                  disabled={directorBusy || !script}
                  onClick={() => void runVisualDirector()}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {directorBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Clapperboard className="w-4 h-4" />}
                  Запустити Visual Director Agent
                </button>
              )}
              {missingOnDiskItems.length > 0 && (
                <button
                  type="button"
                  disabled={busySceneId !== null || items.length === 0}
                  onClick={() => void generateMissingLocal('procedural_preview')}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer"
                >
                  <ImagePlus className="w-4 h-4" />
                  Процедурно відновити відсутні ({missingOnDiskItems.length})
                </button>
              )}
              {stage.mode !== 'manual' && (
                <button
                  type="button"
                  disabled={busySceneId !== null || items.length === 0}
                  onClick={() => void generateAllScenes('ai')}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-800 rounded-lg hover:bg-slate-700 disabled:opacity-50 cursor-pointer"
                >
                  <ImagePlus className="w-4 h-4" />
                  Згенерувати AI-зображення
                </button>
              )}
              <button
                type="button"
                disabled={busySceneId !== null || items.length === 0}
                onClick={() => void generateAllScenes('procedural_preview')}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-800 border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                <ImagePlus className="w-4 h-4" />
                Процедурні прев’ю-кадри (FFmpeg)
              </button>
            </div>
            <div className="text-xs text-slate-500">
              AI-генератор: <strong>{imageBackend}</strong> (без silent downgrade: при офлайні AI-запит повертає BLOCKED/OFFLINE, або запустіть явний процедурний PNG).
            </div>
          </div>

          {directorSummary && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700">
              {directorSummary}
            </div>
          )}
        </div>

        {/* Scene Cards Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {items.map((item) => {
            const sceneReport = correspondence?.sceneReports.find((r) => r.sceneIndex === item.sceneIndex);
            const itemHealth = item.mediaFileId ? data?.mediaHealthMap?.[item.mediaFileId] : undefined;
            const isMissingOnDisk = Boolean(item.mediaFileId && itemHealth && !itemHealth.existsOnDisk);
            const isCorruptOnDisk = Boolean(
              item.mediaFileId && itemHealth && itemHealth.existsOnDisk && !itemHealth.integrityOk
            );
            const canRenderMedia = Boolean(item.mediaUrl && !isMissingOnDisk && !isCorruptOnDisk);
            const isProcedural =
              item.sourceType === 'generated_local' &&
              Boolean(item.mediaFileId) &&
              (item.modelUsed || '').toLowerCase().includes('procedural');

            return (
            <div key={item.id} className="bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
              <div className="aspect-video bg-slate-900 relative flex items-center justify-center overflow-hidden">
                {canRenderMedia ? (
                  item.mimeType.startsWith('video/') ? (
                    <video src={item.mediaUrl} controls className="w-full h-full object-cover" />
                  ) : (
                    <img
                      src={item.mediaUrl}
                      alt={`Сцена ${item.sceneIndex}`}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  )
                ) : (
                  <div className="text-center px-6 space-y-1">
                    <div className="text-xs font-mono text-slate-400">
                      Сцена #{item.sceneIndex} {item.mediaFileId ? `· ${item.mediaFileId}` : ''}
                    </div>
                    <div className={`text-xs font-medium ${isMissingOnDisk || isCorruptOnDisk ? 'text-amber-300' : 'text-slate-300'}`}>
                      {isMissingOnDisk
                        ? 'Файл відсутній на диску (data/media/)'
                        : isCorruptOnDisk
                          ? `Пошкоджений файл (${itemHealth?.integrityError || 'invalid'})`
                          : 'Немає візуального матеріалу'}
                    </div>
                  </div>
                )}
              </div>

              <div className="p-4 space-y-3 flex-1 flex flex-col justify-between">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-slate-800">Сцена #{item.sceneIndex}</span>
                      {sceneReport && (
                        <span
                          title={sceneReport.message}
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                            sceneReport.status === 'aligned'
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                              : sceneReport.status === 'warning'
                                ? 'bg-amber-50 border-amber-200 text-amber-800'
                                : 'bg-red-50 border-red-200 text-red-700'
                          }`}
                        >
                          {sceneReport.status}
                        </span>
                      )}
                      {isMissingOnDisk && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-50 border border-red-200 text-red-700">
                          Файл відсутній на диску
                        </span>
                      )}
                      {isProcedural && !isMissingOnDisk && (
                        <span
                          title={t('visual_fallback_warn')}
                          className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 border border-amber-200 text-amber-800"
                        >
                          Procedural PNG
                        </span>
                      )}
                    </div>
                    <span className="tabular-nums">
                      {item.durationSec}s · {item.modelUsed || item.sourceType}
                    </span>
                  </div>
                  {sceneReport && (
                    <div className="flex flex-wrap gap-2 text-[11px] text-slate-600">
                      <span>
                        Локація:{' '}
                        <strong className={sceneReport.dimensions.location === 'missing' ? 'text-red-700' : 'text-emerald-700'}>
                          {sceneReport.dimensions.location}
                        </strong>
                      </span>
                      <span>
                        Атмосфера:{' '}
                        <strong className={sceneReport.dimensions.atmosphere === 'missing' ? 'text-red-700' : 'text-emerald-700'}>
                          {sceneReport.dimensions.atmosphere}
                        </strong>
                      </span>
                      <span>
                        Об’єкти:{' '}
                        <strong className={sceneReport.dimensions.charactersOrSubjects === 'missing' ? 'text-red-700' : 'text-emerald-700'}>
                          {sceneReport.dimensions.charactersOrSubjects}
                        </strong>
                      </span>
                      <span>
                        Подія:{' '}
                        <strong className={sceneReport.dimensions.eventsAndAction === 'missing' ? 'text-red-700' : 'text-emerald-700'}>
                          {sceneReport.dimensions.eventsAndAction}
                        </strong>
                      </span>
                    </div>
                  )}
                  {(item.charactersNote || item.locationNote || item.timeAndLightingNote || item.consistencySeed) && (
                    <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-100 rounded p-2 space-y-0.5">
                      {item.charactersNote && <div><strong>Персонажі:</strong> {item.charactersNote}</div>}
                      {item.locationNote && <div><strong>Локація:</strong> {item.locationNote}</div>}
                      {item.timeAndLightingNote && <div><strong>Світло/Час:</strong> {item.timeAndLightingNote}</div>}
                      {item.atmosphereNote && <div><strong>Атмосфера:</strong> {item.atmosphereNote}</div>}
                      {item.continuityNote && <div><strong>Зв’язок сцен:</strong> {item.continuityNote}</div>}
                      <div className="font-mono text-[10px] text-slate-500 pt-0.5">
                        {item.consistencySeed ? `Seed: ${item.consistencySeed}` : ''}
                        {item.consistencySupportLevel ? ` · ${item.consistencySupportLevel}` : ''}
                      </div>
                    </div>
                  )}
                  {item.errorDetails && (
                    <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded p-2">
                      {item.errorDetails}
                    </div>
                  )}
                  <textarea
                    rows={3}
                    aria-label={`Промпт сцени ${item.sceneIndex}`}
                    value={item.description}
                    onChange={(e) =>
                      setItems((prev) =>
                        prev.map((it) =>
                          it.id === item.id
                            ? { ...it, description: e.target.value, directorPrompt: e.target.value }
                            : it
                        )
                      )
                    }
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
                  {stage.mode !== 'manual' && (
                    <button
                      type="button"
                      disabled={busySceneId === item.id}
                      onClick={() => void generateVisualForScene(item, 'ai')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                    >
                      {busySceneId === item.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <ImagePlus className="w-3 h-3" />}
                      AI-генерація
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={busySceneId === item.id}
                    onClick={() => void generateVisualForScene(item, 'procedural_preview')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                  >
                    <ImagePlus className="w-3 h-3" />
                    Прев’ю (PNG)
                  </button>

                  <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer">
                    <Upload className="w-3 h-3" />
                    Свій файл
                    <input
                      type="file"
                      accept="image/*,video/*"
                      className="sr-only"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleUploadVisual(item.id, file);
                      }}
                    />
                  </label>
                </div>
              </div>
            </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
