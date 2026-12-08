import React, { useEffect, useState } from 'react';
import { BarChart3, Loader2, Lock, Sparkles } from 'lucide-react';
import { ProjectRecord } from '../../shared/contracts';
import { extractErrorMessageFromSafeJson, readJsonResponseSafely } from '../../shared/httpResponse';
import { useCreator, YoutubeStatusClient } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

interface ChannelMetricSnapshot {
  channelTitle: string;
  subscriberCount: string;
  viewCount: string;
  videoCount: string;
  fetchedAt: string;
}

export const ChannelAnalyticsModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { youtubeAccessToken, checkYoutubeStatus, saveModuleVersion, notify, t } = useCreator();
  const stage = project.stages.channel_analytics;

  const [snapshot, setSnapshot] = useState<ChannelMetricSnapshot | null>(null);
  const [aiRecommendations, setAiRecommendations] = useState<string[]>([]);
  const [aiAttribution, setAiAttribution] = useState<{
    providerId?: string;
    modelId?: string;
    modelUsed?: string;
    modelVersion?: string;
    fallbackUsed?: boolean;
    fallbackReason?: string;
  }>({});
  const [ytStatus, setYtStatus] = useState<YoutubeStatusClient | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSnapshot(null);
    setAiRecommendations([]);
    setAiAttribution({});
  }, [project.id]);

  useEffect(() => {
    void (async () => {
      try {
        setYtStatus(await checkYoutubeStatus());
      } catch {
        // Non-blocking
      }
    })();
  }, [checkYoutubeStatus, youtubeAccessToken]);

  const fetchRealChannelStats = async () => {
    if (!youtubeAccessToken) {
      notify('info', 'Підключіть Google OAuth токен у YouTube Publisher для отримання реальної статистики.');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/youtube/channels', {
        headers: { Authorization: `Bearer ${youtubeAccessToken}` },
      });
      const parsed = await readJsonResponseSafely<{
        channels?: Array<{
          id: string;
          snippet?: { title?: string };
          statistics?: { subscriberCount?: string; viewCount?: string; videoCount?: string };
        }>;
        error?: string;
      }>(res);
      if (!parsed.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка отримання аналітики'));
      }
      const ch = parsed.data.channels?.[0];
      if (!ch) throw new Error('Канали не знайдені у цьому акаунті.');
      setSnapshot({
        channelTitle: ch.snippet?.title || ch.id,
        subscriberCount: ch.statistics?.subscriberCount ?? '0',
        viewCount: ch.statistics?.viewCount ?? '0',
        videoCount: ch.statistics?.videoCount ?? '0',
        fetchedAt: new Date().toISOString(),
      });
      notify('success', 'Отримано реальну статистику каналу через YouTube API.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка отримання аналітики');
    } finally {
      setBusy(false);
    }
  };

  const runAiInsights = async () => {
    if (!snapshot) return;
    setBusy(true);
    try {
      const summary = `Канал: ${snapshot.channelTitle}, Підписники: ${snapshot.subscriberCount}, Перегляди: ${snapshot.viewCount}, Відео: ${snapshot.videoCount}`;
      const res = await fetch('/api/youtube/analytics-insights', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          channelStatsSummary: summary,
          language: project.settings.defaultLanguage,
        }),
      });
      const parsed = await readJsonResponseSafely<{
        recommendations?: string[];
        providerId?: string;
        modelId?: string;
        modelUsed?: string;
        modelVersion?: string;
        fallbackUsed?: boolean;
        fallbackReason?: string;
        error?: string;
        retryAfterSec?: number;
      }>(res);
      if (!parsed.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка AI-аналізу'));
      }
      const json = parsed.data;
      setAiRecommendations(json.recommendations || []);
      setAiAttribution({
        providerId: json.providerId,
        modelId: json.modelId,
        modelUsed: json.modelUsed,
        modelVersion: json.modelVersion,
        fallbackUsed: Boolean(json.fallbackUsed),
        fallbackReason: json.fallbackReason,
      });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка AI-аналізу');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="channel_analytics"
        title="10. Channel Analytics"
        subtitle={t('analytics_subtitle')}
        currentMode={stage.mode}
        optional
        onSaveCandidate={() =>
          void saveModuleVersion({
            projectId: project.id,
            moduleId: 'channel_analytics',
            type: 'analytics_report',
            label: snapshot ? `Звіт ${snapshot.channelTitle}` : 'Порожній звіт',
            payload: { snapshot, aiRecommendations },
            approve: false,
            ...aiAttribution,
            operation: 'analytics_insights',
            generationParams: { hasSnapshot: Boolean(snapshot) },
          })
        }
        onApprove={() =>
          void saveModuleVersion({
            projectId: project.id,
            moduleId: 'channel_analytics',
            type: 'analytics_report',
            label: snapshot ? `Звіт ${snapshot.channelTitle}` : 'Затверджено',
            payload: { snapshot, aiRecommendations },
            approve: true,
            ...aiAttribution,
            operation: 'analytics_insights',
            generationParams: { hasSnapshot: Boolean(snapshot) },
          })
        }
        disableApprove={!snapshot}
      />

      <div className="max-w-7xl mx-auto p-6 space-y-6">
        {!youtubeAccessToken || ytStatus?.state === 'expired' || ytStatus?.state === 'error' ? (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-center space-y-3">
            <Lock className="w-8 h-8 text-slate-400 mx-auto" />
            <h3 className="text-base font-semibold text-slate-900">
              {ytStatus?.state === 'expired' ? t('analytics_expired_title') : t('analytics_waiting_title')}
            </h3>
            <p className="text-sm text-slate-600 max-w-xl mx-auto">
              {ytStatus?.error ? (
                <span>{ytStatus.error}</span>
              ) : (
                <>
                  Відповідно до правил платформи, Creator OS <strong>не генерує вигадані графіки переглядів, CTR чи утримання аудиторії</strong>.
                  Отримання реальної статистики залежить від зовнішнього YouTube Data API v3 (OAuth 2.0 та квот Google), а інтерпретація зведених даних може виконуватися локальними або опціональними безкоштовними AI-моделями.
                </>
              )}
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            <div className="bg-white border border-slate-200 rounded-lg p-5 flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-900">Фактичні показники YouTube Data API</div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void fetchRealChannelStats()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
              >
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <BarChart3 className="w-4 h-4" />}
                {t('analytics_refresh_btn')}
              </button>
            </div>

            {snapshot && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="bg-white border border-slate-200 rounded-lg p-4">
                    <div className="text-xs text-slate-500">Загальні перегляди (підтверджено API)</div>
                    <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
                      {Number(snapshot.viewCount).toLocaleString('uk-UA')}
                    </div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-4">
                    <div className="text-xs text-slate-500">Підписники каналу</div>
                    <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
                      {Number(snapshot.subscriberCount).toLocaleString('uk-UA')}
                    </div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-4">
                    <div className="text-xs text-slate-500">Кількість відео</div>
                    <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
                      {Number(snapshot.videoCount).toLocaleString('uk-UA')}
                    </div>
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-semibold text-slate-900">{t('analytics_ai_title')}</h4>
                    {stage.mode !== 'manual' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runAiInsights()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" /> {t('analytics_ai_btn')}
                      </button>
                    )}
                  </div>
                  {aiAttribution.modelUsed && (
                    <div className="text-[11px] font-mono text-emerald-700">
                      Інтерпретація виконана моделлю: {aiAttribution.modelUsed} ({aiAttribution.modelVersion || 'zero-cost'})
                    </div>
                  )}
                  {aiRecommendations.length > 0 && (
                    <ul className="space-y-1.5 text-xs text-slate-700">
                      {aiRecommendations.map((rec, i) => (
                        <li key={i}>• {rec}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
