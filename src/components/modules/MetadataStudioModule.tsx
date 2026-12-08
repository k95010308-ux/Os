import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  MetadataArtifactPayload,
  MetadataVariant,
  ProjectRecord,
  ScriptArtifactPayload,
  VideoChapter,
} from '../../shared/contracts';
import { analyzeMetadata } from '../../shared/metadataAnalyzer';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from '../../shared/httpResponse';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

export const MetadataStudioModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { getActivePayload, getApprovedPayload, saveModuleVersion, notify } = useCreator();
  const stage = project.stages.metadata_studio;
  const script = getApprovedPayload<ScriptArtifactPayload>(project.id, 'story_lab');
  const existing = getActivePayload<MetadataArtifactPayload>(project.id, 'metadata_studio');

  const [variants, setVariants] = useState<MetadataVariant[]>(
    existing?.variants?.length
      ? existing.variants
      : [
          {
            id: 'var_1',
            label: 'Основний варіант',
            title: project.title,
            description: project.description || script?.concept || '',
          },
        ]
  );
  const [activeVariantId, setActiveVariantId] = useState(
    existing?.activeVariantId || variants[0].id
  );
  const [tagsText, setTagsText] = useState((existing?.tags || [project.settings.defaultGenre]).join(', '));
  const [hashtagsText, setHashtagsText] = useState((existing?.hashtags || ['#YouTube']).join(' '));
  const [keywordsText, setKeywordsText] = useState(
    (existing?.keywords || [project.settings.defaultGenre.toLowerCase()]).join(', ')
  );
  const [category, setCategory] = useState(existing?.category || 'Entertainment');
  const [language, setLanguage] = useState(existing?.language || project.settings.defaultLanguage);
  const [chapters, setChapters] = useState<VideoChapter[]>(
    existing?.chapters?.length
      ? existing.chapters
      : [
          { timestamp: '00:00', title: 'Вступ' },
          { timestamp: '00:30', title: 'Основна історія' },
          { timestamp: '01:30', title: 'Розв’язка' },
        ]
  );
  const [busy, setBusy] = useState(false);
  const [providerId, setProviderId] = useState<string | undefined>(undefined);
  const [modelId, setModelId] = useState<string | undefined>(undefined);
  const [modelUsed, setModelUsed] = useState<string | undefined>(existing?.modelUsed);
  const [modelVersion, setModelVersion] = useState<string | undefined>(existing?.modelVersion);
  const [fallbackUsed, setFallbackUsed] = useState(false);
  const [fallbackReason, setFallbackReason] = useState<string | undefined>(undefined);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const activeVariant = variants.find((v) => v.id === activeVariantId) || variants[0];
  const tags = tagsText.split(',').map((s) => s.trim()).filter(Boolean);
  const hashtags = hashtagsText.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const keywords = keywordsText.split(',').map((s) => s.trim()).filter(Boolean);

  const analysis = useMemo(
    () =>
      analyzeMetadata({
        title: activeVariant?.title || '',
        description: activeVariant?.description || '',
        keywords,
        chapters,
        script,
      }),
    [activeVariant?.description, activeVariant?.title, chapters, keywords, script]
  );

  useEffect(() => {
    setErrorBanner(null);
    if (existing) {
      const nextVars = existing.variants?.length
        ? existing.variants
        : [{ id: 'var_1', label: 'Основний варіант', title: project.title, description: project.description || script?.concept || '' }];
      setVariants(nextVars);
      setActiveVariantId(existing.activeVariantId || nextVars[0].id);
      setTagsText((existing.tags || [project.settings.defaultGenre]).join(', '));
      setHashtagsText((existing.hashtags || ['#YouTube']).join(' '));
      setKeywordsText((existing.keywords || [project.settings.defaultGenre.toLowerCase()]).join(', '));
      setCategory(existing.category || 'Entertainment');
      setLanguage(existing.language || project.settings.defaultLanguage);
      setChapters(
        existing.chapters?.length
          ? existing.chapters
          : [
              { timestamp: '00:00', title: 'Вступ' },
              { timestamp: '00:30', title: 'Основна історія' },
              { timestamp: '01:30', title: 'Розв’язка' },
            ]
      );
      setModelUsed(existing.modelUsed);
      setModelVersion(existing.modelVersion);
      return;
    }
    setVariants([
      {
        id: 'var_1',
        label: 'Основний варіант',
        title: project.title,
        description: project.description || script?.concept || '',
      },
    ]);
    setActiveVariantId('var_1');
    setTagsText(project.settings.defaultGenre);
    setHashtagsText('#YouTube');
    setKeywordsText(project.settings.defaultGenre.toLowerCase());
    setCategory('Entertainment');
    setLanguage(project.settings.defaultLanguage);
    setChapters([
      { timestamp: '00:00', title: 'Вступ' },
      { timestamp: '00:30', title: 'Основна історія' },
      { timestamp: '01:30', title: 'Розв’язка' },
    ]);
    setProviderId(undefined);
    setModelId(undefined);
    setModelUsed(undefined);
    setModelVersion(undefined);
    setFallbackUsed(false);
    setFallbackReason(undefined);
  }, [existing, project.description, project.id, project.settings.defaultGenre, project.settings.defaultLanguage, project.title, script?.concept]);

  const handleAiGenerate = async () => {
    if (!script) {
      notify('error', 'Для генерації метаданих спочатку затвердіть сценарій у Story Lab.');
      return;
    }
    setBusy(true);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/modules/metadata-studio/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id, script, language }),
      });
      const parsed = await readJsonResponseSafely<any>(res);
      if (!res.ok || !parsed.data?.variants) {
        const fullMsg = extractErrorMessageFromSafeJson(parsed, 'Помилка AI');
        setErrorBanner(fullMsg);
        notify('error', fullMsg);
        return;
      }
      const json = parsed.data;
      setVariants(json.variants);
      const nextActiveVarId = json.variants[0]?.id || activeVariantId;
      if (json.variants[0]) setActiveVariantId(nextActiveVarId);
      setTagsText((json.tags || []).join(', '));
      setHashtagsText((json.hashtags || []).join(' '));
      setKeywordsText((json.keywords || []).join(', '));
      setCategory(json.category || category);
      setProviderId(json.providerId);
      setModelId(json.modelId);
      setModelUsed(json.modelUsed);
      setModelVersion(json.modelVersion);
      setFallbackUsed(Boolean(json.fallbackUsed));
      setFallbackReason(json.fallbackReason);
      if (stage.mode === 'ai') {
        await saveModuleVersion<MetadataArtifactPayload>({
          projectId: project.id,
          moduleId: 'metadata_studio',
          type: 'metadata',
          label: json.variants[0]?.title?.slice(0, 32) || 'Метадані · AI Candidate',
          payload: {
            variants: json.variants,
            activeVariantId: nextActiveVarId,
            tags: json.tags || [],
            hashtags: json.hashtags || [],
            keywords: json.keywords || [],
            category: json.category || category,
            language,
            chapters,
            modelUsed: json.modelUsed,
            modelVersion: json.modelVersion,
          },
          approve: false,
          providerId: json.providerId,
          modelId: json.modelId,
          modelUsed: json.modelUsed,
          modelVersion: json.modelVersion,
          operation: 'metadata_generation',
          fallbackUsed: Boolean(json.fallbackUsed),
          fallbackReason: json.fallbackReason,
        });
      }
      notify('success', `Згенеровано 3 варіанти метаданих (${json.modelUsed || 'Zero-Cost AI'}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Помилка AI';
      setErrorBanner(msg);
      notify('error', msg);
    } finally {
      setBusy(false);
    }
  };

  const generateChaptersFromScript = () => {
    if (!script) return;
    let sec = 0;
    const next: VideoChapter[] = script.scenes.map((scene) => {
      const mins = Math.floor(sec / 60);
      const rem = Math.floor(sec % 60);
      const ts = `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
      sec += scene.estimatedDurationSec;
      return { timestamp: ts, title: scene.title };
    });
    setChapters(next);
    notify('info', 'Глави згенеровано зі структури сцен сценарію.');
  };

  const buildPayload = (): MetadataArtifactPayload => ({
    activeVariantId: activeVariant.id,
    variants,
    tags,
    hashtags,
    keywords,
    category,
    language,
    chapters,
    analysis,
    modelUsed,
    modelVersion,
  });

  const handleSaveOrApprove = async (approve: boolean) => {
    setErrorBanner(null);
    const res = await saveModuleVersion({
      projectId: project.id,
      moduleId: 'metadata_studio',
      type: 'metadata',
      label: activeVariant.title.slice(0, 26),
      payload: buildPayload(),
      approve,
      providerId,
      modelId,
      modelUsed,
      modelVersion,
      operation: stage.mode === 'manual' ? 'manual_metadata' : 'metadata_generation',
      generationParams: { language, variantCount: variants.length, chapterCount: chapters.length },
      fallbackUsed,
      fallbackReason,
    });
    if (!res.ok) {
      setErrorBanner(res.validation?.errors?.join(' ') || res.error || 'Помилка збереження метаданих');
    }
  };

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="metadata_studio"
        title="07. Metadata Studio"
        subtitle="Кілька варіантів назви та опису, теги, глави відео та об’єктивний аналіз без неправдивих обіцянок переглядів."
        currentMode={stage.mode}
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableApprove={!activeVariant.title.trim()}
      />

      {(errorBanner || (fallbackUsed && fallbackReason)) && (
        <div className="max-w-7xl mx-auto px-6 pt-4 space-y-2">
          {errorBanner && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">{errorBanner}</div>
          )}
          {fallbackUsed && fallbackReason && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold">Fallback ({modelUsed}): </span>
                {fallbackReason}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="max-w-7xl mx-auto p-6 grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        <div className="lg:col-span-2 space-y-5">
          {/* Variant Tabs */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {variants.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => setActiveVariantId(v.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md border cursor-pointer ${
                      v.id === activeVariant.id
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-slate-50 text-slate-700 border-slate-200'
                    }`}
                  >
                    {v.label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    const id = `var_${Date.now()}`;
                    setVariants((prev) => [
                      ...prev,
                      {
                        id,
                        label: `Варіант ${prev.length + 1}`,
                        title: activeVariant.title,
                        description: activeVariant.description,
                      },
                    ]);
                    setActiveVariantId(id);
                  }}
                  className="px-2.5 py-1.5 text-xs border border-dashed border-slate-300 rounded-md text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  + Варіант
                </button>
              </div>

              {stage.mode !== 'manual' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAiGenerate()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
                >
                  {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                  Згенерувати варіанти AI
                </button>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Назва відео ({analysis.titleLength}/100)
              </label>
              <input
                value={activeVariant.title}
                onChange={(e) =>
                  setVariants((prev) =>
                    prev.map((v) => (v.id === activeVariant.id ? { ...v, title: e.target.value } : v))
                  )
                }
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Опис відео</label>
              <textarea
                rows={5}
                value={activeVariant.description}
                onChange={(e) =>
                  setVariants((prev) =>
                    prev.map((v) =>
                      v.id === activeVariant.id ? { ...v, description: e.target.value } : v
                    )
                  )
                }
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-slate-700 font-medium mb-1">Теги (через кому)</label>
                <input
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-700 font-medium mb-1">Хештеги</label>
                <input
                  value={hashtagsText}
                  onChange={(e) => setHashtagsText(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-slate-700 font-medium mb-1">Ключові слова (для аналізу)</label>
                <input
                  value={keywordsText}
                  onChange={(e) => setKeywordsText(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-slate-700 font-medium mb-1">Категорія</label>
                  <input
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-700 font-medium mb-1">Мова</label>
                  <input
                    value={language}
                    onChange={(e) => setLanguage(e.target.value)}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Chapters Editor */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Глави відео (Таймкоди YouTube)</h3>
              <div className="flex gap-2">
                {script && (
                  <button
                    type="button"
                    onClick={generateChaptersFromScript}
                    className="px-2.5 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                  >
                    Зі сценарію
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setChapters((prev) => [...prev, { timestamp: '02:00', title: 'Нова глава' }])}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                >
                  <Plus className="w-3 h-3" /> Додати главу
                </button>
              </div>
            </div>
            <div className="space-y-2">
              {chapters.map((ch, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    value={ch.timestamp}
                    onChange={(e) =>
                      setChapters((prev) =>
                        prev.map((c, i) => (i === idx ? { ...c, timestamp: e.target.value } : c))
                      )
                    }
                    className="w-24 px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded tabular-nums"
                  />
                  <input
                    value={ch.title}
                    onChange={(e) =>
                      setChapters((prev) =>
                        prev.map((c, i) => (i === idx ? { ...c, title: e.target.value } : c))
                      )
                    }
                    className="flex-1 px-2.5 py-1.5 text-xs border border-slate-300 rounded"
                  />
                  <button
                    type="button"
                    aria-label={`Видалити главу ${idx + 1}`}
                    onClick={() => setChapters((prev) => prev.filter((_, i) => i !== idx))}
                    className="p-1.5 text-red-600 hover:bg-red-50 rounded cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Real Metadata Analysis Panel */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900">Аналіз якості метаданих</h3>
          <div className="space-y-2 text-xs">
            <div className="flex justify-between py-1.5 border-b border-slate-100">
              <span className="text-slate-600">Довжина назви</span>
              <span className="font-mono tabular-nums font-medium">
                {analysis.titleLength} симв. ({analysis.titleStatus})
              </span>
            </div>
            <div className="flex justify-between py-1.5 border-b border-slate-100">
              <span className="text-slate-600">Читабельність</span>
              <span className="font-mono tabular-nums font-medium">{analysis.readabilityScore}/100</span>
            </div>
            <div className="flex justify-between py-1.5 border-b border-slate-100">
              <span className="text-slate-600">Покриття ключових слів</span>
              <span className="font-mono tabular-nums font-medium">{analysis.keywordCoveragePercent}%</span>
            </div>
            <div className="flex justify-between py-1.5 border-b border-slate-100">
              <span className="text-slate-600">Глави YouTube</span>
              <span className={analysis.chaptersValid ? 'text-emerald-700 font-medium' : 'text-red-700 font-medium'}>
                {analysis.chaptersValid ? 'Коректні' : 'Є помилки'}
              </span>
            </div>
          </div>

          {analysis.chapterErrors.length > 0 && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-1">
              {analysis.chapterErrors.map((err, i) => (
                <div key={i}>• {err}</div>
              ))}
            </div>
          )}

          {analysis.warnings.length > 0 && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 space-y-1">
              {analysis.warnings.map((w, i) => (
                <div key={i}>• {w}</div>
              ))}
            </div>
          )}

          {modelUsed && (
            <div className="px-2.5 py-1.5 bg-emerald-50 border border-emerald-200 rounded text-[11px] font-mono text-emerald-800">
              AI-модель: {modelUsed} {modelVersion ? `(${modelVersion})` : ''}
            </div>
          )}

          <p className="text-[11px] text-slate-500">
            Примітка: Metadata Studio використовує ту саму локальну/опціональну Zero-Cost модель генерації тексту, що й Story Lab, без окремих платних SEO-сервісів. Якісні метадані покращують структуру, але платформа не гарантує конкретних переглядів.
          </p>
        </div>
      </div>
    </div>
  );
};
