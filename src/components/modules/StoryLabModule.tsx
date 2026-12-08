import React, { useEffect, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Loader2, MapPin, Plus, Sparkles, Trash2, Users, Wand2 } from 'lucide-react';
import {
  ProjectRecord,
  ScriptArtifactPayload,
  ScriptScene,
  StoryBibleMetadata,
  StoryCharacterSpec,
  StoryLocationSpec,
} from '../../shared/contracts';
import { extractErrorMessageFromSafeJson, readJsonResponseSafely } from '../../shared/httpResponse';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

const makeDefaultScene = (): ScriptScene => ({
  id: 'scene_1',
  index: 1,
  title: 'Експозиція та атмосфера',
  narration: 'Холодний туман огортав берегову лінію, коли промінь старого маяка востаннє розсік нічну темряву.',
  visualPrompt: 'Abandoned stone lighthouse on a misty northern cliff at twilight, moody documentary framing',
  audioCue: 'Низький вітер, далекий гуркіт хвиль, стриманий басовий дрон',
  estimatedDurationSec: 12,
});

export const StoryLabModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { getActivePayload, saveModuleVersion, notify, t } = useCreator();
  const stage = project.stages.story_lab;
  const existing = getActivePayload<ScriptArtifactPayload>(project.id, 'story_lab');

  const [idea, setIdea] = useState(existing?.idea || project.description || project.title);
  const [concept, setConcept] = useState(existing?.concept || '');
  const [genre, setGenre] = useState(existing?.genre || project.settings.defaultGenre || 'Містика');
  const [audience, setAudience] = useState(existing?.audience || 'Любителі атмосферних історій та документалістики');
  const [language, setLanguage] = useState(existing?.language || project.settings.defaultLanguage || 'Українська');
  const [narrativeStyle, setNarrativeStyle] = useState(existing?.narrativeStyle || 'Спокійний, глибокий оповідач із паузами');
  const [targetDurationMin, setTargetDurationMin] = useState(existing?.targetDurationMin || project.settings.targetDurationMin || 3);
  const [structureNotes, setStructureNotes] = useState(existing?.structureNotes || '');
  const [analysisSummary, setAnalysisSummary] = useState(existing?.analysisSummary || '');
  const [storyBible, setStoryBible] = useState<StoryBibleMetadata>(
    existing?.storyBible || {
      atmosphere: '',
      visualStyle: '',
      lightingRules: '',
      cameraRules: '',
      characters: [],
      locations: [],
    }
  );
  const [bibleExpanded, setBibleExpanded] = useState(
    Boolean(existing?.storyBible?.characters?.length || existing?.storyBible?.locations?.length)
  );
  const [scenes, setScenes] = useState<ScriptScene[]>(
    existing?.scenes?.length ? existing.scenes : [makeDefaultScene()]
  );

  const [busy, setBusy] = useState(false);
  const [rewritingSceneId, setRewritingSceneId] = useState<string | null>(null);
  const [rewritePrompts, setRewritePrompts] = useState<Record<string, string>>({});
  const [variantLabel, setVariantLabel] = useState('');
  const [providerId, setProviderId] = useState<string | undefined>(existing?.providerId);
  const [modelId, setModelId] = useState<string | undefined>(existing?.modelId);
  const [modelUsed, setModelUsed] = useState<string | undefined>(existing?.modelUsed);
  const [modelVersion, setModelVersion] = useState<string | undefined>(existing?.modelVersion);
  const [fallbackUsed, setFallbackUsed] = useState(false);
  const [fallbackReason, setFallbackReason] = useState<string | undefined>(undefined);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  useEffect(() => {
    setErrorBanner(null);
    setFallbackUsed(false);
    setFallbackReason(undefined);
    setVariantLabel('');
    setRewritePrompts({});
    if (existing) {
      setIdea(existing.idea);
      setConcept(existing.concept);
      setGenre(existing.genre);
      setAudience(existing.audience);
      setLanguage(existing.language);
      setNarrativeStyle(existing.narrativeStyle);
      setTargetDurationMin(existing.targetDurationMin);
      setStructureNotes(existing.structureNotes);
      setAnalysisSummary(existing.analysisSummary || '');
      setStoryBible(
        existing.storyBible || {
          atmosphere: '',
          visualStyle: '',
          lightingRules: '',
          cameraRules: '',
          characters: [],
          locations: [],
        }
      );
      setBibleExpanded(Boolean(existing.storyBible?.characters?.length || existing.storyBible?.locations?.length));
      setScenes(existing.scenes?.length ? existing.scenes : [makeDefaultScene()]);
      setProviderId(existing.providerId);
      setModelId(existing.modelId);
      setModelUsed(existing.modelUsed);
      setModelVersion(existing.modelVersion);
    } else {
      setIdea(project.description || project.title);
      setConcept('');
      setGenre(project.settings.defaultGenre || 'Містика');
      setAudience('Любителі атмосферних історій та документалістики');
      setLanguage(project.settings.defaultLanguage || 'Українська');
      setNarrativeStyle('Спокійний, глибокий оповідач із паузами');
      setTargetDurationMin(project.settings.targetDurationMin || 3);
      setStructureNotes('');
      setAnalysisSummary('');
      setStoryBible({
        atmosphere: '',
        visualStyle: '',
        lightingRules: '',
        cameraRules: '',
        characters: [],
        locations: [],
      });
      setBibleExpanded(false);
      setScenes([makeDefaultScene()]);
      setProviderId(undefined);
      setModelId(undefined);
      setModelUsed(undefined);
      setModelVersion(undefined);
    }
  }, [
    existing,
    project.id,
    project.title,
    project.description,
    project.settings.defaultGenre,
    project.settings.defaultLanguage,
    project.settings.targetDurationMin,
  ]);

  const hasStoryBibleData = Boolean(
    storyBible.atmosphere?.trim() ||
      storyBible.visualStyle?.trim() ||
      storyBible.lightingRules?.trim() ||
      storyBible.cameraRules?.trim() ||
      storyBible.characters.length > 0 ||
      storyBible.locations.length > 0
  );

  const buildPayload = (): ScriptArtifactPayload => ({
    idea,
    concept,
    genre,
    audience,
    language,
    narrativeStyle,
    targetDurationMin,
    structureNotes,
    analysisSummary,
    storyBible: hasStoryBibleData ? storyBible : undefined,
    scenes,
    providerId,
    modelId,
    modelUsed,
    modelVersion,
  });

  const handleAiGenerate = async () => {
    if (stage.mode === 'manual') {
      notify('info', 'Модуль у Manual Mode: перемкніть на AI або Hybrid Mode для генерації.');
      return;
    }
    if (!idea.trim()) {
      const msg = 'Введіть ідею або тему відео перед генерацією сценарію.';
      setErrorBanner(msg);
      notify('error', msg);
      return;
    }
    const safeDurationMin = Math.max(1, Math.min(30, Math.round(Number(targetDurationMin) || 3)));
    setBusy(true);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/modules/story-lab/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          idea: idea.trim(),
          genre,
          audience: audience.trim() || 'Широка аудиторія YouTube',
          language,
          narrativeStyle: narrativeStyle.trim() || 'Спокійний, глибокий оповідач',
          targetDurationMin: safeDurationMin,
        }),
      });
      const parsed = await readJsonResponseSafely<{
        payload?: ScriptArtifactPayload;
        providerId?: string;
        modelId?: string;
        modelUsed?: string;
        modelVersion?: string;
        fallbackUsed?: boolean;
        fallbackReason?: string;
        error?: string;
        retryAfterSec?: number;
      }>(res);
      if (!parsed.ok || !parsed.data?.payload) {
        const fullMsg = extractErrorMessageFromSafeJson(parsed, 'Помилка генерації');
        setErrorBanner(fullMsg);
        notify('error', fullMsg);
        return;
      }
      const json = parsed.data;
      const p = json.payload!;
      setConcept(p.concept);
      setStructureNotes(p.structureNotes);
      setAnalysisSummary(p.analysisSummary || '');
      if (p.storyBible) {
        setStoryBible({
          atmosphere: p.storyBible.atmosphere || '',
          visualStyle: p.storyBible.visualStyle || '',
          lightingRules: p.storyBible.lightingRules || '',
          cameraRules: p.storyBible.cameraRules || '',
          characters: p.storyBible.characters || [],
          locations: p.storyBible.locations || [],
        });
        setBibleExpanded(true);
      }
      setScenes(p.scenes);
      setProviderId(json.providerId);
      setModelId(json.modelId);
      setModelUsed(json.modelUsed);
      setModelVersion(json.modelVersion);
      setFallbackUsed(Boolean(json.fallbackUsed));
      setFallbackReason(json.fallbackReason);
      if (stage.mode === 'ai') {
        await saveModuleVersion({
          projectId: project.id,
          moduleId: 'story_lab',
          type: 'script',
          label: variantLabel || `${p.genre || genre} · AI Candidate`,
          payload: {
            ...p,
            providerId: json.providerId,
            modelId: json.modelId,
            modelUsed: json.modelUsed,
            modelVersion: json.modelVersion,
          },
          approve: false,
          providerId: json.providerId,
          modelId: json.modelId,
          modelUsed: json.modelUsed,
          modelVersion: json.modelVersion,
          operation: 'story_generation',
          generationParams: { genre, language, targetDurationMin: safeDurationMin, sceneCount: p.scenes.length },
          fallbackUsed: Boolean(json.fallbackUsed),
          fallbackReason: json.fallbackReason,
        });
      }
      notify('success', `Сценарій згенеровано (${json.modelUsed || 'Zero-Cost AI'} · ${json.modelVersion || 'zero-cost'})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Помилка AI';
      setErrorBanner(msg);
      notify('error', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleAnalyze = async () => {
    if (scenes.length === 0) return;
    setBusy(true);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/modules/story-lab/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id, scenes, genre, language }),
      });
      const parsed = await readJsonResponseSafely<{
        analysis?: string;
        error?: string;
        retryAfterSec?: number;
      }>(res);
      if (!parsed.ok || !parsed.data) {
        const fullMsg = extractErrorMessageFromSafeJson(parsed, 'Помилка аналізу');
        setErrorBanner(fullMsg);
        notify('error', fullMsg);
        return;
      }
      setAnalysisSummary(parsed.data.analysis || '');
      notify('success', 'Аналіз тексту завершено');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Помилка аналізу';
      setErrorBanner(msg);
      notify('error', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleRewriteScene = async (scene: ScriptScene) => {
    const instruction = (rewritePrompts[scene.id] || '').trim();
    if (!instruction) return;
    setRewritingSceneId(scene.id);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/modules/story-lab/rewrite-scene', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id, scene, genre, language, instruction }),
      });
      const parsed = await readJsonResponseSafely<{
        scene?: ScriptScene;
        error?: string;
        retryAfterSec?: number;
      }>(res);
      if (!parsed.ok || !parsed.data?.scene) {
        const fullMsg = extractErrorMessageFromSafeJson(parsed, 'Помилка переписування');
        setErrorBanner(fullMsg);
        notify('error', fullMsg);
        return;
      }
      setScenes((prev) => prev.map((s) => (s.id === scene.id ? parsed.data!.scene! : s)));
      setRewritePrompts((prev) => ({ ...prev, [scene.id]: '' }));
      notify('success', `Сцену ${scene.index} переписано`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Помилка переписування';
      setErrorBanner(msg);
      notify('error', msg);
    } finally {
      setRewritingSceneId(null);
    }
  };

  const addScene = () => {
    const idx = scenes.length + 1;
    setScenes((prev) => [
      ...prev,
      {
        id: `scene_${Date.now()}`,
        index: idx,
        title: `Сцена ${idx}`,
        narration: '',
        visualPrompt: '',
        audioCue: '',
        estimatedDurationSec: 12,
      },
    ]);
  };

  const updateScene = (id: string, patch: Partial<ScriptScene>) => {
    setScenes((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const removeScene = (id: string) => {
    if (scenes.length <= 1) return;
    setScenes((prev) =>
      prev
        .filter((s) => s.id !== id)
        .map((s, idx) => ({ ...s, index: idx + 1 }))
    );
  };

  const addCharacterSpec = () => {
    const idx = storyBible.characters.length + 1;
    const nextChar: StoryCharacterSpec = {
      id: `char_${Date.now().toString(36).slice(-4)}_${idx}`,
      name: `Персонаж ${idx}`,
      role: 'Учасник',
      visualDescription: '',
      clothingAndFeatures: '',
    };
    setStoryBible((prev) => ({ ...prev, characters: [...prev.characters, nextChar] }));
    setBibleExpanded(true);
  };

  const updateCharacterSpec = (id: string, patch: Partial<StoryCharacterSpec>) => {
    setStoryBible((prev) => ({
      ...prev,
      characters: prev.characters.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    }));
  };

  const removeCharacterSpec = (id: string) => {
    setStoryBible((prev) => ({
      ...prev,
      characters: prev.characters.filter((c) => c.id !== id),
    }));
    setScenes((prev) =>
      prev.map((sc) => ({
        ...sc,
        characterIds: sc.characterIds?.filter((cid) => cid !== id),
      }))
    );
  };

  const addLocationSpec = () => {
    const idx = storyBible.locations.length + 1;
    const nextLoc: StoryLocationSpec = {
      id: `loc_${Date.now().toString(36).slice(-4)}_${idx}`,
      name: `Локація ${idx}`,
      visualCharacteristics: '',
      timeOfDay: 'Сутінки',
      lightingAndWeather: '',
    };
    setStoryBible((prev) => ({ ...prev, locations: [...prev.locations, nextLoc] }));
    setBibleExpanded(true);
  };

  const updateLocationSpec = (id: string, patch: Partial<StoryLocationSpec>) => {
    setStoryBible((prev) => ({
      ...prev,
      locations: prev.locations.map((l) => (l.id === id ? { ...l, ...patch } : l)),
    }));
  };

  const removeLocationSpec = (id: string) => {
    setStoryBible((prev) => ({
      ...prev,
      locations: prev.locations.filter((l) => l.id !== id),
    }));
    setScenes((prev) =>
      prev.map((sc) => (sc.locationId === id ? { ...sc, locationId: undefined } : sc))
    );
  };

  const totalSec = scenes.reduce((sum, s) => sum + (s.estimatedDurationSec || 0), 0);

  const handleSaveOrApprove = async (approve: boolean) => {
    setErrorBanner(null);
    const res = await saveModuleVersion({
      projectId: project.id,
      moduleId: 'story_lab',
      type: 'script',
      label: variantLabel || (approve ? `${genre} · Затверджено` : `${genre} · Чернетка`),
      payload: buildPayload(),
      approve,
      providerId,
      modelId,
      modelUsed,
      modelVersion,
      operation: stage.mode === 'manual' ? 'manual_authoring' : 'story_generation',
      generationParams: { genre, language, targetDurationMin, sceneCount: scenes.length },
      fallbackUsed,
      fallbackReason,
    });
    if (!res.ok) {
      setErrorBanner(
        res.validation?.errors?.join(' ') || res.error || 'Помилка збереження сценарію'
      );
    }
  };

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="story_lab"
        title="01. AI Story Lab"
        subtitle={t('story_subtitle')}
        currentMode={stage.mode}
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableApprove={scenes.length === 0 || scenes.every((s) => !s.narration.trim())}
      />

      {errorBanner && (
        <div className="max-w-7xl mx-auto px-6 pt-4">
          <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
            {errorBanner}
          </div>
        </div>
      )}

      {fallbackUsed && fallbackReason && (
        <div className="max-w-7xl mx-auto px-6 pt-4">
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold">Fallback ({modelUsed}): </span>
              {fallbackReason}
            </div>
          </div>
        </div>
      )}

      <div className="max-w-7xl mx-auto p-6 grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {/* Left Configuration Column */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900">{t('story_params')}</h3>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="story-idea">
              {t('story_idea_label')}
            </label>
            <textarea
              id="story-idea"
              rows={3}
              value={idea}
              onChange={(e) => setIdea(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="story-genre">
                {t('story_genre_label')}
              </label>
              <select
                id="story-genre"
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                className="w-full px-2.5 py-2 text-sm border border-slate-300 rounded-lg bg-white"
              >
                <option value="Містика">Містика</option>
                <option value="Жахи">Жахи</option>
                <option value="Детектив">Детектив</option>
                <option value="Історії">Історії</option>
                <option value="Документальні відео">Документальні відео</option>
                <option value="Освітній контент">Освітній контент</option>
                <option value="Науково-популярні матеріали">Науково-популярні матеріали</option>
                <option value="Розважальний контент">Розважальний контент</option>
                <option value="Огляди">Огляди</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="story-lang">
                {t('story_lang_label')}
              </label>
              <select
                id="story-lang"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="w-full px-2.5 py-2 text-sm border border-slate-300 rounded-lg bg-white"
              >
                <option value="Українська">Українська</option>
                <option value="English">English</option>
                <option value="Polski">Polski</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="story-audience">
              {t('story_audience_label')}
            </label>
            <input
              id="story-audience"
              value={audience}
              onChange={(e) => setAudience(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="story-style">
              {t('story_style_label')}
            </label>
            <input
              id="story-style"
              value={narrativeStyle}
              onChange={(e) => setNarrativeStyle(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="story-dur">
                {t('story_dur_label')}
              </label>
              <input
                id="story-dur"
                type="number"
                min={1}
                max={30}
                value={targetDurationMin}
                onChange={(e) => setTargetDurationMin(Math.max(1, Math.min(30, Number(e.target.value) || 1)))}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="story-label">
                {t('story_label_input')}
              </label>
              <input
                id="story-label"
                value={variantLabel}
                onChange={(e) => setVariantLabel(e.target.value)}
                placeholder="Варіант А"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
              />
            </div>
          </div>

          {stage.mode !== 'manual' && (
            <div className="pt-2 space-y-2">
              <button
                type="button"
                disabled={busy}
                onClick={handleAiGenerate}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                {t('story_generate_btn')}
              </button>
              <button
                type="button"
                disabled={busy || scenes.length === 0}
                onClick={handleAnalyze}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                <Wand2 className="w-3.5 h-3.5" />
                {t('story_analyze_btn')}
              </button>
            </div>
          )}

          {analysisSummary && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700 whitespace-pre-wrap">
              <div className="font-semibold text-slate-900 mb-1">Аналіз сценарію:</div>
              {analysisSummary}
            </div>
          )}
        </div>

        {/* Right 2 Columns: Concept, Structure & Scene Editor */}
        <div className="lg:col-span-2 space-y-5">
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">{t('story_concept_title')}</h3>
              <div className="flex items-center gap-2">
                {modelUsed && (
                  <span className="px-2 py-0.5 text-[11px] font-mono bg-emerald-50 border border-emerald-200 text-emerald-700 rounded">
                    {modelUsed}
                  </span>
                )}
                <span className="text-xs text-slate-500 tabular-nums">
                  {scenes.length} сцен · ~{Math.floor(totalSec / 60)}:{String(totalSec % 60).padStart(2, '0')}
                </span>
              </div>
            </div>
            <textarea
              aria-label="Концепція відео"
              rows={2}
              value={concept}
              onChange={(e) => setConcept(e.target.value)}
              placeholder="Ключова ідея, емоційна дуга та інтрига відео..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
            <input
              aria-label="Нотатки структури"
              value={structureNotes}
              onChange={(e) => setStructureNotes(e.target.value)}
              placeholder="Структура: Гачок -> Розвиток -> Кульмінація -> Фінал"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>

          {/* Shared Story Bible Panel (Characters, Locations & Global Visual Style) */}
          <div
            data-testid="story-bible-panel"
            className="bg-white border border-slate-200 rounded-lg overflow-hidden"
          >
            <button
              type="button"
              onClick={() => setBibleExpanded((prev) => !prev)}
              className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-slate-50 cursor-pointer"
            >
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  Story Bible: Персонажі, Локації та Візуальна узгодженість
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  {storyBible.characters.length} персонажів · {storyBible.locations.length} локацій · передається у Voice, Visual, Subtitle і AI Producer
                </div>
              </div>
              {bibleExpanded ? (
                <ChevronUp className="w-4 h-4 text-slate-500 shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
              )}
            </button>

            {bibleExpanded && (
              <div className="p-5 pt-2 border-t border-slate-100 space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Атмосфера історії</label>
                    <input
                      value={storyBible.atmosphere || ''}
                      onChange={(e) => setStoryBible((prev) => ({ ...prev, atmosphere: e.target.value }))}
                      placeholder="Напр.: Таємнича зимова напруга, холодна обсерваторія..."
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Єдиний візуальний стиль</label>
                    <input
                      value={storyBible.visualStyle || ''}
                      onChange={(e) => setStoryBible((prev) => ({ ...prev, visualStyle: e.target.value }))}
                      placeholder="35mm cinematic, muted teal & amber palette, sharp focus..."
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Правила освітлення</label>
                    <input
                      value={storyBible.lightingRules || ''}
                      onChange={(e) => setStoryBible((prev) => ({ ...prev, lightingRules: e.target.value }))}
                      placeholder="Місячне синє світло + тепле полум’я ліхтаря..."
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Композиція та оптика</label>
                    <input
                      value={storyBible.cameraRules || ''}
                      onChange={(e) => setStoryBible((prev) => ({ ...prev, cameraRules: e.target.value }))}
                      placeholder="Середні й широкі плани, 35mm об’єктив..."
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>

                {/* Characters */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <Users className="w-3.5 h-3.5" /> Персонажі ({storyBible.characters.length})
                    </span>
                    <button
                      type="button"
                      onClick={addCharacterSpec}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" /> Додати персонажа
                    </button>
                  </div>
                  {storyBible.characters.map((ch) => (
                    <div
                      key={ch.id}
                      className="p-3 bg-slate-50 border border-slate-200 rounded-lg grid grid-cols-1 md:grid-cols-4 gap-2 text-xs items-center"
                    >
                      <input
                        value={ch.name}
                        onChange={(e) => updateCharacterSpec(ch.id, { name: e.target.value })}
                        placeholder="Ім’я"
                        className="px-2 py-1.5 border border-slate-300 rounded bg-white font-medium"
                      />
                      <input
                        value={ch.role}
                        onChange={(e) => updateCharacterSpec(ch.id, { role: e.target.value })}
                        placeholder="Роль"
                        className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                      />
                      <input
                        value={ch.visualDescription}
                        onChange={(e) => updateCharacterSpec(ch.id, { visualDescription: e.target.value })}
                        placeholder="Зовнішність (вік, обличчя, волосся)"
                        className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                      />
                      <div className="flex items-center gap-1.5">
                        <input
                          value={ch.clothingAndFeatures}
                          onChange={(e) => updateCharacterSpec(ch.id, { clothingAndFeatures: e.target.value })}
                          placeholder="Одяг та особливі прикмети"
                          className="flex-1 px-2 py-1.5 border border-slate-300 rounded bg-white"
                        />
                        <button
                          type="button"
                          aria-label={`Видалити персонажа ${ch.name}`}
                          onClick={() => removeCharacterSpec(ch.id)}
                          className="p-1.5 text-red-600 hover:bg-red-50 rounded cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Locations */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <MapPin className="w-3.5 h-3.5" /> Локації ({storyBible.locations.length})
                    </span>
                    <button
                      type="button"
                      onClick={addLocationSpec}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" /> Додати локацію
                    </button>
                  </div>
                  {storyBible.locations.map((loc) => (
                    <div
                      key={loc.id}
                      className="p-3 bg-slate-50 border border-slate-200 rounded-lg grid grid-cols-1 md:grid-cols-4 gap-2 text-xs items-center"
                    >
                      <input
                        value={loc.name}
                        onChange={(e) => updateLocationSpec(loc.id, { name: e.target.value })}
                        placeholder="Назва локації"
                        className="px-2 py-1.5 border border-slate-300 rounded bg-white font-medium"
                      />
                      <input
                        value={loc.visualCharacteristics}
                        onChange={(e) => updateLocationSpec(loc.id, { visualCharacteristics: e.target.value })}
                        placeholder="Деталі інтер’єру / архітектури"
                        className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                      />
                      <input
                        value={loc.timeOfDay}
                        onChange={(e) => updateLocationSpec(loc.id, { timeOfDay: e.target.value })}
                        placeholder="Час доби"
                        className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                      />
                      <div className="flex items-center gap-1.5">
                        <input
                          value={loc.lightingAndWeather}
                          onChange={(e) => updateLocationSpec(loc.id, { lightingAndWeather: e.target.value })}
                          placeholder="Світло та погода"
                          className="flex-1 px-2 py-1.5 border border-slate-300 rounded bg-white"
                        />
                        <button
                          type="button"
                          aria-label={`Видалити локацію ${loc.name}`}
                          onClick={() => removeLocationSpec(loc.id)}
                          className="p-1.5 text-red-600 hover:bg-red-50 rounded cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="space-y-4">
            {scenes.map((scene) => (
              <div key={scene.id} className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                    <span className="text-xs font-mono font-semibold text-slate-500 tabular-nums">
                      #{String(scene.index).padStart(2, '0')}
                    </span>
                    <input
                      aria-label={`Назва сцени ${scene.index}`}
                      value={scene.title}
                      onChange={(e) => updateScene(scene.id, { title: e.target.value })}
                      className="text-sm font-semibold text-slate-900 border border-slate-200 rounded px-2.5 py-1 flex-1"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-xs text-slate-500" htmlFor={`dur-${scene.id}`}>
                      Сек:
                    </label>
                    <input
                      id={`dur-${scene.id}`}
                      type="number"
                      min={3}
                      max={180}
                      value={scene.estimatedDurationSec}
                      onChange={(e) =>
                        updateScene(scene.id, {
                          estimatedDurationSec: Math.max(3, Math.min(180, Number(e.target.value) || 3)),
                        })
                      }
                      className="w-16 px-2 py-1 text-xs border border-slate-300 rounded tabular-nums"
                    />
                    <button
                      type="button"
                      disabled={scenes.length <= 1}
                      aria-label={`Видалити сцену ${scene.index}`}
                      onClick={() => removeScene(scene.id)}
                      className="p-1.5 text-red-600 hover:bg-red-50 rounded cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    Текст оповіді (передається до Voice Studio)
                  </label>
                  <textarea
                    rows={3}
                    value={scene.narration}
                    onChange={(e) => updateScene(scene.id, { narration: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Опис візуального ряду (для Visual Studio)
                    </label>
                    <input
                      value={scene.visualPrompt}
                      onChange={(e) => updateScene(scene.id, { visualPrompt: e.target.value })}
                      className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Звуковий супровід / атмосфера
                    </label>
                    <input
                      value={scene.audioCue}
                      onChange={(e) => updateScene(scene.id, { audioCue: e.target.value })}
                      className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>

                {/* Scene-Level Intelligence */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 pt-2 border-t border-slate-100 text-xs">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Що відбувається (подія сцени)</label>
                    <input
                      value={scene.whatHappens || ''}
                      onChange={(e) => updateScene(scene.id, { whatHappens: e.target.value })}
                      placeholder="Ключова дія у кадрі..."
                      className="w-full px-2.5 py-1.5 border border-slate-200 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Час, світло та композиція</label>
                    <input
                      value={scene.timeAndLighting || ''}
                      onChange={(e) => updateScene(scene.id, { timeAndLighting: e.target.value })}
                      placeholder="Ніч, холодне світло лампи..."
                      className="w-full px-2.5 py-1.5 border border-slate-200 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Локація сцени</label>
                    {storyBible.locations.length > 0 ? (
                      <select
                        value={scene.locationId || ''}
                        onChange={(e) => updateScene(scene.id, { locationId: e.target.value || undefined })}
                        className="w-full px-2.5 py-1.5 border border-slate-200 rounded-md bg-white"
                      >
                        <option value="">— З visualPrompt —</option>
                        {storyBible.locations.map((loc) => (
                          <option key={loc.id} value={loc.id}>
                            {loc.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        value={scene.locationSummary || ''}
                        onChange={(e) => updateScene(scene.id, { locationSummary: e.target.value })}
                        placeholder="Де відбувається сцена"
                        className="w-full px-2.5 py-1.5 border border-slate-200 rounded-md"
                      />
                    )}
                  </div>
                </div>

                {storyBible.characters.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600">
                    <span className="font-medium text-slate-700">Персонажі у сцені:</span>
                    {storyBible.characters.map((ch) => {
                      const active = (scene.characterIds || []).includes(ch.id);
                      return (
                        <label
                          key={ch.id}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border cursor-pointer ${
                            active
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-slate-50 text-slate-700 border-slate-200'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={(e) => {
                              const current = scene.characterIds || [];
                              const nextIds = e.target.checked
                                ? Array.from(new Set([...current, ch.id]))
                                : current.filter((cid) => cid !== ch.id);
                              updateScene(scene.id, { characterIds: nextIds });
                            }}
                            className="sr-only"
                          />
                          {ch.name}
                        </label>
                      );
                    })}
                  </div>
                )}

                {stage.mode !== 'manual' && (
                  <div className="pt-2 border-t border-slate-100 flex items-center gap-2">
                    <input
                      aria-label={`Інструкція для переписування сцени ${scene.index}`}
                      placeholder="Інструкція для переписування цієї сцени (напр.: зроби напруженіше)..."
                      value={rewritePrompts[scene.id] || ''}
                      onChange={(e) =>
                        setRewritePrompts((prev) => ({ ...prev, [scene.id]: e.target.value }))
                      }
                      className="flex-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-md"
                    />
                    <button
                      type="button"
                      disabled={rewritingSceneId === scene.id}
                      onClick={() => void handleRewriteScene(scene)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                    >
                      {rewritingSceneId === scene.id ? 'Переписую...' : 'Переписати сцену'}
                    </button>
                  </div>
                )}
              </div>
            ))}

            <button
              type="button"
              onClick={addScene}
              className="w-full py-3 border border-dashed border-slate-300 rounded-lg text-xs font-medium text-slate-600 hover:bg-white hover:border-slate-400 inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <Plus className="w-4 h-4" /> {t('story_add_scene')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
