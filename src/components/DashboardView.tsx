import React, { useState } from 'react';
import {
  Archive,
  CheckCircle2,
  FolderOpen,
  Lock,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { useCreator } from '../context/CreatorContext';
import { PIPELINE_ORDER } from '../shared/workflowLogic';
import { StatusLabel } from './common/ModuleChrome';

export const DashboardView: React.FC = () => {
  const {
    data,
    activeProjectId,
    selectProject,
    createProject,
    updateProject,
    deleteProject,
    setSection,
    setActiveModuleId,
    t,
  } = useCreator();

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [genre, setGenre] = useState('Містика');
  const [language, setLanguage] = useState('Українська');
  const [aspectRatio, setAspectRatio] = useState<'16:9' | '9:16' | '1:1'>('16:9');
  const [targetDurationMin, setTargetDurationMin] = useState(3);
  const [showArchived, setShowArchived] = useState(false);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);

  if (!data) return null;

  const projects = data.projects.filter((p) => (showArchived ? p.archived : !p.archived));
  const recentProjects = [...data.projects]
    .filter((p) => !p.archived)
    .sort((a, b) => new Date(b.lastOpenedAt).getTime() - new Date(a.lastOpenedAt).getTime())
    .slice(0, 4);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    await createProject({
      title,
      description,
      defaultGenre: genre,
      defaultLanguage: language,
      aspectRatio,
      targetDurationMin,
    });
    setTitle('');
    setDescription('');
    setShowCreateModal(false);
  };

  return (
    <div className="max-w-7xl mx-auto px-6 py-6 space-y-8">
      {/* Top Action Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t('nav_dashboard')}</h1>
          <p className="text-sm text-slate-500 mt-1">
            {t('dashboard_subtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreateModal(true)}
          className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] transition-colors whitespace-nowrap cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          {t('new_project')}
        </button>
      </div>

      {/* System Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">{t('active_projects_metric')}</div>
          <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {data.projects.filter((p) => !p.archived).length}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {t('in_archive')}: {data.projects.filter((p) => p.archived).length}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">{t('artifacts_media_metric')}</div>
          <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {data.artifacts.length} / {data.mediaFiles.length}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {t('storage_label')}: {(data.storageStats.totalBytes / (1024 * 1024)).toFixed(2)} МБ
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">{t('ready_external_metric')}</div>
          <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {PIPELINE_ORDER.filter((id) => data.contracts[id].implementationState === 'Fully Implemented').length} /{' '}
            {PIPELINE_ORDER.filter((id) => data.contracts[id].implementationState === 'Blocked by External Dependency').length}
          </div>
          <div className="text-xs text-slate-500 mt-1">{t('ffmpeg_active_server')}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">{t('ai_cost_control')}</div>
          <div className="text-base font-semibold text-slate-900 mt-1">
            {data.settings.routing.paidApiOptIn ? t('paid_allowed') : t('zero_cost_only')}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {t('routing_label')}: {data.settings.routing.mode === 'automatic' ? t('routing_auto') : t('routing_manual')}
          </div>
        </div>
      </div>

      {/* Main Grid: Projects + Recent/Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {/* Left 2 Columns: Current Projects */}
        <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg">
          <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-slate-900">{t('active_projects')}</h2>
            <div className="inline-flex bg-slate-100 p-1 rounded-lg">
              <button
                type="button"
                onClick={() => setShowArchived(false)}
                className={`px-3 py-1 text-xs font-medium rounded-md cursor-pointer ${
                  !showArchived ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                {t('tab_active')}
              </button>
              <button
                type="button"
                onClick={() => setShowArchived(true)}
                className={`px-3 py-1 text-xs font-medium rounded-md cursor-pointer ${
                  showArchived ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                {t('tab_archive')}
              </button>
            </div>
          </div>

          {projects.length === 0 ? (
            <div className="p-10 text-center">
              <p className="text-sm text-slate-500">
                {showArchived ? t('empty_archive') : t('no_active_projects')}
              </p>
              {!showArchived && (
                <button
                  type="button"
                  onClick={() => setShowCreateModal(true)}
                  className="mt-3 px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg cursor-pointer"
                >
                  {t('create_first_project')}
                </button>
              )}
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              {projects.map((proj) => {
                const approvedCount = PIPELINE_ORDER.filter(
                  (id) =>
                    proj.stages[id]?.status === 'Approved' ||
                    proj.stages[id]?.status === 'Completed' ||
                    proj.stages[id]?.status === 'Skipped'
                ).length;

                return (
                  <div
                    key={proj.id}
                    className={`p-5 transition-colors ${
                      proj.id === activeProjectId ? 'bg-slate-50/70' : 'hover:bg-slate-50/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        {renamingId === proj.id ? (
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={renameText}
                              onChange={(e) => setRenameText(e.target.value)}
                              className="px-2.5 py-1 text-sm border border-slate-300 rounded-md w-full max-w-xs"
                              aria-label="Нова назва проєкту"
                            />
                            <button
                              type="button"
                              onClick={async () => {
                                await updateProject(proj.id, { title: renameText });
                                setRenamingId(null);
                              }}
                              className="px-2.5 py-1 text-xs font-medium bg-slate-900 text-white rounded-md cursor-pointer"
                            >
                              Зберегти
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingId(null)}
                              className="px-2.5 py-1 text-xs text-slate-600 cursor-pointer"
                            >
                              {t('cancel')}
                            </button>
                          </div>
                        ) : (
                          <h3 className="text-base font-semibold text-slate-900 truncate">
                            {proj.title}
                          </h3>
                        )}
                        <p className="text-sm text-slate-600 mt-1 line-clamp-2">
                          {proj.description || t('no_description')}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-2 tabular-nums">
                          <span>{proj.settings.defaultGenre}</span>
                          <span aria-hidden="true">·</span>
                          <span>{proj.settings.defaultLanguage}</span>
                          <span aria-hidden="true">·</span>
                          <span>{proj.settings.aspectRatio}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {t('progress_label')}: {approvedCount}/{PIPELINE_ORDER.length} {t('stages_unit')}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void selectProject(proj.id, true)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-md hover:bg-slate-800 cursor-pointer"
                        >
                          <FolderOpen className="w-3.5 h-3.5" />
                          {t('open_project')}
                        </button>
                        <button
                          type="button"
                          aria-label={`Перейменувати ${proj.title}`}
                          onClick={() => {
                            setRenamingId(proj.id);
                            setRenameText(proj.title);
                          }}
                          className="p-1.5 text-slate-500 hover:text-slate-900 border border-slate-200 rounded-md cursor-pointer"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Архівувати ${proj.title}`}
                          onClick={() => void updateProject(proj.id, { archived: !proj.archived })}
                          className="p-1.5 text-slate-500 hover:text-slate-900 border border-slate-200 rounded-md cursor-pointer"
                        >
                          <Archive className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Видалити ${proj.title}`}
                          onClick={() => setConfirmDeleteId(proj.id)}
                          className="p-1.5 text-red-600 hover:bg-red-50 border border-slate-200 rounded-md cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Mini Pipeline Progress */}
                    <div className="mt-3 grid grid-cols-5 sm:grid-cols-10 gap-1">
                      {PIPELINE_ORDER.map((mId) => {
                        const st = proj.stages[mId]?.status ?? 'Not Started';
                        const barColor =
                          st === 'Approved' || st === 'Completed'
                            ? 'bg-emerald-600'
                            : st === 'Ready' || st === 'Needs Review' || st === 'In Progress'
                              ? 'bg-amber-500'
                              : st === 'Skipped'
                                ? 'bg-slate-300'
                                : st === 'Failed'
                                  ? 'bg-red-600'
                                  : 'bg-slate-200';
                        return (
                          <button
                            key={mId}
                            type="button"
                            title={`${data.contracts[mId].name}: ${st}`}
                            onClick={async () => {
                              await selectProject(proj.id, true);
                              setActiveModuleId(mId);
                            }}
                            className={`h-2 rounded-sm ${barColor} hover:opacity-80 cursor-pointer`}
                            aria-label={`${data.contracts[mId].name}: ${st}`}
                          />
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Column: Recent & Activity Feed */}
        <div className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <h2 className="text-sm font-semibold text-slate-900 mb-3">{t('recent_projects')}</h2>
            <div className="space-y-2">
              {recentProjects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => void selectProject(p.id, true)}
                  className="w-full text-left px-3 py-2 rounded-md border border-slate-200 hover:bg-slate-50 flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span className="text-sm font-medium text-slate-800 truncate">{p.title}</span>
                  <span className="text-xs text-slate-500 whitespace-nowrap">{p.settings.defaultGenre}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold text-slate-900">{t('recent_actions')}</h2>
              <button
                type="button"
                onClick={() => setSection('infrastructure')}
                className="text-xs text-[#C81E1E] hover:underline cursor-pointer"
              >
                {t('event_log_link')}
              </button>
            </div>
            <div className="space-y-2.5 max-h-64 overflow-y-auto">
              {data.events.slice(0, 8).map((ev) => (
                <div key={ev.id} className="text-xs border-b border-slate-100 pb-2 last:border-0">
                  <div className="text-slate-800">{ev.summary}</div>
                  <div className="text-slate-400 tabular-nums mt-0.5">
                    {new Date(ev.timestamp).toLocaleTimeString('uk-UA')} · {ev.type}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Module Registry Availability Table (Honest status distinction) */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">{t('available_modules')}</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {t('modules_registry_note')}
            </p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="px-4 py-2.5 font-medium">{t('col_stage')}</th>
                <th className="px-4 py-2.5 font-medium">{t('col_module')}</th>
                <th className="px-4 py-2.5 font-medium">{t('col_contract')}</th>
                <th className="px-4 py-2.5 font-medium">{t('col_implementation')}</th>
                <th className="px-4 py-2.5 font-medium">{t('col_project_state')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {PIPELINE_ORDER.map((id) => {
                const c = data.contracts[id];
                const projStage = data.projects.find((p) => p.id === activeProjectId)?.stages[id];
                const isBlockedExternal = c.implementationState === 'Blocked by External Dependency';
                return (
                  <tr key={id} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 tabular-nums text-slate-500">
                      {String(c.order).padStart(2, '0')}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-slate-900">
                      {c.name} {c.optional && <span className="text-slate-400 font-normal">{t('optional_tag')}</span>}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-slate-600">v{c.version} → {c.outputArtifact}</td>
                    <td className="px-4 py-2.5">
                      {isBlockedExternal ? (
                        <span className="inline-flex items-center gap-1.5 text-amber-800">
                          <Lock className="w-3.5 h-3.5" /> {t('requires_oauth')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-emerald-700">
                          <CheckCircle2 className="w-3.5 h-3.5" /> {t('module_available')}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {projStage ? <StatusLabel status={projStage.status} /> : <span className="text-slate-400">—</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create Project Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-project-title"
            className="bg-white border border-slate-200 rounded-xl max-w-lg w-full p-6 shadow-xl"
          >
            <h2 id="create-project-title" className="text-lg font-bold text-slate-900">
              Створити новий відеопроєкт
            </h2>
            <form onSubmit={handleCreate} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-proj-title">
                  Назва проєкту
                </label>
                <input
                  id="new-proj-title"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Наприклад: Таємниця підземного бункера"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-proj-desc">
                  Опис або базова ідея
                </label>
                <textarea
                  id="new-proj-desc"
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Короткий опис майбутнього YouTube-відео..."
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-proj-genre">
                    Жанр
                  </label>
                  <select
                    id="new-proj-genre"
                    value={genre}
                    onChange={(e) => setGenre(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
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
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-proj-lang">
                    Мова
                  </label>
                  <select
                    id="new-proj-lang"
                    value={language}
                    onChange={(e) => setLanguage(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="Українська">Українська</option>
                    <option value="English">English</option>
                    <option value="Polski">Polski</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-proj-aspect">
                    Формат кадру
                  </label>
                  <select
                    id="new-proj-aspect"
                    value={aspectRatio}
                    onChange={(e) => setAspectRatio(e.target.value as '16:9' | '9:16' | '1:1')}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="16:9">16:9 (YouTube Standard)</option>
                    <option value="9:16">9:16 (YouTube Shorts)</option>
                    <option value="1:1">1:1 (Square)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="new-proj-dur">
                    Тривалість (хв)
                  </label>
                  <input
                    id="new-proj-dur"
                    type="number"
                    min={1}
                    max={30}
                    value={targetDurationMin}
                    onChange={(e) => setTargetDurationMin(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg cursor-pointer"
                >
                  {t('cancel')}
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] cursor-pointer"
                >
                  Створити проєкт
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {confirmDeleteId && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div role="dialog" aria-modal="true" className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 shadow-xl">
            <h3 className="text-base font-bold text-slate-900">Підтвердити видалення проєкту?</h3>
            <p className="text-sm text-slate-600 mt-2">
              Проєкт та всі пов’язані версії артефактів будуть видалені. Цю дію неможливо скасувати.
            </p>
            <div className="flex justify-end gap-2 mt-5">
              <button
                type="button"
                disabled={deletingProject}
                onClick={() => setConfirmDeleteId(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg cursor-pointer disabled:opacity-50"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                disabled={deletingProject}
                onClick={async () => {
                  if (!confirmDeleteId) return;
                  setDeletingProject(true);
                  try {
                    const ok = await deleteProject(confirmDeleteId);
                    if (ok) {
                      setConfirmDeleteId(null);
                    }
                  } finally {
                    setDeletingProject(false);
                  }
                }}
                className="px-4 py-2 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 cursor-pointer disabled:opacity-50"
              >
                {deletingProject ? 'Видалення...' : t('delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
