import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Download, KeyRound, Loader2, RefreshCw, UploadCloud } from 'lucide-react';
import {
  AuditReportPayload,
  MetadataArtifactPayload,
  ProducerArtifactPayload,
  ProjectRecord,
  PublicationPayload,
  SubtitleArtifactPayload,
  ThumbnailArtifactPayload,
} from '../../shared/contracts';
import { extractErrorMessageFromSafeJson, readJsonResponseSafely } from '../../shared/httpResponse';
import { useCreator, YoutubeStatusClient } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

export const YouTubePublisherModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const {
    getApprovedPayload,
    getActivePayload,
    saveModuleVersion,
    youtubeAccessToken,
    setYoutubeAccessToken,
    checkYoutubeStatus,
    notify,
  } = useCreator();

  const stage = project.stages.youtube_publisher;
  const producer = getApprovedPayload<ProducerArtifactPayload>(project.id, 'ai_producer');
  const thumbnail = getApprovedPayload<ThumbnailArtifactPayload>(project.id, 'thumbnail_studio');
  const metadata = getApprovedPayload<MetadataArtifactPayload>(project.id, 'metadata_studio');
  const subtitles = getApprovedPayload<SubtitleArtifactPayload>(project.id, 'subtitle_studio');
  const audit = getApprovedPayload<AuditReportPayload>(project.id, 'youtube_auditor');
  const existingPub = getActivePayload<PublicationPayload>(project.id, 'youtube_publisher');

  const [tokenInput, setTokenInput] = useState('');
  const [channels, setChannels] = useState<Array<{ id: string; title: string }>>([]);
  const [selectedChannelId, setSelectedChannelId] = useState(existingPub?.channelId || '');
  const [privacyStatus, setPrivacyStatus] = useState<'private' | 'unlisted' | 'public'>(
    existingPub?.privacyStatus || 'private'
  );
  const [scheduledAt, setScheduledAt] = useState(existingPub?.scheduledAt || '');
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pubResult, setPubResult] = useState<PublicationPayload | null>(existingPub || null);
  const [ytStatus, setYtStatus] = useState<YoutubeStatusClient | null>(null);

  const refreshYtStatus = useCallback(
    async (tokenOverride?: string | null) => {
      try {
        const status = await checkYoutubeStatus(tokenOverride);
        setYtStatus(status);
        if (status.state === 'connected' && status.channels) {
          const mapped = status.channels.map((c: any) => ({
            id: c.id,
            title: c.snippet?.title || c.id,
          }));
          setChannels(mapped);
          if (mapped[0] && !selectedChannelId) setSelectedChannelId(mapped[0].id);
        }
      } catch {
        // Non-blocking status check
      }
    },
    [checkYoutubeStatus, selectedChannelId]
  );

  useEffect(() => {
    setSelectedChannelId(existingPub?.channelId || '');
    setPrivacyStatus(existingPub?.privacyStatus || 'private');
    setScheduledAt(existingPub?.scheduledAt || '');
    setPubResult(existingPub || null);
    setShowConfirmModal(false);
  }, [existingPub, project.id]);

  useEffect(() => {
    void refreshYtStatus();
  }, [refreshYtStatus]);

  const connectToken = async () => {
    if (!tokenInput.trim()) return;
    setBusy(true);
    try {
      const status = await checkYoutubeStatus(tokenInput.trim());
      setYtStatus(status);
      if (status.state !== 'connected') {
        throw new Error(status.error || 'Недійсний токен YouTube');
      }
      setYoutubeAccessToken(tokenInput.trim());
      const mapped = (status.channels || []).map((c: any) => ({
        id: c.id,
        title: c.snippet?.title || c.id,
      }));
      setChannels(mapped);
      if (mapped[0]) setSelectedChannelId(mapped[0].id);
      setTokenInput('');
      notify('success', `Підключено канал YouTube (${mapped[0]?.title || 'OK'})`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка авторизації YouTube');
    } finally {
      setBusy(false);
    }
  };

  const executeRealPublish = async () => {
    setShowConfirmModal(false);
    if (!youtubeAccessToken) {
      notify('error', 'Відсутній активний OAuth токен YouTube.');
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/youtube/publish', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${youtubeAccessToken}`,
        },
        body: JSON.stringify({
          projectId: project.id,
          confirmedByUser: true,
          privacyStatus,
          scheduledAt: scheduledAt || undefined,
        }),
      });
      const parsed = await readJsonResponseSafely<{
        youtubeVideoId?: string;
        youtubeUrl?: string;
        publishedAt?: string;
        error?: string;
      }>(res);
      if (!parsed.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка завантаження на YouTube'));
      }
      const json = parsed.data;

      const record: PublicationPayload = {
        channelId: selectedChannelId,
        channelTitle: channels.find((c) => c.id === selectedChannelId)?.title,
        privacyStatus,
        scheduledAt: scheduledAt || undefined,
        status: 'published',
        youtubeVideoId: json.youtubeVideoId,
        youtubeUrl: json.youtubeUrl,
        publishedAt: json.publishedAt,
      };
      setPubResult(record);
      await saveModuleVersion({
        projectId: project.id,
        moduleId: 'youtube_publisher',
        type: 'publication_record',
        label: `Опубліковано ${json.youtubeVideoId}`,
        payload: record,
        approve: true,
      });
      notify('success', `Відео реально опубліковано на YouTube: ${json.youtubeUrl}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Публікація не виконана');
    } finally {
      setBusy(false);
    }
  };

  const activeTitle =
    metadata?.variants.find((v) => v.id === metadata.activeVariantId)?.title || project.title;

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="youtube_publisher"
        title="09. YouTube Publisher"
        subtitle="Офіційна публікація через YouTube Data API v3 (лише за явним підтвердженням) або експорт готового реліз-пакету."
        currentMode={stage.mode}
        onSaveCandidate={() =>
          void saveModuleVersion({
            projectId: project.id,
            moduleId: 'youtube_publisher',
            type: 'publication_record',
            label: pubResult?.youtubeVideoId ? `Опубліковано ${pubResult.youtubeVideoId}` : 'Підготовка релізу',
            payload: pubResult || { privacyStatus, status: 'not_published' },
            approve: false,
          })
        }
        onApprove={() =>
          pubResult?.status === 'published' &&
          void saveModuleVersion({
            projectId: project.id,
            moduleId: 'youtube_publisher',
            type: 'publication_record',
            label: `YouTube ${pubResult.youtubeVideoId}`,
            payload: pubResult,
            approve: true,
          })
        }
        disableApprove={pubResult?.status !== 'published'}
      />

      <div className="max-w-7xl mx-auto p-6 space-y-6">
        {/* Live YouTube OAuth Status Card */}
        <div
          data-testid="youtube-status-banner"
          className={`border rounded-lg p-4 flex flex-wrap items-start justify-between gap-3 text-xs ${
            ytStatus?.state === 'connected'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : ytStatus?.state === 'expired' || ytStatus?.state === 'error'
                ? 'bg-red-50 border-red-200 text-red-900'
                : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          <div className="flex items-start gap-3">
            {ytStatus?.state === 'connected' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1">
              <div className="font-semibold">
                Статус зовнішньої залежності YouTube Data API v3:{' '}
                <span className="font-mono uppercase">
                  {ytStatus?.expired
                    ? 'EXPIRED (401)'
                    : ytStatus?.permissionDenied
                      ? 'PERMISSION DENIED (403)'
                      : ytStatus?.state || 'checking'}
                </span>
              </div>
              {ytStatus?.error ? (
                <p>
                  {ytStatus.error}
                  {ytStatus.permissionDenied
                    ? ' Перевірте скоупи youtube.upload / youtube.readonly та права каналу.'
                    : ytStatus.expired
                      ? ' Термін дії OAuth токена вичерпано — підключіть новий токен або використайте експорт реліз-пакету.'
                      : ''}
                </p>
              ) : ytStatus?.state === 'connected' ? (
                <p>
                  OAuth сесія дійсна. Каналів знайдено: {channels.length}. Публікація можлива лише після явного підтвердження.
                </p>
              ) : (
                <p>
                  У поточному середовищі браузера не налаштований автоматичний Google Cloud OAuth токен для скоупів{' '}
                  <code>youtube.upload</code>. Система <strong>ніколи не імітує</strong> успішну публікацію. Ви можете підключити реальний OAuth Access Token (лише в RAM) або завантажити повний реліз-пакет.
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void refreshYtStatus()}
            className="inline-flex items-center gap-1 px-2.5 py-1 border border-current/30 rounded hover:bg-black/5 cursor-pointer shrink-0"
          >
            <RefreshCw className="w-3 h-3" /> Перевірити статус
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          {/* OAuth Connection & Publish Settings */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h3 className="text-sm font-semibold text-slate-900">Підключення YouTube-каналу (OAuth Bearer)</h3>

            {!youtubeAccessToken ? (
              <div className="space-y-2">
                <label className="block text-xs text-slate-600" htmlFor="yt-token-input">
                  OAuth 2.0 Access Token (із правами youtube.upload & youtube.readonly)
                </label>
                <div className="flex gap-2">
                  <input
                    id="yt-token-input"
                    type="password"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder="ya29...."
                    className="flex-1 px-3 py-2 text-xs border border-slate-300 rounded-lg font-mono"
                  />
                  <button
                    type="button"
                    disabled={busy || !tokenInput.trim()}
                    onClick={() => void connectToken()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                  >
                    <KeyRound className="w-3.5 h-3.5" /> Підключити
                  </button>
                </div>
              </div>
            ) : (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg flex items-center justify-between text-xs text-emerald-900">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <CheckCircle2 className="w-4 h-4" /> Канал підключено ({channels.find((c) => c.id === selectedChannelId)?.title || 'OAuth Active'})
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setYoutubeAccessToken(null);
                    setChannels([]);
                    void refreshYtStatus(null);
                  }}
                  className="text-red-700 hover:underline cursor-pointer"
                >
                  Відключити
                </button>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-slate-700 font-medium mb-1">Приватність</label>
                <select
                  value={privacyStatus}
                  onChange={(e) => setPrivacyStatus(e.target.value as 'private' | 'unlisted' | 'public')}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="private">Private (Приватне)</option>
                  <option value="unlisted">Unlisted (За посиланням)</option>
                  <option value="public">Public (Публічне)</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-700 font-medium mb-1">Запланована публікація</label>
                <input
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-lg"
                />
              </div>
            </div>

            <button
              type="button"
              disabled={busy || !youtubeAccessToken || !producer?.renderedVideoUrl || audit?.summary.failed !== 0}
              onClick={() => setShowConfirmModal(true)}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] disabled:opacity-40 cursor-pointer"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <UploadCloud className="w-4 h-4" />}
              Опублікувати на YouTube
            </button>

            {pubResult?.youtubeUrl && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-900">
                Відео опубліковано:{' '}
                <a href={pubResult.youtubeUrl} target="_blank" rel="noreferrer" className="underline font-semibold">
                  {pubResult.youtubeUrl}
                </a>
              </div>
            )}
          </div>

          {/* Ready Release Package Summary & Download */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h3 className="text-sm font-semibold text-slate-900">Готовий реліз-пакет для завантаження</h3>
            <div className="space-y-2 text-xs">
              <div className="flex justify-between py-1.5 border-b border-slate-100">
                <span className="text-slate-600">Назва відео</span>
                <span className="font-medium text-slate-900 truncate max-w-[240px]">{activeTitle}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-slate-100">
                <span className="text-slate-600">Відеофайл</span>
                <span>
                  {producer?.renderedVideoUrl ? (
                    <a href={producer.renderedVideoUrl} download className="text-[#C81E1E] hover:underline font-medium">
                      Завантажити відео
                    </a>
                  ) : (
                    'Відсутній'
                  )}
                </span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-slate-100">
                <span className="text-slate-600">Обкладинка (PNG)</span>
                <span>
                  {thumbnail?.mediaUrl ? (
                    <a href={thumbnail.mediaUrl} download className="text-[#C81E1E] hover:underline font-medium">
                      Завантажити PNG
                    </a>
                  ) : (
                    'Відсутня'
                  )}
                </span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-slate-100">
                <span className="text-slate-600">Субтитри</span>
                <span>{subtitles?.enabled ? `${subtitles.cues.length} реплік` : 'Пропущено'}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-slate-100">
                <span className="text-slate-600">Статус YouTube Auditor</span>
                <span className="font-medium">{audit?.overallStatus || 'Не перевірено'}</span>
              </div>
            </div>

            <a
              href={`/api/projects/${project.id}/release-manifest`}
              download={`creator-os-release-${project.id}.json`}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-300 rounded-lg hover:bg-slate-200"
            >
              <Download className="w-4 h-4" />
              Експортувати маніфест метаданих і релізу (JSON)
            </a>
          </div>
        </div>
      </div>

      {/* Mandatory User Confirmation Dialog */}
      {showConfirmModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div role="dialog" aria-modal="true" className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 shadow-xl">
            <h3 className="text-base font-bold text-slate-900">Підтвердити публікацію на YouTube?</h3>
            <p className="text-sm text-slate-600 mt-2">
              Відео «{activeTitle}» буде завантажено через офіційний YouTube Data API v3 зі статусом приватності{' '}
              <strong>{privacyStatus}</strong>.
            </p>
            <div className="flex justify-end gap-2 mt-5">
              <button
                type="button"
                onClick={() => setShowConfirmModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg cursor-pointer"
              >
                Скасувати
              </button>
              <button
                type="button"
                onClick={() => void executeRealPublish()}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] cursor-pointer"
              >
                Підтвердити публікацію
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
