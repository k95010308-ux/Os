import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  HelpCircle,
  Loader2,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { AuditCheckStatus, AuditReportPayload, ProjectRecord } from '../../shared/contracts';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from '../../shared/httpResponse';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

export const YouTubeAuditorModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { getActivePayload, saveModuleVersion, setActiveModuleId, notify, t } = useCreator();
  const stage = project.stages.youtube_auditor;
  const existing = getActivePayload<AuditReportPayload>(project.id, 'youtube_auditor');

  const [report, setReport] = useState<AuditReportPayload | null>(existing || null);
  const [busy, setBusy] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  useEffect(() => {
    setReport(existing || null);
    setErrorBanner(null);
  }, [existing, project.id]);

  const runAudit = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/modules/youtube-auditor/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id }),
      });
      const parsed = await readJsonResponseSafely<{ report?: AuditReportPayload; error?: string }>(res);
      if (!res.ok || !parsed.data?.report) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка аудиту'));
      }
      setReport(parsed.data.report);
      notify('info', `Технічний аудит завершено: ${parsed.data.report.overallStatus}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка перевірки');
    } finally {
      setBusy(false);
    }
  };

  const renderStatusIcon = (st: AuditCheckStatus) => {
    if (st === 'Passed') return <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />;
    if (st === 'Warning') return <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />;
    if (st === 'Failed') return <XCircle className="w-4 h-4 text-red-700 shrink-0" />;
    return <HelpCircle className="w-4 h-4 text-slate-400 shrink-0" />;
  };

  const handleSaveOrApprove = async (approve: boolean) => {
    if (!report) return;
    setErrorBanner(null);
    const res = await saveModuleVersion({
      projectId: project.id,
      moduleId: 'youtube_auditor',
      type: 'audit_report',
      label: `Аудит · ${report.overallStatus}`,
      payload: report,
      approve,
      providerId: 'local_media',
      modelId: 'local-ffmpeg-engine',
      modelUsed: 'FFprobe / Filesystem / Contract Auditor',
      modelVersion: '1.0',
      operation: 'material_audit',
      generationParams: { checkCount: report.checks.length, overallStatus: report.overallStatus },
    });
    if (!res.ok) {
      setErrorBanner(res.validation?.errors?.join(' ') || res.error || 'Помилка збереження аудиту');
    }
  };

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="youtube_auditor"
        title="08. YouTube Auditor"
        subtitle={t('yt_audit_subtitle')}
        currentMode={stage.mode}
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableSave={!report}
        disableApprove={!report || report.summary.failed > 0}
      />

      <div className="max-w-7xl mx-auto p-6 space-y-6">
        {errorBanner && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">{errorBanner}</div>
        )}
        <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">{t('yt_audit_card_title')}</h3>
            <p className="text-xs text-slate-500 mt-0.5">{t('yt_audit_card_desc')}</p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runAudit()}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
            {t('yt_audit_run_btn')}
          </button>
        </div>

        {report && (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs text-slate-500">Passed</div>
                <div className="text-2xl font-bold text-emerald-700 tabular-nums mt-1">{report.summary.passed}</div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs text-slate-500">Warning</div>
                <div className="text-2xl font-bold text-amber-700 tabular-nums mt-1">{report.summary.warning}</div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs text-slate-500">Failed (Блокує)</div>
                <div className="text-2xl font-bold text-red-700 tabular-nums mt-1">{report.summary.failed}</div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs text-slate-500">Not Applicable</div>
                <div className="text-2xl font-bold text-slate-600 tabular-nums mt-1">{report.summary.notApplicable}</div>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-200">
              {report.checks.map((chk) => (
                <div key={chk.id} className="p-4 flex flex-wrap items-start justify-between gap-4">
                  <div className="flex items-start gap-3 max-w-3xl">
                    <div className="mt-0.5">{renderStatusIcon(chk.status)}</div>
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900">{chk.title}</span>
                        <span className="text-xs font-mono text-slate-500">
                          [{chk.status} · метод: {chk.verifiedBy}]
                        </span>
                      </div>
                      <p className="text-xs text-slate-700">{chk.description}</p>
                      {chk.cause && <p className="text-xs text-red-700">Причина: {chk.cause}</p>}
                      {chk.recommendation && (
                        <p className="text-xs text-slate-600">Рекомендація: {chk.recommendation}</p>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col items-end gap-2">
                    {chk.measuredValue && (
                      <span className="text-xs font-mono text-slate-600 tabular-nums">{chk.measuredValue}</span>
                    )}
                    {chk.targetModule && (chk.status === 'Failed' || chk.status === 'Warning') && (
                      <button
                        type="button"
                        onClick={() => setActiveModuleId(chk.targetModule!)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#C81E1E] hover:underline cursor-pointer"
                      >
                        {t('yt_audit_fix_btn')} <ArrowRight className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
