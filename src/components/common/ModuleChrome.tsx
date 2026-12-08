import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  GitCompare,
  Lock,
  PlayCircle,
  RotateCcw,
  SkipForward,
  XCircle,
} from 'lucide-react';
import {
  ArtifactRecord,
  ModuleId,
  ModuleMode,
  StageStatus,
} from '../../shared/contracts';
import { useCreator } from '../../context/CreatorContext';

export const StatusLabel: React.FC<{ status: StageStatus }> = ({ status }) => {
  const iconMap: Record<StageStatus, React.ReactNode> = {
    'Not Started': <Clock className="w-3.5 h-3.5 text-slate-400" />,
    Ready: <PlayCircle className="w-3.5 h-3.5 text-sky-700" />,
    'In Progress': <Clock className="w-3.5 h-3.5 text-amber-700" />,
    'Needs Review': <AlertTriangle className="w-3.5 h-3.5 text-amber-700" />,
    Approved: <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />,
    Completed: <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />,
    Skipped: <SkipForward className="w-3.5 h-3.5 text-slate-500" />,
    'Not Applicable': <SkipForward className="w-3.5 h-3.5 text-slate-400" />,
    Blocked: <Lock className="w-3.5 h-3.5 text-amber-700" />,
    Failed: <XCircle className="w-3.5 h-3.5 text-red-700" />,
  };

  const colorMap: Record<StageStatus, string> = {
    'Not Started': 'text-slate-500',
    Ready: 'text-sky-800 font-medium',
    'In Progress': 'text-amber-800 font-medium',
    'Needs Review': 'text-amber-800 font-medium',
    Approved: 'text-emerald-800 font-medium',
    Completed: 'text-emerald-800 font-medium',
    Skipped: 'text-slate-500',
    'Not Applicable': 'text-slate-400',
    Blocked: 'text-amber-800 font-medium',
    Failed: 'text-red-700 font-medium',
  };

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs whitespace-nowrap ${colorMap[status]}`}>
      {iconMap[status]}
      <span>{status}</span>
    </span>
  );
};

export const ModuleHeaderBar: React.FC<{
  projectId: string;
  moduleId: ModuleId;
  title: string;
  subtitle: string;
  currentMode: ModuleMode;
  optional?: boolean;
  canSkip?: boolean;
  onSaveCandidate: () => void;
  onApprove: () => void;
  disableSave?: boolean;
  disableApprove?: boolean;
  approveLabel?: string;
}> = ({
  projectId,
  moduleId,
  title,
  subtitle,
  currentMode,
  optional,
  onSaveCandidate,
  onApprove,
  disableSave,
  disableApprove,
  approveLabel,
}) => {
  const { switchModuleMode, skipModule, getArtifact, selectVersion, t } = useCreator();
  const [showCompare, setShowCompare] = useState(false);
  const [candidateAId, setCandidateAId] = useState<string>('');
  const [candidateBId, setCandidateBId] = useState<string>('');

  const artifact = getArtifact<unknown>(projectId, moduleId);
  const versions = artifact?.versions ?? [];

  const openCompare = () => {
    if (versions.length >= 2) {
      setCandidateAId(versions[0].versionId);
      setCandidateBId(versions[1].versionId);
    }
    setShowCompare((v) => !v);
  };

  const verA = versions.find((v) => v.versionId === candidateAId);
  const verB = versions.find((v) => v.versionId === candidateBId);

  const activeVersion = versions.find((v) => v.versionId === artifact?.activeVersionId);

  return (
    <div className="border-b border-slate-200 bg-white px-6 py-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-bold tracking-tight text-slate-900">{title}</h2>
            {artifact?.approvedVersionId && (
              <span className="text-xs font-medium text-emerald-700 inline-flex items-center gap-1">
                <Check className="w-3.5 h-3.5" /> {t('approved_badge')}
              </span>
            )}
          </div>
          <p className="text-sm text-slate-500 mt-0.5">{subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Independent Per-Module 3-Mode Selector */}
          <div
            className="inline-flex items-center rounded-lg bg-slate-100 p-1 border border-slate-200"
            role="group"
            aria-label="Режим роботи модуля"
          >
            {(['ai', 'hybrid', 'manual'] as ModuleMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => void switchModuleMode(projectId, moduleId, mode)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  currentMode === mode
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {mode === 'ai' ? t('mode_ai') : mode === 'hybrid' ? t('mode_hybrid') : t('mode_manual')}
              </button>
            ))}
          </div>

          {optional && (
            <button
              type="button"
              onClick={() => void skipModule(projectId, moduleId)}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {t('skip_optional')}
            </button>
          )}

          <button
            type="button"
            disabled={disableSave}
            onClick={onSaveCandidate}
            className="px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {t('save_candidate')}
          </button>

          <button
            type="button"
            disabled={disableApprove}
            onClick={onApprove}
            className="px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {approveLabel || t('approve_advance')}
          </button>
        </div>
      </div>

      {/* Active Mode Behavior Indicator */}
      <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-600">
        <span
          className={`px-2 py-0.5 rounded font-semibold border ${
            currentMode === 'ai'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : currentMode === 'hybrid'
                ? 'bg-sky-50 border-sky-200 text-sky-800'
                : 'bg-slate-100 border-slate-300 text-slate-800'
          }`}
        >
          {currentMode === 'ai' ? 'AI Mode' : currentMode === 'hybrid' ? 'Hybrid Mode' : 'Manual Mode'}
        </span>
        <span>
          {currentMode === 'ai'
            ? 'AI-автоматизація увімкнена: генерація формує чернетки-кандидати автоматично, затвердження завжди контролюєте ви.'
            : currentMode === 'hybrid'
              ? 'Спільне редагування: AI заповнює робочу форму для вашої редактури без автозбереження кандидата до натискання Save/Approve.'
              : 'Ручний режим: AI-запити в цьому модулі вимкнено (UI + сервер), працюють ручне редагування, файли користувача та локальний FFmpeg/Canvas.'}
        </span>
      </div>

      {/* Candidate & Version History Strip */}
      {versions.length > 0 && (
        <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-slate-500 font-medium">{t('versions_candidates')} ({versions.length}):</span>
            {versions.slice(0, 6).map((v) => {
              const isActive = v.versionId === artifact?.activeVersionId;
              const isApproved = v.versionId === artifact?.approvedVersionId;
              return (
                <button
                  key={v.versionId}
                  type="button"
                  onClick={() => void selectVersion(projectId, moduleId, v.versionId, false)}
                  className={`px-2.5 py-1 rounded-md border text-xs transition-colors whitespace-nowrap cursor-pointer ${
                    isActive
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  v{v.versionNumber} · {v.label}
                  {isApproved ? ` [${t('approved_badge')}]` : ''}
                </button>
              );
            })}
            {activeVersion && (
              <span
                className={`px-2 py-0.5 rounded border text-[11px] font-mono ${
                  activeVersion.fallbackUsed
                    ? 'bg-amber-50 border-amber-200 text-amber-800'
                    : !activeVersion.modelUsed
                      ? 'bg-slate-100 border-slate-200 text-slate-600'
                      : 'bg-slate-50 border-slate-200 text-slate-600'
                }`}
                title={[
                  activeVersion.fallbackReason,
                  activeVersion.modelVersion ? `Версія: ${activeVersion.modelVersion}` : undefined,
                  activeVersion.taskId ? `Task: ${activeVersion.taskId}` : undefined,
                  !activeVersion.modelUsed
                    ? 'Історична версія без метаданих моделі'
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                {activeVersion.modelUsed
                  ? `${activeVersion.modelUsed}${activeVersion.fallbackUsed ? ' (fallback)' : ''}`
                  : activeVersion.createdByMode === 'manual'
                    ? 'Manual User Authoring'
                    : 'Unknown (історична версія)'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {versions.length >= 2 && (
              <button
                type="button"
                onClick={openCompare}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
              >
                <GitCompare className="w-3.5 h-3.5" />
                {t('compare_versions')}
              </button>
            )}
            {artifact && artifact.activeVersionId !== artifact.approvedVersionId && (
              <button
                type="button"
                onClick={() =>
                  void selectVersion(projectId, moduleId, artifact.activeVersionId, true)
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-emerald-700 border border-emerald-200 bg-emerald-50 rounded-md hover:bg-emerald-100 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t('approve_selected')}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Side-by-Side Candidate Comparison Drawer */}
      {showCompare && versions.length >= 2 && (
        <div className="mt-3 p-4 bg-slate-50 border border-slate-200 rounded-lg">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-xs font-semibold text-slate-800">{t('compare_candidates')}</h3>
            <button
              type="button"
              onClick={() => setShowCompare(false)}
              className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              {t('close')}
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {[
              { label: 'Variant A', val: candidateAId, set: setCandidateAId, ver: verA },
              { label: 'Variant B', val: candidateBId, set: setCandidateBId, ver: verB },
            ].map((slot, idx) => (
              <div key={idx} className="bg-white border border-slate-200 rounded-md p-3">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <select
                    aria-label={slot.label}
                    value={slot.val}
                    onChange={(e) => slot.set(e.target.value)}
                    className="text-xs border border-slate-300 rounded px-2 py-1 bg-white"
                  >
                    {versions.map((v) => (
                      <option key={v.versionId} value={v.versionId}>
                        v{v.versionNumber} — {v.label}
                      </option>
                    ))}
                  </select>
                  {slot.ver && (
                    <button
                      type="button"
                      onClick={() =>
                        void selectVersion(projectId, moduleId, slot.ver!.versionId, false)
                      }
                      className="text-xs font-medium text-[#C81E1E] hover:underline cursor-pointer"
                    >
                      {t('make_active')}
                    </button>
                  )}
                </div>
                {slot.ver && (
                  <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                    <span className="font-mono px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200">
                      {slot.ver.status}
                    </span>
                    <span className="font-mono px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200">
                      mode: {slot.ver.createdByMode}
                    </span>
                    <span className="font-mono px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200">
                      model: {slot.ver.modelUsed || 'Unknown'}
                    </span>
                    <span className="text-slate-400">
                      {new Date(slot.ver.createdAt).toLocaleString('uk-UA')}
                    </span>
                  </div>
                )}
                <pre className="text-[11px] font-mono text-slate-700 whitespace-pre-wrap max-h-48 overflow-y-auto bg-slate-50 p-2 rounded border border-slate-100">
                  {slot.ver ? JSON.stringify(slot.ver.payload, null, 2).slice(0, 1500) : ''}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
