import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  GitCompare,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { useCreator } from '../context/CreatorContext';
import {
  AuditFunctionalTestStatus,
  SystemAuditArea,
  SystemAuditClassification,
  SystemAuditComparison,
  SystemAuditIssue,
  SystemAuditListItem,
  SystemAuditReport,
  SystemAuditSeverity,
} from '../shared/contracts';
import { extractErrorMessageFromSafeJson, readJsonResponseSafely } from '../shared/httpResponse';
import {
  AUDIT_AREA_LABELS,
  CLASSIFICATION_LABELS,
  inferAuditTestLevel,
  isRealOrE2ETest,
  SEVERITY_LABELS,
} from '../shared/systemAuditUtils';
import { PIPELINE_ORDER } from '../shared/workflowLogic';

interface GlobalAuditResponse {
  generatedAt: string;
  platformState: string;
  environment: {
    nodeVersion: string;
    ffmpegAvailable: boolean;
    geminiApiConfigured: boolean;
    hostedFreeTierEnabled?: boolean;
    youtubeOAuthConfigured: boolean;
    storageFiles: number;
    storageBytes: number;
  };
  paidOptInActive?: boolean;
}

type AuditTab = 'results' | 'report' | 'history' | 'infra';

const SEVERITY_BADGE_CLASS: Record<SystemAuditSeverity, string> = {
  critical: 'bg-red-50 border border-red-200 text-red-700',
  high: 'bg-amber-50 border border-amber-200 text-amber-700',
  medium: 'bg-sky-50 border border-sky-200 text-sky-700',
  low: 'bg-slate-100 border border-slate-200 text-slate-700',
};

const STATUS_BADGE_CLASS: Record<SystemAuditReport['status'], string> = {
  idle: 'bg-slate-100 border border-slate-200 text-slate-700',
  running: 'bg-sky-50 border border-sky-200 text-sky-700',
  completed: 'bg-emerald-50 border border-emerald-200 text-emerald-700',
  partial: 'bg-amber-50 border border-amber-200 text-amber-700',
  failed: 'bg-red-50 border border-red-200 text-red-700',
};

const STATUS_LABELS: Record<SystemAuditReport['status'], string> = {
  idle: 'Аудит ще не запускався',
  running: 'Виконується аудит',
  completed: 'Аудит завершено',
  partial: 'Завершено частково',
  failed: 'Помилка виконання аудиту',
};

const FUNCTIONAL_STATUS_CLASS: Record<AuditFunctionalTestStatus, string> = {
  Passed: 'bg-emerald-50 border border-emerald-200 text-emerald-700',
  Warning: 'bg-amber-50 border border-amber-200 text-amber-700',
  Failed: 'bg-red-50 border border-red-200 text-red-700',
  'Not Tested': 'bg-slate-100 border border-slate-200 text-slate-600',
  Blocked: 'bg-amber-50 border border-amber-200 text-amber-800',
};

export const SystemAuditView: React.FC = () => {
  const { data, refresh, notify, t, pauseJob, resumeJob, cancelJob } = useCreator();
  const [envAudit, setEnvAudit] = useState<GlobalAuditResponse | null>(null);
  const [auditList, setAuditList] = useState<SystemAuditListItem[]>([]);
  const [selectedReport, setSelectedReport] = useState<SystemAuditReport | null>(null);
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const [userPickedIssue, setUserPickedIssue] = useState(false);
  const [activeTab, setActiveTab] = useState<AuditTab>('results');

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [severityFilter, setSeverityFilter] = useState<'all' | SystemAuditSeverity>('all');
  const [classificationFilter, setClassificationFilter] = useState<'all' | SystemAuditClassification>('all');
  const [areaFilter, setAreaFilter] = useState<'all' | SystemAuditArea>('all');
  const [groupBy, setGroupBy] = useState<'severity' | 'classification' | 'area'>('classification');

  // Comparison state
  const [compareBaseId, setCompareBaseId] = useState<string>('');
  const [compareTargetId, setCompareTargetId] = useState<string>('');
  const [comparison, setComparison] = useState<SystemAuditComparison | null>(null);
  const [comparing, setComparing] = useState(false);

  const loadEnvironment = useCallback(async () => {
    const res = await fetch('/api/system/global-audit');
    const parsed = await readJsonResponseSafely<GlobalAuditResponse>(res);
    if (parsed.ok && parsed.data) setEnvAudit(parsed.data);
  }, []);

  const loadReportDetail = useCallback(async (id: string, preserveManualPick = true) => {
    const res = await fetch(`/api/system/audits/${encodeURIComponent(id)}`);
    const parsed = await readJsonResponseSafely<{ audit: SystemAuditReport }>(res);
    if (parsed.ok && parsed.data?.audit) {
      const audit = parsed.data.audit;
      setSelectedReport(audit);
      setSelectedIssueId((prev) => {
        if (preserveManualPick && userPickedIssue && prev && audit.issues.some((i) => i.id === prev)) {
          return prev;
        }
        return audit.issues[0]?.id ?? null;
      });
      return audit;
    }
    return null;
  }, [userPickedIssue]);

  const loadAuditHistory = useCallback(
    async (preferSelectId?: string) => {
      const res = await fetch('/api/system/audits');
      const parsed = await readJsonResponseSafely<{
        audits: SystemAuditListItem[];
        activeAuditId: string | null;
      }>(res);
      if (!parsed.ok || !parsed.data) return;
      const payload = parsed.data;
      setAuditList(payload.audits);

      if (payload.audits.length >= 2) {
        if (!compareBaseId || !compareTargetId || compareBaseId === compareTargetId) {
          setCompareTargetId(payload.audits[0].id);
          setCompareBaseId(payload.audits[1].id);
        }
      } else if (payload.audits.length === 1) {
        setCompareTargetId(payload.audits[0].id);
        setCompareBaseId(payload.audits[0].id);
      }

      const targetId = preferSelectId || payload.activeAuditId || selectedReport?.id || payload.audits[0]?.id;
      if (targetId) {
        await loadReportDetail(targetId);
      }
    },
    [loadReportDetail, selectedReport?.id, compareBaseId, compareTargetId]
  );

  useEffect(() => {
    void loadEnvironment();
    void loadAuditHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live polling while any selected audit is running
  useEffect(() => {
    if (!selectedReport || selectedReport.status !== 'running') return;
    const timer = window.setInterval(() => {
      void (async () => {
        const updated = await loadReportDetail(selectedReport.id);
        if (updated && updated.status !== 'running') {
          await loadAuditHistory(updated.id);
          await refresh();
          if (updated.status === 'completed') {
            notify('success', `Повний аудит завершено (${updated.summary.totalIssues} знахідок)`);
          } else if (updated.status === 'partial') {
            notify('info', 'Аудит завершено частково — перевірте неперевірені компоненти');
          } else if (updated.status === 'failed') {
            notify('error', updated.failureReason || 'Системний аудит завершився помилкою');
          }
        }
      })();
    }, 350);
    return () => window.clearInterval(timer);
  }, [selectedReport, loadReportDetail, loadAuditHistory, refresh, notify]);

  const handleStartAudit = async () => {
    try {
      const res = await fetch('/api/system/audits/start', { method: 'POST' });
      const parsed = await readJsonResponseSafely<{ audit?: SystemAuditReport; error?: string }>(res);
      if (!parsed.ok || !parsed.data?.audit) {
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Не вдалося запустити системний аудит'));
        return;
      }
      const { audit } = parsed.data;
      setUserPickedIssue(false);
      setSelectedIssueId(null);
      setSelectedReport(audit);
      setActiveTab('results');
      await loadAuditHistory(audit.id);
    } catch {
      notify('error', 'Помилка мережі під час запуску аудиту');
    }
  };

  const handleRunCompare = async () => {
    if (!compareBaseId || !compareTargetId) return;
    setComparing(true);
    try {
      const res = await fetch(
        `/api/system/audits/compare?baseId=${encodeURIComponent(compareBaseId)}&targetId=${encodeURIComponent(compareTargetId)}`
      );
      const parsed = await readJsonResponseSafely<{ comparison?: SystemAuditComparison; error?: string }>(res);
      if (!parsed.ok || !parsed.data?.comparison) {
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Не вдалося порівняти обрані звіти'));
        return;
      }
      setComparison(parsed.data.comparison);
    } finally {
      setComparing(false);
    }
  };

  const filteredIssues = useMemo(() => {
    if (!selectedReport) return [];
    const q = searchQuery.trim().toLowerCase();
    return selectedReport.issues.filter((issue) => {
      if (severityFilter !== 'all' && issue.severity !== severityFilter) return false;
      if (classificationFilter !== 'all' && issue.classification !== classificationFilter) return false;
      if (areaFilter !== 'all' && issue.area !== areaFilter) return false;
      if (q) {
        const hay = `${issue.id} ${issue.title} ${issue.affectedComponent} ${issue.description} ${issue.exactLocation}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [selectedReport, searchQuery, severityFilter, classificationFilter, areaFilter]);

  const groupedIssues = useMemo(() => {
    const groups = new Map<string, { label: string; items: SystemAuditIssue[] }>();
    for (const issue of filteredIssues) {
      const key =
        groupBy === 'severity'
          ? issue.severity
          : groupBy === 'classification'
            ? issue.classification
            : issue.area;
      const label =
        groupBy === 'severity'
          ? SEVERITY_LABELS[issue.severity]
          : groupBy === 'classification'
            ? CLASSIFICATION_LABELS[issue.classification]
            : AUDIT_AREA_LABELS[issue.area];
      if (!groups.has(key)) groups.set(key, { label, items: [] });
      groups.get(key)!.items.push(issue);
    }
    return Array.from(groups.entries());
  }, [filteredIssues, groupBy]);

  const selectedIssue = useMemo(() => {
    if (!selectedReport) return null;
    return (
      filteredIssues.find((i) => i.id === selectedIssueId) ||
      filteredIssues[0] ||
      selectedReport.issues.find((i) => i.id === selectedIssueId) ||
      null
    );
  }, [selectedReport, filteredIssues, selectedIssueId]);

  if (!data) return null;

  const currentStatus: SystemAuditReport['status'] = selectedReport?.status ?? 'idle';
  const isRunning = currentStatus === 'running';

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">
      {/* Header & Primary Diagnostic Controls */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            {t('audit_title')}
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            {t('audit_subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void handleStartAudit()}
            disabled={isRunning}
            data-testid="start-full-audit-btn"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] disabled:opacity-60 cursor-pointer whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            {isRunning ? t('audit_running_btn') : t('audit_start_btn')}
          </button>

          {selectedReport && selectedReport.status !== 'running' && (
            <a
              href={`/api/system/audits/${encodeURIComponent(selectedReport.id)}/download`}
              download={`creator-os-audit-${selectedReport.id}.txt`}
              data-testid="download-audit-txt-btn"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" /> {t('audit_download_txt')}
            </a>
          )}

          <button
            type="button"
            onClick={() => {
              void refresh();
              void loadEnvironment();
              void loadAuditHistory();
            }}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" /> {t('audit_refresh_btn')}
          </button>
        </div>
      </div>

      {/* Live Audit Status & Progress Banner */}
      <div
        data-testid="audit-status-banner"
        className="bg-white border border-slate-200 rounded-lg p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className={`px-2.5 py-1 rounded text-xs font-semibold ${STATUS_BADGE_CLASS[currentStatus]}`}>
              {STATUS_LABELS[currentStatus]}
            </span>
            {selectedReport && (
              <span className="font-mono text-xs text-slate-500">
                {selectedReport.id} · {new Date(selectedReport.startedAt).toLocaleString('uk-UA')}
              </span>
            )}
          </div>

          {selectedReport && (
            <div className="text-xs text-slate-600 tabular-nums">
              Перевірено: <span className="font-semibold text-slate-900">{selectedReport.checkedComponents.length}</span>
              {' · '}
              Не перевірено: <span className="font-semibold text-slate-900">{selectedReport.uncheckedComponents.length}</span>
              {' · '}
              Знахідок: <span className="font-semibold text-slate-900">{selectedReport.summary.totalIssues}</span>
            </div>
          )}
        </div>

        {isRunning && selectedReport && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-slate-600">
              <span>{selectedReport.currentStep}</span>
              <span className="font-mono tabular-nums">{selectedReport.progress}%</span>
            </div>
            <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-[#C81E1E] transition-all duration-200"
                style={{ width: `${selectedReport.progress}%` }}
              />
            </div>
          </div>
        )}

        {!isRunning && selectedReport?.conclusion && (
          <p className="text-xs text-slate-700 leading-relaxed">{selectedReport.conclusion}</p>
        )}

        {selectedReport?.status === 'failed' && selectedReport.failureReason && (
          <div className="p-2.5 rounded bg-red-50 border border-red-200 text-xs text-red-700">
            Причина збою: {selectedReport.failureReason}
          </div>
        )}
      </div>

      {/* Environment Summary */}
      {envAudit && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 grid grid-cols-2 md:grid-cols-5 gap-4 text-xs">
          <div>
            <div className="text-slate-500">Середовище Node</div>
            <div className="font-mono font-semibold text-slate-900 mt-1">{envAudit.environment.nodeVersion}</div>
          </div>
          <div>
            <div className="text-slate-500">FFmpeg / FFprobe</div>
            <div className="font-semibold text-emerald-700 mt-1">
              {envAudit.environment.ffmpegAvailable ? 'Активний (Серверний рендеринг)' : 'Відсутній'}
            </div>
          </div>
          <div>
            <div className="text-slate-500">AI Політика / Free Tier</div>
            <div className="font-semibold text-emerald-700 mt-1">
              Only Zero-Cost AI ·{' '}
              {envAudit.environment.hostedFreeTierEnabled
                ? envAudit.environment.geminiApiConfigured
                  ? 'Hosted Free Tier увімкн.'
                  : 'Немає ключа (лише локально)'
                : 'Лише локальні AI'}
            </div>
          </div>
          <div>
            <div className="text-slate-500">YouTube OAuth</div>
            <div className="font-semibold text-amber-700 mt-1">Очікує токен користувача</div>
          </div>
          <div>
            <div className="text-slate-500">Медіасховище</div>
            <div className="font-mono font-semibold text-slate-900 mt-1 tabular-nums">
              {envAudit.environment.storageFiles} файлів · {(envAudit.environment.storageBytes / 1024).toFixed(0)} KB
            </div>
          </div>
        </div>
      )}

      {/* Workspace Tabs */}
      <div className="border-b border-slate-200 flex flex-wrap gap-1">
        {(
          [
            {
              id: 'results',
              label: `${t('audit_tab_results')} (${selectedReport?.summary.totalIssues ?? 0})`,
              icon: <ShieldAlert className="w-3.5 h-3.5" />,
            },
            {
              id: 'report',
              label: t('audit_tab_report'),
              icon: <FileText className="w-3.5 h-3.5" />,
            },
            {
              id: 'history',
              label: `${t('audit_tab_history')} (${auditList.length})`,
              icon: <GitCompare className="w-3.5 h-3.5" />,
            },
            {
              id: 'infra',
              label: `${t('audit_tab_infra')} (${data.jobs.length})`,
              icon: <Clock className="w-3.5 h-3.5" />,
            },
          ] as Array<{ id: AuditTab; label: string; icon: React.ReactNode }>
        ).map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'border-[#C81E1E] text-slate-900'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* TAB 1: AUDIT RESULTS */}
      {activeTab === 'results' && (
        <div className="space-y-5">
          {!selectedReport ? (
            <div className="bg-white border border-slate-200 rounded-lg p-8 text-center space-y-3">
              <ShieldAlert className="w-8 h-8 text-slate-400 mx-auto" />
              <div className="text-sm font-semibold text-slate-900">
                Системний аудит ще не проводився
              </div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Натисніть «Запустити повний аудит», щоб проаналізувати архітектуру, сховище файлів, AI-провайдерів, контракти модулів та сформувати звіт.
              </p>
            </div>
          ) : (
            <>
              {/* Severity & 6-Category Audit Breakdown */}
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
                <div className="bg-white border border-slate-200 rounded-lg p-3">
                  <div className="text-[11px] text-slate-500">Підтверджені помилки</div>
                  <div className="text-lg font-bold text-red-700 tabular-nums mt-0.5">
                    {selectedReport.summary.confirmedErrors}
                  </div>
                  <div className="text-[11px] text-slate-400 tabular-nums">
                    C:{selectedReport.summary.critical} H:{selectedReport.summary.high}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3">
                  <div className="text-[11px] text-slate-500">Потенційні проблеми</div>
                  <div className="text-lg font-bold text-amber-700 tabular-nums mt-0.5">
                    {selectedReport.summary.potentialIssues}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3">
                  <div className="text-[11px] text-slate-500">Неповний функціонал</div>
                  <div className="text-lg font-bold text-sky-700 tabular-nums mt-0.5">
                    {selectedReport.summary.incompleteFunctionality}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3">
                  <div className="text-[11px] text-slate-500">Архітектурні межі</div>
                  <div className="text-lg font-bold text-slate-700 tabular-nums mt-0.5">
                    {selectedReport.summary.architectureWeaknesses}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3">
                  <div className="text-[11px] text-slate-500">Покращення</div>
                  <div className="text-lg font-bold text-emerald-700 tabular-nums mt-0.5">
                    {selectedReport.summary.recommendedImprovements}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3">
                  <div className="text-[11px] text-slate-500">Не протестовано</div>
                  <div className="text-lg font-bold text-slate-900 tabular-nums mt-0.5">
                    {selectedReport.uncheckedComponents.length +
                      (selectedReport.functionalTests || []).filter(
                        (ft) => ft.status === 'Not Tested' || ft.status === 'Blocked'
                      ).length}
                  </div>
                </div>
              </div>

              {/* Previous Audit Comparison Summary */}
              {selectedReport.previousAuditDiffSummary && (
                <div
                  data-testid="audit-previous-diff-card"
                  className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-start justify-between gap-3 text-xs"
                >
                  <div className="flex items-start gap-2.5">
                    <GitCompare className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                    <div className="space-y-0.5">
                      <div className="font-semibold text-slate-900">{t('audit_prev_diff')}</div>
                      <pre className="text-slate-700 leading-relaxed whitespace-pre-wrap font-sans">{selectedReport.previousAuditDiffSummary}</pre>
                    </div>
                  </div>
                  {selectedReport.previousAuditId && (
                    <span className="font-mono text-[11px] text-slate-500">
                      Base: {selectedReport.previousAuditId}
                    </span>
                  )}
                </div>
              )}

              {/* Section 5A & 5B: Real-Project / E2E strictly separated from Synthetic & Env Checks */}
              {selectedReport.functionalTests && selectedReport.functionalTests.length > 0 && (() => {
                const realAndE2e = selectedReport.functionalTests.filter(isRealOrE2ETest);
                const envAndSynthetic = selectedReport.functionalTests.filter((ft) => !isRealOrE2ETest(ft));
                const renderTestRow = (ft: typeof selectedReport.functionalTests[number]) => {
                  const level = inferAuditTestLevel(ft);
                  return (
                    <div key={ft.id} className="px-4 py-3 text-xs space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-semibold shrink-0 ${FUNCTIONAL_STATUS_CLASS[ft.status]}`}
                          >
                            {ft.status}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[10px] font-semibold text-slate-700 shrink-0">
                            {level}
                          </span>
                          <span className="font-semibold text-slate-900">{ft.name}</span>
                        </div>
                        <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                          {ft.durationMs} ms
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-700">{ft.actualResult || ft.details}</div>
                      {ft.realInputsType && (
                        <div className="text-[11px] text-slate-500">
                          Вхідні дані: <span className="text-slate-700">{ft.realInputsType}</span>
                          {ft.expectedResult ? ` · Очікувалось: ${ft.expectedResult}` : ''}
                        </div>
                      )}
                      {(ft.testedBehavior || ft.endpointOrTarget) && (
                        <div className="text-[11px] text-slate-500">
                          {ft.testedBehavior ? <span>Перевірка: {ft.testedBehavior}</span> : null}
                          {ft.testedBehavior && ft.endpointOrTarget ? ' · ' : ''}
                          {ft.endpointOrTarget ? <code className="font-mono">{ft.endpointOrTarget}</code> : null}
                        </div>
                      )}
                      {ft.evidence && (
                        <div className="font-mono text-[11px] text-slate-600 break-words">Доказ: {ft.evidence}</div>
                      )}
                      {ft.limitations && (
                        <div className="text-[11px] text-amber-800 bg-amber-50/60 px-2 py-1 rounded">
                          Обмеження: {ft.limitations}
                        </div>
                      )}
                    </div>
                  );
                };

                return (
                  <div className="space-y-4">
                    <div
                      data-testid="audit-real-e2e-tests-card"
                      className="bg-white border border-slate-300 rounded-lg overflow-hidden"
                    >
                      <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-slate-900">
                          Реальні проєкти та End-to-End перевірки ({realAndE2e.length})
                        </span>
                        <span className="text-[11px] text-slate-500">
                          Синтетичні unit-тести не перекривають статус цього блоку
                        </span>
                      </div>
                      <div className="divide-y divide-slate-100">
                        {realAndE2e.length === 0 ? (
                          <div className="px-4 py-3 text-xs text-slate-500">
                            REAL_PROJECT_TEST / END_TO_END_TEST не запускалися (NOT TESTED).
                          </div>
                        ) : (
                          realAndE2e.map(renderTestRow)
                        )}
                      </div>
                    </div>

                    <div
                      data-testid="audit-functional-tests-card"
                      className="bg-white border border-slate-200 rounded-lg overflow-hidden"
                    >
                      <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-900">
                          {t('audit_functional_tests')} ({envAndSynthetic.length})
                        </span>
                        <span className="font-mono text-slate-500 tabular-nums">
                          Passed: {envAndSynthetic.filter((ft) => ft.status === 'Passed').length} /{' '}
                          {envAndSynthetic.length}
                        </span>
                      </div>
                      <div className="divide-y divide-slate-100 max-h-80 overflow-y-auto">
                        {envAndSynthetic.map(renderTestRow)}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Filters & Grouping Bar */}
              <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center gap-2.5 text-xs">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Пошук за ID, компонентом, файлом..."
                    className="w-full pl-8 pr-3 py-1.5 border border-slate-300 rounded-md text-xs"
                  />
                </div>

                <select
                  aria-label="Фільтр за критичністю"
                  value={severityFilter}
                  onChange={(e) => setSeverityFilter(e.target.value as 'all' | SystemAuditSeverity)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-md text-xs"
                >
                  <option value="all">Усі рівні критичності</option>
                  <option value="critical">Critical</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>

                <select
                  aria-label="Фільтр за типом знахідки"
                  value={classificationFilter}
                  onChange={(e) =>
                    setClassificationFilter(e.target.value as 'all' | SystemAuditClassification)
                  }
                  className="px-2.5 py-1.5 border border-slate-300 rounded-md text-xs"
                >
                  <option value="all">Усі класифікації</option>
                  {(Object.keys(CLASSIFICATION_LABELS) as SystemAuditClassification[]).map((cls) => (
                    <option key={cls} value={cls}>
                      {CLASSIFICATION_LABELS[cls]}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Фільтр за сферою"
                  value={areaFilter}
                  onChange={(e) => setAreaFilter(e.target.value as 'all' | SystemAuditArea)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-md text-xs"
                >
                  <option value="all">Усі сфери аудиту</option>
                  {(Object.keys(AUDIT_AREA_LABELS) as SystemAuditArea[]).map((area) => (
                    <option key={area} value={area}>
                      {AUDIT_AREA_LABELS[area]}
                    </option>
                  ))}
                </select>

                <div className="flex items-center border border-slate-300 rounded-md overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setGroupBy('classification')}
                    className={`px-2.5 py-1.5 text-xs cursor-pointer whitespace-nowrap ${
                      groupBy === 'classification' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600'
                    }`}
                  >
                    За категорією
                  </button>
                  <button
                    type="button"
                    onClick={() => setGroupBy('severity')}
                    className={`px-2.5 py-1.5 text-xs cursor-pointer whitespace-nowrap ${
                      groupBy === 'severity' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600'
                    }`}
                  >
                    За критичністю
                  </button>
                  <button
                    type="button"
                    onClick={() => setGroupBy('area')}
                    className={`px-2.5 py-1.5 text-xs cursor-pointer whitespace-nowrap ${
                      groupBy === 'area' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600'
                    }`}
                  >
                    За сферою
                  </button>
                </div>
              </div>

              {/* Master-Detail Issues View */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                {/* Left Issue List */}
                <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-900">
                      Виявлені проблеми та рекомендації
                    </span>
                    <span className="font-mono text-slate-500 tabular-nums">
                      {filteredIssues.length} з {selectedReport.issues.length}
                    </span>
                  </div>

                  <div className="max-h-[560px] overflow-y-auto divide-y divide-slate-100">
                    {groupedIssues.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        За обраними фільтрами проблем не знайдено.
                      </div>
                    ) : (
                      groupedIssues.map(([groupKey, group]) => (
                        <div key={groupKey}>
                          <div className="px-4 py-2 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600 border-b border-slate-100">
                            {group.label} ({group.items.length})
                          </div>
                          {group.items.map((issue) => {
                            const active = selectedIssue?.id === issue.id;
                            return (
                              <button
                                key={issue.id}
                                type="button"
                                onClick={() => {
                                  setUserPickedIssue(true);
                                  setSelectedIssueId(issue.id);
                                }}
                                className={`w-full text-left px-4 py-3 transition-colors cursor-pointer space-y-1.5 ${
                                  active ? 'bg-slate-100' : 'hover:bg-slate-50'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-mono text-[11px] font-semibold text-slate-500">
                                    {issue.id}
                                  </span>
                                  <span className={`px-2 py-0.5 rounded text-[11px] font-medium ${SEVERITY_BADGE_CLASS[issue.severity]}`}>
                                    {issue.severity.toUpperCase()}
                                  </span>
                                </div>
                                <div className="text-xs font-semibold text-slate-900 leading-snug">
                                  {issue.title}
                                </div>
                                <div className="text-[11px] text-slate-500 truncate">
                                  {issue.affectedComponent} · {CLASSIFICATION_LABELS[issue.classification]}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      ))
                    )}
                  </div>
                </div>

                {/* Right Detailed Issue Inspector */}
                <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5">
                  {!selectedIssue ? (
                    <div className="h-full flex items-center justify-center text-xs text-slate-500 py-12">
                      Оберіть пункт зі списку ліворуч для перегляду детальної діагностики та плану виправлення.
                    </div>
                  ) : (
                    <div className="space-y-4 text-xs">
                      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-200">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono font-semibold text-slate-500">{selectedIssue.id}</span>
                            <span className={`px-2 py-0.5 rounded text-[11px] font-semibold ${SEVERITY_BADGE_CLASS[selectedIssue.severity]}`}>
                              {SEVERITY_LABELS[selectedIssue.severity]}
                            </span>
                            <span className="text-slate-500">
                              · {CLASSIFICATION_LABELS[selectedIssue.classification]}
                            </span>
                          </div>
                          <h2 className="text-base font-bold text-slate-900">{selectedIssue.title}</h2>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="p-3 bg-slate-50 rounded border border-slate-200">
                          <div className="text-[11px] text-slate-500">Уражений модуль / компонент</div>
                          <div className="font-semibold text-slate-900 mt-0.5">
                            {selectedIssue.affectedComponent}
                          </div>
                        </div>
                        <div className="p-3 bg-slate-50 rounded border border-slate-200">
                          <div className="text-[11px] text-slate-500">Точне розташування</div>
                          <div className="font-mono text-slate-800 mt-0.5 break-all">
                            {selectedIssue.exactLocation}
                          </div>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="font-semibold text-slate-900">Опис проблеми</div>
                        <p className="text-slate-700 leading-relaxed">{selectedIssue.description}</p>
                      </div>

                      <div className="space-y-1">
                        <div className="font-semibold text-slate-900">Встановлена першопричина</div>
                        <p className="text-slate-700 leading-relaxed">{selectedIssue.rootCause}</p>
                      </div>

                      <div className="space-y-1">
                        <div className="font-semibold text-slate-900">Діагностичні докази / відтворення</div>
                        <pre className="p-3 rounded bg-slate-50 border border-slate-200 font-mono text-[11px] text-slate-800 whitespace-pre-wrap break-words">
                          {selectedIssue.evidence}
                        </pre>
                      </div>

                      {/* Practical Recommendation */}
                      <div className="pt-3 border-t border-slate-200 space-y-2.5">
                        <div className="font-semibold text-slate-900">
                          Рекомендоване виправлення (пріоритет #{selectedIssue.recommendation.priorityOrder})
                        </div>
                        <div className="grid grid-cols-1 gap-2 bg-slate-50 border border-slate-200 rounded p-3.5">
                          <div>
                            <span className="font-semibold text-slate-900">Що виправити: </span>
                            <span className="text-slate-700">{selectedIssue.recommendation.what}</span>
                          </div>
                          <div>
                            <span className="font-semibold text-slate-900">Чому це необхідно: </span>
                            <span className="text-slate-700">{selectedIssue.recommendation.why}</span>
                          </div>
                          <div>
                            <span className="font-semibold text-slate-900">Як реалізувати: </span>
                            <span className="text-slate-700">{selectedIssue.recommendation.how}</span>
                          </div>
                          <div>
                            <span className="font-semibold text-slate-900">Зачеплені модулі: </span>
                            <span className="font-mono text-slate-700">
                              {selectedIssue.recommendation.affectedModules.join(', ') || '—'}
                            </span>
                          </div>
                          <div>
                            <span className="font-semibold text-slate-900">Ризики змін: </span>
                            <span className="text-slate-700">{selectedIssue.recommendation.risks}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Checked & Unchecked Components Transparency */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-900">
                      Фактично перевірені підсистеми ({selectedReport.checkedComponents.length})
                    </span>
                  </div>
                  <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                    {selectedReport.checkedComponents.map((comp) => (
                      <div key={comp.id} className="px-4 py-2.5 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-slate-900 flex items-center gap-1.5">
                            {comp.status === 'checked' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                            ) : comp.status === 'warning' ? (
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
                            )}
                            <span>{comp.name}</span>
                          </span>
                          <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                            {comp.durationMs} ms
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500">{comp.details}</div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-900">
                      Неможливо перевірити автоматично ({selectedReport.uncheckedComponents.length})
                    </span>
                  </div>
                  <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                    {selectedReport.uncheckedComponents.length === 0 ? (
                      <div className="p-4 text-xs text-slate-500">
                        Усі заплановані компоненти перевірено.
                      </div>
                    ) : (
                      selectedReport.uncheckedComponents.map((comp) => (
                        <div key={comp.id} className="px-4 py-2.5 text-xs space-y-1">
                          <div className="font-medium text-slate-900">{comp.name}</div>
                          <div className="text-[11px] text-slate-600">{comp.reason}</div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 2: TXT REPORT VIEWER & DOWNLOAD */}
      {activeTab === 'report' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Повний звіт системного аудиту (TXT)
              </h2>
              {selectedReport && (
                <p className="text-xs text-slate-500 font-mono mt-0.5">
                  {selectedReport.appName} v{selectedReport.appVersion} · {selectedReport.id}
                </p>
              )}
            </div>
            {selectedReport && selectedReport.status !== 'running' && (
              <a
                href={`/api/system/audits/${encodeURIComponent(selectedReport.id)}/download`}
                download={`creator-os-audit-${selectedReport.id}.txt`}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" /> Зберегти .txt на пристрій
              </a>
            )}
          </div>
          <div className="p-5">
            {!selectedReport?.reportText ? (
              <p className="text-xs text-slate-500">
                Запустіть аудит або оберіть завершений звіт з історії для перегляду повного TXT-файлу.
              </p>
            ) : (
              <pre
                data-testid="audit-report-txt-preview"
                className="p-4 rounded-lg bg-slate-50 border border-slate-200 font-mono text-xs text-slate-800 whitespace-pre-wrap overflow-x-auto max-h-[640px] overflow-y-auto leading-relaxed"
              >
                {selectedReport.reportText}
              </pre>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: HISTORY & REPORT COMPARISON */}
      {activeTab === 'history' && (
        <div className="space-y-5">
          {/* Comparison Panel */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Порівняння різних запусків аудиту</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Порівняйте базовий та цільовий звіти, щоб побачити нові або усунені проблеми.
                </p>
              </div>
              <button
                type="button"
                disabled={auditList.length < 2 || !compareBaseId || !compareTargetId || comparing}
                onClick={() => void handleRunCompare()}
                data-testid="compare-audits-btn"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <GitCompare className="w-3.5 h-3.5" /> Порівняти звіти
              </button>
            </div>

            {auditList.length < 2 ? (
              <p className="text-xs text-slate-500">
                Для порівняння потрібно щонайменше 2 збережені запуски системного аудиту.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-600 mb-1">Базовий звіт (раніше)</label>
                  <select
                    value={compareBaseId}
                    onChange={(e) => setCompareBaseId(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-md"
                  >
                    {auditList.map((a) => (
                      <option key={a.id} value={a.id}>
                        {new Date(a.startedAt).toLocaleString('uk-UA')} · {a.status} · {a.summary.totalIssues} проблем ({a.id.slice(0, 18)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Цільовий звіт (пізніше)</label>
                  <select
                    value={compareTargetId}
                    onChange={(e) => setCompareTargetId(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-md"
                  >
                    {auditList.map((a) => (
                      <option key={a.id} value={a.id}>
                        {new Date(a.startedAt).toLocaleString('uk-UA')} · {a.status} · {a.summary.totalIssues} проблем ({a.id.slice(0, 18)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {comparison && (
              <div data-testid="audit-comparison-result" className="pt-3 border-t border-slate-200 space-y-3 text-xs">
                <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                    <div className="text-slate-500">Без змін</div>
                    <div className="font-mono font-bold text-slate-900 text-base tabular-nums mt-0.5">
                      {comparison.unchangedCount}
                    </div>
                  </div>
                  <div className="p-3 bg-red-50 border border-red-200 rounded">
                    <div className="text-red-700">Нові проблеми</div>
                    <div className="font-mono font-bold text-red-800 text-base tabular-nums mt-0.5">
                      +{comparison.addedIssues.length}
                    </div>
                  </div>
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded">
                    <div className="text-emerald-700">Усунені проблеми</div>
                    <div className="font-mono font-bold text-emerald-800 text-base tabular-nums mt-0.5">
                      -{comparison.resolvedIssues.length}
                    </div>
                  </div>
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded">
                    <div className="text-amber-800">Регресії</div>
                    <div className="font-mono font-bold text-amber-900 text-base tabular-nums mt-0.5">
                      {comparison.regressionCount ?? 0}
                    </div>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                    <div className="text-slate-500">Δ Critical / High</div>
                    <div className="font-mono font-bold text-slate-900 text-base tabular-nums mt-0.5">
                      {comparison.severityDelta.critical >= 0 ? `+${comparison.severityDelta.critical}` : comparison.severityDelta.critical}
                      {' / '}
                      {comparison.severityDelta.high >= 0 ? `+${comparison.severityDelta.high}` : comparison.severityDelta.high}
                    </div>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                    <div className="text-slate-500">Δ Усього знахідок</div>
                    <div className="font-mono font-bold text-slate-900 text-base tabular-nums mt-0.5">
                      {comparison.severityDelta.total >= 0 ? `+${comparison.severityDelta.total}` : comparison.severityDelta.total}
                    </div>
                  </div>
                </div>

                {(comparison.addedIssues.length > 0 || comparison.resolvedIssues.length > 0) && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="p-3 border border-slate-200 rounded space-y-2">
                      <div className="font-semibold text-red-700">З’явилися у цільовому запуску</div>
                      {comparison.addedIssues.length === 0 ? (
                        <div className="text-slate-500">Немає нових проблем.</div>
                      ) : (
                        comparison.addedIssues.map((i) => (
                          <div key={i.signature} className="text-slate-800 space-y-0.5 pb-1.5 border-b border-slate-100 last:border-b-0">
                            <div className="font-medium">• [{i.severity.toUpperCase()}] {i.title}</div>
                            <div className="text-[11px] text-slate-600">Причина: {i.rootCause}</div>
                            <div className="text-[11px] font-mono text-slate-500">Доказ: {i.evidence}</div>
                          </div>
                        ))
                      )}
                    </div>
                    <div className="p-3 border border-slate-200 rounded space-y-2">
                      <div className="font-semibold text-emerald-700">Вирішено з базового запуску</div>
                      {comparison.resolvedIssues.length === 0 ? (
                        <div className="text-slate-500">Жодна проблема не зникла між запусками.</div>
                      ) : (
                        comparison.resolvedIssues.map((i) => (
                          <div key={i.signature} className="text-slate-800 space-y-0.5 pb-1.5 border-b border-slate-100 last:border-b-0">
                            <div className="font-medium">• [{i.severity.toUpperCase()}] {i.title}</div>
                            <div className="text-[11px] text-slate-600">Була причина: {i.rootCause}</div>
                            <div className="text-[11px] font-mono text-slate-500">Доказ: {i.evidence}</div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {comparison.functionalTestChanges && comparison.functionalTestChanges.length > 0 && (
                  <div className="p-3 border border-slate-200 rounded space-y-1.5">
                    <div className="font-semibold text-slate-900">Зміни статусів перевірок</div>
                    {comparison.functionalTestChanges.map((ch) => (
                      <div key={ch.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-700">
                        <span>
                          {ch.level ? `[${ch.level}] ` : ''}{ch.name}
                        </span>
                        <span className="font-mono">
                          {ch.baseStatus} → {ch.targetStatus}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Saved History Table */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200">
              <h2 className="text-sm font-semibold text-slate-900">Збережені звіти аудитів ({auditList.length})</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Дата та ID</th>
                    <th className="px-4 py-2.5 font-medium">Статус</th>
                    <th className="px-4 py-2.5 font-medium">Перевірено</th>
                    <th className="px-4 py-2.5 font-medium">Проблеми (C / H / M / L)</th>
                    <th className="px-4 py-2.5 font-medium text-right">Дії</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {auditList.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                        Ще немає збережених звітів аудиту.
                      </td>
                    </tr>
                  ) : (
                    auditList.map((item) => (
                      <tr key={item.id}>
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900 tabular-nums">
                            {new Date(item.startedAt).toLocaleString('uk-UA')}
                          </div>
                          <div className="font-mono text-[11px] text-slate-400">{item.id}</div>
                        </td>
                        <td className="px-4 py-3">
                          <span className={`px-2 py-0.5 rounded text-[11px] font-medium ${STATUS_BADGE_CLASS[item.status]}`}>
                            {STATUS_LABELS[item.status]}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-700 tabular-nums">
                          {item.checkedCount} / не перев.: {item.uncheckedCount}
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-800 tabular-nums">
                          {item.summary.critical} / {item.summary.high} / {item.summary.medium} / {item.summary.low}
                        </td>
                        <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              void loadReportDetail(item.id);
                              setActiveTab('results');
                            }}
                            className="px-2.5 py-1 border border-slate-300 rounded text-slate-700 hover:bg-slate-50 cursor-pointer"
                          >
                            Відкрити
                          </button>
                          <a
                            href={`/api/system/audits/${encodeURIComponent(item.id)}/download`}
                            download={`creator-os-audit-${item.id}.txt`}
                            className="inline-block px-2.5 py-1 border border-slate-300 rounded text-slate-700 hover:bg-slate-50"
                          >
                            .txt
                          </a>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: MODULE REGISTRY, TASKS & OBSERVABILITY */}
      {activeTab === 'infra' && (
        <div className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200">
              <h2 className="text-base font-semibold text-slate-900">
                Module Registry та версіонування контрактів
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Модуль</th>
                    <th className="px-4 py-2.5 font-medium">Вхідні артефакти</th>
                    <th className="px-4 py-2.5 font-medium">Вихідний контракт</th>
                    <th className="px-4 py-2.5 font-medium">Залежності</th>
                    <th className="px-4 py-2.5 font-medium">Стан реалізації</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {PIPELINE_ORDER.map((id) => {
                    const c = data.contracts[id];
                    return (
                      <tr key={id}>
                        <td className="px-4 py-3 font-medium text-slate-900">
                          {c.name} <span className="font-mono text-slate-400">v{c.version}</span>
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-600">
                          {c.inputArtifacts.length ? c.inputArtifacts.join(', ') : 'none'}
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-800">{c.outputArtifact}</td>
                        <td className="px-4 py-3 text-slate-600">
                          {c.dependencies.length ? c.dependencies.join(', ') : '—'}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={
                              c.implementationState === 'Fully Implemented'
                                ? 'text-emerald-700 font-medium'
                                : 'text-amber-700 font-medium'
                            }
                          >
                            {c.implementationState}
                          </span>
                          {c.limitationNote && (
                            <div className="text-[11px] text-slate-500 mt-0.5 max-w-xs">
                              {c.limitationNote}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">
                  Task & Job Manager ({data.jobs.length})
                </h2>
                <span className="text-[11px] text-slate-500">Single-process Node.js worker</span>
              </div>
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-600">
                Примітка інфраструктури: у середовищі Cloud IDE фонові задачі виконуються в межах процесу Node.js і зберігаються на диск. Після перезапуску сервера задачі зі збереженим payload отримують статус <code>recoverable</code>, а історичні записи без payload — <code>interrupted (non-resumable)</code>.
              </div>
              <div className="space-y-2 max-h-72 overflow-y-auto">
                {data.jobs.length === 0 ? (
                  <p className="text-xs text-slate-500">Черга завдань порожня.</p>
                ) : (
                  data.jobs.map((job) => (
                    <div key={job.id} className="p-3 border border-slate-200 rounded-lg text-xs space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">{job.operation}</span>
                        <span
                          className={`px-2 py-0.5 rounded font-mono text-[11px] tabular-nums ${
                            job.status === 'completed'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : job.status === 'recoverable' || job.status === 'paused'
                                ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                : job.status === 'interrupted' || job.status === 'failed'
                                  ? 'bg-red-50 text-red-700 border border-red-200'
                                  : 'bg-slate-100 text-slate-700 border border-slate-200'
                          }`}
                        >
                          {job.status} · {job.progress}%
                          {job.retryCount ? ` · retry #${job.retryCount}` : ''}
                        </span>
                      </div>
                      <div className="text-slate-500">
                        Модуль: {job.moduleId} · {job.resultSummary || job.failureReason || job.errorMessage || ''}
                        {job.checkpoints && job.checkpoints.length > 0 && (
                          <span className="ml-2 font-mono text-slate-600">
                            · checkpoints: {job.checkpoints.length}
                          </span>
                        )}
                        {job.nextRetryAt && (
                          <span className="ml-2 font-mono text-amber-700">
                            nextRetry: {new Date(job.nextRetryAt).toLocaleTimeString('uk-UA')}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-3 pt-0.5">
                        {(job.status === 'running' || job.status === 'queued') && (
                          <button
                            type="button"
                            onClick={() => void pauseJob(job.id)}
                            className="inline-flex items-center gap-1 text-amber-700 hover:underline cursor-pointer"
                          >
                            <Pause className="w-3 h-3" /> {t('pause_job')}
                          </button>
                        )}
                        {job.resumable !== false &&
                          (job.status === 'paused' ||
                            job.status === 'recoverable' ||
                            job.status === 'interrupted' ||
                            job.status === 'failed') && (
                            <button
                              type="button"
                              onClick={() => void resumeJob(job.id)}
                              className="inline-flex items-center gap-1 text-emerald-700 hover:underline cursor-pointer"
                            >
                              <Play className="w-3 h-3" /> {t('resume_job')}
                            </button>
                          )}
                        {job.resumable === false && (job.status === 'interrupted' || job.status === 'failed') && (
                          <span className="text-[11px] text-slate-500">
                            Історичний запис без збереженого payload — перезапустіть у модулі
                          </span>
                        )}
                        {(job.status === 'running' ||
                          job.status === 'queued' ||
                          job.status === 'paused' ||
                          job.status === 'recoverable' ||
                          job.status === 'interrupted') && (
                          <button
                            type="button"
                            onClick={() => void cancelJob(job.id)}
                            className="inline-flex items-center gap-1 text-red-600 hover:underline cursor-pointer"
                          >
                            <XCircle className="w-3 h-3" /> {t('cancel_job')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Logging & Observability / Event Bus
              </h2>
              <div className="space-y-2 max-h-72 overflow-y-auto">
                {data.logs.map((log) => (
                  <div key={log.id} className="p-2.5 border border-slate-100 bg-slate-50 rounded text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`font-semibold ${
                          log.level === 'error'
                            ? 'text-red-700'
                            : log.level === 'warn'
                              ? 'text-amber-700'
                              : 'text-slate-800'
                        }`}
                      >
                        [{log.level.toUpperCase()}] {log.moduleId} / {log.component}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                        {new Date(log.timestamp).toLocaleTimeString('uk-UA')}
                      </span>
                    </div>
                    <div className="text-slate-700 mt-1">{log.message}</div>
                    {log.category && (
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        Категорія: {log.category} · Відновлюваність: {log.recoverable ? 'Так' : 'Ні'}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
