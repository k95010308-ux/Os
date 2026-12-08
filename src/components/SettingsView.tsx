import React, { useState } from 'react';
import {
  Archive,
  Download,
  HardDrive,
  Loader2,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { StorageRecoveryScanReport } from '../shared/contracts';
import { extractErrorMessageFromSafeJson, readJsonResponseSafely } from '../shared/httpResponse';
import { MediaStorageScanReportClient, useCreator } from '../context/CreatorContext';

export const SettingsView: React.FC = () => {
  const {
    data,
    updateGlobalSettings,
    refresh,
    notify,
    scanStorageCleanup,
    executeStorageCleanup,
    scanStorageRecovery,
    createStorageBackup,
    restoreStorageBackup,
    setSection,
    setActiveModuleId,
    t,
  } = useCreator();

  const [scanReport, setScanReport] = useState<MediaStorageScanReportClient | null>(null);
  const [scanning, setScanning] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [recoveryReport, setRecoveryReport] = useState<StorageRecoveryScanReport | null>(null);
  const [scanningRecovery, setScanningRecovery] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  if (!data) return null;

  const { settings } = data;

  const handleRestore = async (file: File) => {
    try {
      const text = await file.text();
      const parsedFile = JSON.parse(text);
      const res = await fetch('/api/backup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsedFile),
      });
      const parsedRes = await readJsonResponseSafely<{ restored?: boolean; error?: string }>(res);
      if (!res.ok || !parsedRes.data?.restored) {
        throw new Error(extractErrorMessageFromSafeJson(parsedRes, 'Помилка відновлення резервної копії'));
      }
      await refresh();
      notify('success', 'Дані Creator OS відновлено з резервної копії.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Некоректний файл');
    }
  };

  const handleScanStorage = async () => {
    setScanning(true);
    setConfirmDelete(false);
    try {
      const report = await scanStorageCleanup();
      setScanReport(report);
      setSelectedFiles(
        report.unreferencedFiles
          .filter((f) => f.category === 'temp_artifact')
          .map((f) => f.filename)
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка сканування сховища');
    } finally {
      setScanning(false);
    }
  };

  const handleRecoveryScan = async () => {
    setScanningRecovery(true);
    try {
      const rep = await scanStorageRecovery(false);
      setRecoveryReport(rep);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка перевірки цілісності сховища');
    } finally {
      setScanningRecovery(false);
    }
  };

  const handleCreateServerBackup = async () => {
    setBackingUp(true);
    try {
      await createStorageBackup('manual_ui');
      const rep = await scanStorageRecovery(true);
      setRecoveryReport(rep);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка створення копії');
    } finally {
      setBackingUp(false);
    }
  };

  const handleRestoreServerBackup = async (backupId: string) => {
    setRestoringId(backupId);
    try {
      await restoreStorageBackup(backupId);
      const rep = await scanStorageRecovery(true);
      setRecoveryReport(rep);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка відновлення');
    } finally {
      setRestoringId(null);
    }
  };

  const toggleFile = (filename: string) => {
    setSelectedFiles((prev) =>
      prev.includes(filename) ? prev.filter((f) => f !== filename) : [...prev, filename]
    );
  };

  const handleExecuteCleanup = async () => {
    if (!confirmDelete || selectedFiles.length === 0) return;
    setDeleting(true);
    try {
      await executeStorageCleanup(selectedFiles);
      const updated = await scanStorageCleanup();
      setScanReport(updated);
      setSelectedFiles([]);
      setConfirmDelete(false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка видалення файлів');
    } finally {
      setDeleting(false);
    }
  };

  const selectedBytes =
    scanReport?.unreferencedFiles
      .filter((f) => selectedFiles.includes(f.filename))
      .reduce((sum, f) => sum + f.sizeBytes, 0) || 0;

  return (
    <div className="max-w-5xl mx-auto px-6 py-6 space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t('settings_title')}</h1>
        <p className="text-sm text-slate-500 mt-1">{t('settings_subtitle')}</p>
      </div>

      {/* General Settings (No default script language / genre per prior requirement) */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="set-ui-lang">
              {t('ui_language_label')}
            </label>
            <select
              id="set-ui-lang"
              value={settings.uiLanguage}
              onChange={(e) =>
                void updateGlobalSettings({ uiLanguage: e.target.value as 'uk' | 'en' })
              }
              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
            >
              <option value="uk">Українська</option>
              <option value="en">English</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="set-theme">
              {t('theme_label')}
            </label>
            <select
              id="set-theme"
              value={settings.theme || 'light'}
              onChange={(e) =>
                void updateGlobalSettings({ theme: e.target.value as 'light' | 'dark' })
              }
              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
            >
              <option value="light">{t('theme_light')}</option>
              <option value="dark">{t('theme_dark')}</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1" htmlFor="set-res">
              {t('default_export_label')}
            </label>
            <select
              id="set-res"
              value={settings.defaultResolution}
              onChange={(e) =>
                void updateGlobalSettings({
                  defaultResolution: e.target.value as '1280x720' | '1920x1080' | '1080x1920',
                })
              }
              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
            >
              <option value="1280x720">1280×720 (HD MP4)</option>
              <option value="1920x1080">1920×1080 (FullHD MP4)</option>
              <option value="1080x1920">1080×1920 (YouTube Shorts)</option>
            </select>
          </div>
        </div>

        <div className="pt-4 border-t border-slate-200 space-y-3">
          <h2 className="text-sm font-semibold text-slate-900">{t('storage_backup_title')}</h2>
          <p className="text-xs text-slate-600">
            {t('storage_label')}: {data.storageStats.fileCount} {t('files_unit')} (
            {(data.storageStats.totalBytes / (1024 * 1024)).toFixed(2)} MB).
          </p>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              disabled={backingUp}
              onClick={() => void handleCreateServerBackup()}
              data-testid="create-server-backup-btn"
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 cursor-pointer"
            >
              {backingUp ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Archive className="w-3.5 h-3.5" />}
              Створити серверну копію (DB + Media)
            </button>
            <a
              href="/api/backup/export"
              download
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800"
            >
              <Download className="w-3.5 h-3.5" />
              {t('export_backup_btn')}
            </a>
            <label className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              {t('restore_backup_btn')}
              <input
                type="file"
                accept="application/json"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleRestore(f);
                }}
              />
            </label>
          </div>
        </div>
      </div>

      {/* Stage 1 (AUD-006): Storage Integrity & Recovery Diagnostics */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="w-5 h-5 text-slate-700 mt-0.5 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Цілісність медіасховища та відновлення (Storage Integrity & Recovery)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Перевіряє кожен запис бази даних проти фізичних файлів у data/media, заголовків PNG/WAV/FFprobe та резервних копій.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={scanningRecovery}
            onClick={() => void handleRecoveryScan()}
            data-testid="scan-storage-recovery-btn"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {scanningRecovery && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {scanningRecovery ? 'Перевірка цілісності...' : 'Сканувати цілісність БД і файлів'}
          </button>
        </div>

        {recoveryReport && (
          <div className="space-y-4 pt-2 border-t border-slate-100">
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-[11px] font-mono text-slate-700 space-y-1">
              <div>Configured dir: {recoveryReport.configuredMediaDir} · Resolved: {recoveryReport.resolvedMediaDir}</div>
              <div>
                DB path: {recoveryReport.dbPath} · Path check:{' '}
                <strong className={recoveryReport.pathConfigOk ? 'text-emerald-700' : 'text-red-700'}>
                  {recoveryReport.pathConfigOk ? 'OK (RW)' : recoveryReport.pathConfigIssue}
                </strong>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-slate-500">Усього записів БД</div>
                <div className="font-mono font-bold text-slate-900 text-base tabular-nums mt-0.5">
                  {recoveryReport.totalDbMediaRecords}
                </div>
              </div>
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg">
                <div className="text-emerald-800">Валідні на диску</div>
                <div className="font-mono font-bold text-emerald-900 text-base tabular-nums mt-0.5">
                  {recoveryReport.validFilesOnDisk}
                </div>
              </div>
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg">
                <div className="text-red-800">Відсутні файли</div>
                <div className="font-mono font-bold text-red-900 text-base tabular-nums mt-0.5">
                  {recoveryReport.missingFilesCount}
                </div>
              </div>
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <div className="text-amber-800">Можна перегенерувати</div>
                <div className="font-mono font-bold text-amber-900 text-base tabular-nums mt-0.5">
                  {recoveryReport.missingRegeneratableCount}
                </div>
              </div>
              <div className="p-3 bg-sky-50 border border-sky-200 rounded-lg">
                <div className="text-sky-800">Серверні бекапи</div>
                <div className="font-mono font-bold text-sky-900 text-base tabular-nums mt-0.5">
                  {recoveryReport.backups.length}
                </div>
              </div>
            </div>

            {recoveryReport.backups.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-800">Збережені серверні резервні копії:</div>
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-40 overflow-y-auto">
                  {recoveryReport.backups.map((b) => (
                    <div key={b.id} className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-mono font-medium text-slate-900 truncate">{b.id}</div>
                        <div className="text-[11px] text-slate-500">
                          {new Date(b.createdAt).toLocaleString('uk-UA')} · {b.projectCount} проєктів · {b.mediaFilesSnapshotted} медіа ({Math.round(b.dbSizeBytes / 1024)} KB DB)
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={restoringId === b.id}
                        onClick={() => void handleRestoreServerBackup(b.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-800 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                      >
                        {restoringId === b.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCcw className="w-3 h-3" />}
                        Відновити
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {recoveryReport.records.filter((r) => r.classification !== 'ok').length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-red-800">
                  Виявлені проблеми файлів ({recoveryReport.records.filter((r) => r.classification !== 'ok').length}):
                </div>
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-64 overflow-y-auto">
                  {recoveryReport.records
                    .filter((r) => r.classification !== 'ok')
                    .map((rec) => (
                      <div key={rec.mediaFileId} className="p-3 text-xs flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono font-semibold text-slate-900">{rec.filename}</span>
                            <span className="px-1.5 py-0.5 rounded bg-red-50 border border-red-200 text-red-800 font-mono text-[10px]">
                              {rec.classification}
                            </span>
                            <span className="text-slate-500">{rec.kind}</span>
                          </div>
                          <div className="text-[11px] text-slate-600">
                            Модулі: {rec.linkedModules.join(', ') || 'не прив’язано'}
                            {rec.sceneIndices.length > 0 ? ` · Сцени: ${rec.sceneIndices.join(', ')}` : ''}
                          </div>
                          <div className="text-[11px] text-amber-800">{rec.recommendedAction}</div>
                        </div>
                        {rec.linkedModules[0] && (
                          <button
                            type="button"
                            onClick={() => {
                              setActiveModuleId(rec.linkedModules[0]);
                              setSection('workspace');
                            }}
                            className="px-2.5 py-1 text-[11px] font-medium text-[#C81E1E] border border-red-200 rounded hover:bg-red-50 cursor-pointer shrink-0"
                          >
                            Відкрити {rec.linkedModules[0]}
                          </button>
                        )}
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Safe Media Storage Cleanup with Preview & Explicit Confirmation */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <HardDrive className="w-5 h-5 text-slate-700 mt-0.5 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">{t('cleanup_title')}</h2>
              <p className="text-xs text-slate-500 mt-0.5">{t('cleanup_subtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={scanning}
            onClick={() => void handleScanStorage()}
            data-testid="scan-storage-cleanup-btn"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {scanning && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {scanning ? t('cleanup_scanning') : t('cleanup_scan_btn')}
          </button>
        </div>

        {scanReport && (
          <div className="space-y-4 pt-2 border-t border-slate-100">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-slate-500">{t('cleanup_total_disk')}</div>
                <div className="font-mono font-bold text-slate-900 text-base tabular-nums mt-0.5">
                  {scanReport.totalDiskFiles} ({(scanReport.totalDiskBytes / 1024).toFixed(0)} KB)
                </div>
              </div>
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg">
                <div className="text-emerald-800">{t('cleanup_referenced')}</div>
                <div className="font-mono font-bold text-emerald-900 text-base tabular-nums mt-0.5">
                  {scanReport.referencedCount}
                </div>
              </div>
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <div className="text-amber-800">{t('cleanup_candidates')}</div>
                <div className="font-mono font-bold text-amber-900 text-base tabular-nums mt-0.5">
                  {scanReport.unreferencedFiles.length}
                </div>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <div className="text-slate-500">{t('cleanup_reclaimable')}</div>
                <div className="font-mono font-bold text-slate-900 text-base tabular-nums mt-0.5">
                  {(scanReport.reclaimableBytes / 1024).toFixed(1)} KB
                </div>
              </div>
            </div>

            {scanReport.missingDbFiles.length > 0 && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <strong>{t('cleanup_missing_db')}:</strong> {scanReport.missingDbFiles.length} записів (
                  {scanReport.missingDbFiles
                    .slice(0, 6)
                    .map((m) => m.filename)
                    .join(', ')}
                  {scanReport.missingDbFiles.length > 6 ? '…' : ''})
                </div>
              </div>
            )}

            {scanReport.unreferencedFiles.length === 0 ? (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                {t('cleanup_none')}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedFiles(
                        scanReport.unreferencedFiles
                          .filter((f) => f.category === 'temp_artifact')
                          .map((f) => f.filename)
                      )
                    }
                    className="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                  >
                    {t('cleanup_select_temp')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedFiles(scanReport.unreferencedFiles.map((f) => f.filename))}
                    className="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                  >
                    {t('cleanup_select_all')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedFiles([])}
                    className="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50 cursor-pointer"
                  >
                    {t('cleanup_clear_sel')}
                  </button>
                </div>

                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-60 overflow-y-auto">
                  {scanReport.unreferencedFiles.map((entry) => {
                    const checked = selectedFiles.includes(entry.filename);
                    return (
                      <label
                        key={entry.filename}
                        className="flex items-start gap-3 p-3 text-xs hover:bg-slate-50 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleFile(entry.filename)}
                          className="mt-0.5"
                        />
                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono font-semibold text-slate-900 truncate">
                              {entry.filename}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                entry.category === 'temp_artifact'
                                  ? 'bg-sky-50 border-sky-200 text-sky-800'
                                  : 'bg-amber-50 border-amber-200 text-amber-800'
                              }`}
                            >
                              {entry.category}
                            </span>
                            <span className="font-mono text-slate-500 tabular-nums">
                              {(entry.sizeBytes / 1024).toFixed(1)} KB
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">{entry.reason}</div>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <label className="flex items-start gap-2.5 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmDelete}
                    onChange={(e) => setConfirmDelete(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>{t('cleanup_confirm_label')}</span>
                </label>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={!confirmDelete || selectedFiles.length === 0 || deleting}
                    onClick={() => void handleExecuteCleanup()}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-40 cursor-pointer"
                  >
                    {deleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                    {t('cleanup_delete_btn')} ({selectedFiles.length} · {(selectedBytes / 1024).toFixed(1)} KB)
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
