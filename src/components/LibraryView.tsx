import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderLock,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { ModuleId } from '../shared/contracts';
import {
  ClearLibraryExecutionResultClient,
  ClearLibraryPreviewClient,
  useCreator,
} from '../context/CreatorContext';

type LibraryTab = 'media' | 'artifacts';

function resolveModuleForMediaKind(kind: string): ModuleId {
  if (kind === 'audio') return 'voice_studio';
  if (kind === 'image') return 'visual_studio';
  if (kind === 'video') return 'ai_producer';
  if (kind === 'thumbnail') return 'thumbnail_studio';
  return 'story_lab';
}

export const LibraryView: React.FC = () => {
  const {
    data,
    activeProjectId,
    selectVersion,
    setSection,
    setActiveModuleId,
    previewClearLibrary,
    executeClearLibrary,
    t,
  } = useCreator();

  const [tab, setTab] = useState<LibraryTab>('media');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [projectOnly, setProjectOnly] = useState(false);

  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [includeProjectLinked, setIncludeProjectLinked] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ClearLibraryPreviewClient | null>(null);
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [executingClear, setExecutingClear] = useState(false);
  const [clearResult, setClearResult] = useState<ClearLibraryExecutionResultClient | null>(null);

  const loadPreview = useCallback(
    async (withProjectLinked: boolean) => {
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await previewClearLibrary(withProjectLinked);
        setPreview(res);
      } catch (err) {
        setPreviewError(err instanceof Error ? err.message : 'Не вдалося просканувати бібліотеку.');
      } finally {
        setPreviewLoading(false);
      }
    },
    [previewClearLibrary]
  );

  useEffect(() => {
    if (!clearModalOpen) return;
    void loadPreview(includeProjectLinked);
  }, [clearModalOpen, includeProjectLinked, loadPreview]);

  if (!data) return null;

  const healthMap = data.mediaHealthMap || {};
  const totalVersionsCount = data.artifacts.reduce((acc, a) => acc + a.versions.length, 0);

  const filteredMedia = data.mediaFiles.filter((m) => {
    if (projectOnly && activeProjectId && m.projectId !== activeProjectId) return false;
    if (kindFilter !== 'all' && m.kind !== kindFilter) return false;
    return true;
  });

  const missingFilteredCount = filteredMedia.filter((m) => healthMap[m.id]?.existsOnDisk === false).length;

  const filteredArtifacts = data.artifacts.filter((a) =>
    projectOnly && activeProjectId ? a.projectId === activeProjectId : true
  );

  const hasClearableItems = data.mediaFiles.length > 0 || data.artifacts.length > 0;
  const canExecuteClear =
    Boolean(preview) &&
    !previewLoading &&
    !executingClear &&
    confirmPhrase.trim() === 'CLEAR LIBRARY' &&
    ((preview?.deletableMediaFilesCount ?? 0) > 0 || (preview?.deletableArtifactsCount ?? 0) > 0);

  const handleOpenClearModal = () => {
    setConfirmPhrase('');
    setIncludeProjectLinked(false);
    setPreviewError(null);
    setClearModalOpen(true);
  };

  const handleExecuteClear = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canExecuteClear) return;
    setExecutingClear(true);
    setPreviewError(null);
    try {
      const result = await executeClearLibrary({
        confirmationPhrase: confirmPhrase.trim(),
        includeProjectLinked,
      });
      setClearResult(result);
      setClearModalOpen(false);
      setConfirmPhrase('');
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : 'Помилка очищення бібліотеки.');
    } finally {
      setExecutingClear(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-6 py-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t('library_title')}</h1>
          <p className="text-sm text-slate-500 mt-1">{t('library_subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={projectOnly}
              onChange={(e) => setProjectOnly(e.target.checked)}
            />
            {t('active_project_only')}
          </label>
          <div className="inline-flex bg-slate-100 p-1 rounded-lg border border-slate-200">
            <button
              type="button"
              onClick={() => setTab('media')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                tab === 'media' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              {t('media_files_tab')} ({data.mediaFiles.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('artifacts')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                tab === 'artifacts' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              {t('artifacts_versions_tab')} ({data.artifacts.length})
            </button>
          </div>
          <button
            type="button"
            data-testid="clear-library-btn"
            disabled={!hasClearableItems}
            onClick={handleOpenClearModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {t('clear_library_btn')}
          </button>
        </div>
      </div>

      {/* Separate Entity Counts Strip (Media Files vs Artifacts vs Projects) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Медіафайли (Media Files)</div>
          <div data-testid="library-media-count" className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {data.mediaFiles.length}
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            {(data.storageStats.totalBytes / (1024 * 1024)).toFixed(2)} МБ · аудіо, зображення, відео
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Артефакти модулів (Artifacts)</div>
          <div data-testid="library-artifacts-count" className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {data.artifacts.length}
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            Збережених версій: {totalVersionsCount}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500 flex items-center gap-1.5">
            <FolderLock className="w-3.5 h-3.5 text-emerald-700" />
            <span>Проєкти (Окрема категорія)</span>
          </div>
          <div data-testid="library-projects-count" className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {data.projects.length}
          </div>
          <div className="text-xs text-emerald-700 mt-1">
            {t('library_projects_preserved')}
          </div>
        </div>
      </div>

      {/* Execution Summary Banner */}
      {clearResult && (
        <div
          data-testid="clear-library-result-banner"
          className={`p-4 rounded-lg border text-xs space-y-2 ${
            clearResult.partialFailure
              ? 'bg-amber-50 border-amber-200 text-amber-950'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              {clearResult.partialFailure ? (
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1">
                <div className="font-semibold">
                  {clearResult.partialFailure
                    ? 'Очищення бібліотеки виконано частково (захищені або заблоковані елементи збережено)'
                    : 'Бібліотеку успішно очищено'}
                </div>
                <div className="tabular-nums">
                  Видалено: <strong>{clearResult.deletedMediaCount}</strong> медіазаписів,{' '}
                  <strong>{clearResult.deletedArtifactsCount}</strong> артефактів,{' '}
                  <strong>{clearResult.deletedPhysicalFilesCount}</strong> фізичних файлів (
                  {(clearResult.freedBytes / 1024).toFixed(1)} КБ звільнено).
                  {clearResult.resetProjectStagesCount > 0 && (
                    <span> · Скинуто затверджених етапів проєктів до Ready: {clearResult.resetProjectStagesCount}.</span>
                  )}
                </div>
                <div className="tabular-nums">
                  Залишилось у бібліотеці: <strong>{clearResult.remainingMediaCount}</strong> медіафайлів,{' '}
                  <strong>{clearResult.remainingArtifactsCount}</strong> артефактів,{' '}
                  <strong>{clearResult.remainingPhysicalFilesCount}</strong> фізичних файлів на диску.
                  Проєктів збережено: <strong>{clearResult.preservedProjectsCount}</strong>.
                </div>
                {clearResult.skippedRecords.length > 0 && (
                  <div className="pt-1">
                    <span className="font-semibold">Пропущено за залежностями ({clearResult.skippedRecords.length}):</span>{' '}
                    {clearResult.skippedRecords
                      .slice(0, 5)
                      .map((r) => `${r.label} (${r.reason})`)
                      .join('; ')}
                    {clearResult.skippedRecords.length > 5 && ` …та ще ${clearResult.skippedRecords.length - 5}`}
                  </div>
                )}
                {clearResult.failedDeletions.length > 0 && (
                  <div className="pt-1 text-red-800">
                    <span className="font-semibold">Помилки видалення файлів ({clearResult.failedDeletions.length}):</span>{' '}
                    {clearResult.failedDeletions.map((f) => `${f.id}: ${f.reason}`).join('; ')}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              aria-label="Закрити повідомлення про очищення"
              onClick={() => setClearResult(null)}
              className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {tab === 'media' ? (
        <div className="space-y-4">
          {missingFilteredCount > 0 && (
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <strong>Увага (AUD-006):</strong> для {missingFilteredCount} з {filteredMedia.length} медіазаписів фізичний файл відсутній у{' '}
                  <code className="font-mono">data/media</code>. Система чесно відображає їх статус і блокує зламані запити.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSection('settings')}
                className="px-3 py-1.5 text-xs font-semibold bg-amber-900 text-white rounded hover:bg-amber-800 cursor-pointer"
              >
                Відкрити Storage Recovery
              </button>
            </div>
          )}

          <div className="flex flex-wrap gap-1.5">
            {[
              { id: 'all', label: t('filter_all') },
              { id: 'audio', label: t('filter_audio') },
              { id: 'image', label: t('filter_image') },
              { id: 'video', label: t('filter_video') },
              { id: 'thumbnail', label: t('filter_thumbnail') },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setKindFilter(f.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md border cursor-pointer ${
                  kindFilter === f.id
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {filteredMedia.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-lg p-12 text-center text-sm text-slate-500">
              {t('no_media_filtered')}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredMedia.map((m) => {
                const health = healthMap[m.id];
                const existsOnDisk = health ? health.existsOnDisk : true;
                const targetModule = resolveModuleForMediaKind(m.kind);
                return (
                  <div
                    key={m.id}
                    className={`bg-white border rounded-lg overflow-hidden flex flex-col ${
                      existsOnDisk ? 'border-slate-200' : 'border-red-200'
                    }`}
                  >
                    <div className="h-40 bg-slate-900 flex items-center justify-center overflow-hidden relative">
                      {!existsOnDisk ? (
                        <div className="p-4 text-center space-y-2">
                          <AlertTriangle className="w-6 h-6 text-amber-400 mx-auto" />
                          <div className="text-xs font-semibold text-amber-200">
                            Файл відсутній на диску
                          </div>
                          <div className="text-[11px] font-mono text-slate-300">
                            {health?.classification || 'missing_regeneratable'}
                          </div>
                        </div>
                      ) : m.kind === 'video' ? (
                        <video src={m.url} controls className="w-full h-full object-contain" />
                      ) : m.kind === 'audio' ? (
                        <div className="px-4 w-full">
                          <audio src={m.url} controls className="w-full h-9" />
                        </div>
                      ) : (
                        <img
                          src={m.url}
                          alt={m.filename}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      )}
                    </div>
                    <div className="p-3.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-medium text-slate-900 truncate">{m.filename}</div>
                        <div className="text-slate-500 tabular-nums mt-0.5">
                          {m.kind} · {(m.sizeBytes / 1024).toFixed(1)} KB
                          {m.durationSec ? ` · ${m.durationSec.toFixed(1)}s` : ''}
                          {!existsOnDisk && (
                            <span className="ml-1.5 text-red-700 font-semibold">· Missing on disk</span>
                          )}
                        </div>
                      </div>
                      {existsOnDisk ? (
                        <a
                          href={m.url}
                          download={m.filename}
                          aria-label={`Завантажити ${m.filename}`}
                          className="p-1.5 text-slate-600 hover:text-slate-900 border border-slate-200 rounded"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </a>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setActiveModuleId(targetModule);
                            setSection('workspace');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-amber-900 bg-amber-50 border border-amber-300 rounded hover:bg-amber-100 cursor-pointer shrink-0"
                        >
                          <Wrench className="w-3 h-3" /> Перегенерувати
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-200">
          {filteredArtifacts.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-500">{t('no_artifacts_saved')}</div>
          ) : (
            filteredArtifacts.map((art) => (
              <div key={art.artifactId} className="p-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-semibold text-slate-900">
                    {data.contracts[art.moduleId]?.name || art.moduleId} ·{' '}
                    <span className="font-mono text-xs text-slate-500">{art.type}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveModuleId(art.moduleId);
                      setSection('workspace');
                    }}
                    className="text-xs font-medium text-[#C81E1E] hover:underline cursor-pointer"
                  >
                    {t('open_in_module')}
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {art.versions.map((ver) => {
                    const attrLabel =
                      ver.modelUsed ||
                      (ver.createdByMode === 'manual' ? 'Manual User Authoring' : 'Unknown (історична версія)');
                    return (
                      <div
                        key={ver.versionId}
                        className="px-3 py-1.5 rounded border border-slate-200 bg-slate-50 text-xs flex flex-wrap items-center gap-2"
                      >
                        <span className="font-medium text-slate-800">
                          v{ver.versionNumber} · {ver.label}
                        </span>
                        <span className="text-slate-500">({ver.status})</span>
                        <span className="font-mono text-[11px] text-slate-500" title={ver.providerId || 'unknown'}>
                          [{attrLabel}{ver.fallbackUsed ? ' · fallback' : ''}]
                        </span>
                        {ver.versionId !== art.activeVersionId && (
                          <button
                            type="button"
                            onClick={() => void selectVersion(art.projectId, art.moduleId, ver.versionId, false)}
                            className="inline-flex items-center gap-1 text-slate-700 hover:text-slate-900 underline cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" /> {t('activate_btn')}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Clear Library Safe Confirmation Modal */}
      {clearModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="clear-library-modal-title"
            className="bg-white border border-slate-200 rounded-xl max-w-2xl w-full p-6 shadow-xl space-y-4 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <ShieldAlert className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                <div>
                  <h2 id="clear-library-modal-title" className="text-lg font-bold text-slate-900">
                    Підтвердження безпечного очищення бібліотеки (Clear Library)
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Двоетапна перевірка перед видаленням записів бібліотеки та файлів на диску.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={executingClear}
                onClick={() => setClearModalOpen(false)}
                aria-label="Закрити діалог"
                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {previewLoading && !preview ? (
              <div className="py-8 flex items-center justify-center gap-2 text-sm text-slate-600">
                <Loader2 className="w-4 h-4 animate-spin" />
                Перевірка залежностей сховища та проєктів...
              </div>
            ) : preview ? (
              <form onSubmit={handleExecuteClear} className="space-y-4">
                {/* Destructive Warning */}
                <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-900 space-y-1">
                  <div className="font-semibold">
                    Увага: очищення бібліотеки є незворотною операцією!
                  </div>
                  <div>
                    Видалені медіазаписи, версії артефактів та фізичні файли у <code className="font-mono">data/media</code> неможливо відновити без попередньої резервної копії.
                  </div>
                </div>

                {/* Exact Counts Breakdown */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                    <div className="text-slate-500">Медіафайлів до видалення</div>
                    <div data-testid="clear-preview-media-count" className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                      {preview.deletableMediaFilesCount}{' '}
                      <span className="text-xs font-normal text-slate-500">/ {preview.totalMediaFiles}</span>
                    </div>
                  </div>
                  <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                    <div className="text-slate-500">Артефактів до видалення</div>
                    <div data-testid="clear-preview-artifacts-count" className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                      {preview.deletableArtifactsCount}{' '}
                      <span className="text-xs font-normal text-slate-500">/ {preview.totalArtifacts}</span>
                    </div>
                  </div>
                  <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                    <div className="text-slate-500">Фізичних файлів на диску</div>
                    <div data-testid="clear-preview-physical-count" className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                      {preview.deletablePhysicalFilesCount}{' '}
                      <span className="text-xs font-normal text-slate-500">
                        ({(preview.deletableBytes / 1024).toFixed(1)} КБ)
                      </span>
                    </div>
                  </div>
                </div>

                {/* Preserved Entities */}
                <div className="p-3 rounded-lg border border-emerald-200 bg-emerald-50 text-xs text-emerald-950 space-y-1">
                  <div className="font-semibold">Що гарантовано буде збережено:</div>
                  <ul className="list-disc list-inside space-y-0.5">
                    {preview.preservedSummary.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>

                {/* Dependency Protection Toggle & Blocked Records Report */}
                {(preview.projectLinkedBlockedCount > 0 || includeProjectLinked) && (
                  <label className="flex items-start gap-2.5 p-3 rounded-lg border border-amber-200 bg-amber-50 text-xs text-amber-950 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeProjectLinked}
                      disabled={executingClear}
                      onChange={(e) => setIncludeProjectLinked(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      <strong>Також видалити елементи, прив’язані до затверджених етапів проєктів</strong> (інакше вони будуть захищені і пропущені). Самі проєкти ({preview.totalProjects}) видалені НЕ будуть — лише їхні затверджені етапи повернуться до статусу Ready.
                    </span>
                  </label>
                )}

                {preview.blockedRecords.length > 0 && (
                  <div data-testid="clear-preview-blocked-list" className="border border-amber-200 rounded-lg overflow-hidden">
                    <div className="px-3.5 py-2 bg-amber-50 border-b border-amber-200 text-xs font-semibold text-amber-950">
                      Записи, які не можна безпечно видалити ({preview.blockedRecords.length}) — залишаться в системі:
                    </div>
                    <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 text-xs">
                      {preview.blockedRecords.map((rec) => (
                        <div key={`${rec.entityType}_${rec.id}`} className="px-3.5 py-2 flex flex-col gap-0.5">
                          <div className="font-medium text-slate-900">
                            [{rec.entityType}] {rec.label}
                          </div>
                          <div className="text-slate-600">{rec.reason}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {previewError && (
                  <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800">
                    {previewError}
                  </div>
                )}

                {/* Second Explicit Confirmation: Typed Phrase */}
                <div className="space-y-1.5 pt-1">
                  <label htmlFor="clear-library-phrase-input" className="block text-xs font-semibold text-slate-800">
                    Друге підтвердження: введіть <code className="font-mono px-1.5 py-0.5 bg-slate-100 rounded border border-slate-200">CLEAR LIBRARY</code> для активації видалення
                  </label>
                  <input
                    id="clear-library-phrase-input"
                    data-testid="clear-library-confirm-input"
                    type="text"
                    value={confirmPhrase}
                    disabled={executingClear}
                    onChange={(e) => setConfirmPhrase(e.target.value)}
                    placeholder="CLEAR LIBRARY"
                    autoComplete="off"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={executingClear}
                    onClick={() => setClearModalOpen(false)}
                    className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="submit"
                    data-testid="clear-library-execute-btn"
                    disabled={!canExecuteClear}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {executingClear && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    {executingClear ? 'Очищення бібліотеки...' : 'Підтвердити Clear Library'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="space-y-3 text-xs text-red-700">
                <div>{previewError || 'Не вдалося завантажити зведення перед очищенням.'}</div>
                <button
                  type="button"
                  onClick={() => setClearModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg cursor-pointer"
                >
                  {t('close')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
