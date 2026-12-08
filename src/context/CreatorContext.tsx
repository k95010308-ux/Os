import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  ArtifactRecord,
  ArtifactType,
  EventRecord,
  GlobalSettings,
  JobRecord,
  LogEntry,
  MediaFileRecord,
  ModuleContractDefinition,
  ModuleId,
  ModuleMode,
  ProjectRecord,
  ProviderModelInfo,
  ProviderRecord,
  SharedProjectContext,
  StorageBackupInfo,
  StorageRecoveryClassification,
  StorageRecoveryScanReport,
} from '../shared/contracts';
import { buildSharedProjectContext } from '../shared/projectContext';
import {
  extractErrorMessageFromSafeJson,
  readJsonResponseSafely,
} from '../shared/httpResponse';
import { TRANSLATIONS, UiLang } from '../i18n/translations';

export interface ToastNotice {
  id: string;
  kind: 'info' | 'success' | 'error';
  message: string;
}

export interface ProviderRuntimeStateClient {
  providerId: string;
  cooldownUntil?: string;
  lastError?: string;
  lastCheckedAt?: string;
  lastSuccessfulTestAt?: string;
  consecutive429s: number;
  activeCount: number;
  queuedCount: number;
}

export interface MediaCleanupEntryClient {
  filename: string;
  sizeBytes: number;
  modifiedAt: string;
  category: 'temp_artifact' | 'orphaned_historical';
  reason: string;
}

export interface MediaStorageScanReportClient {
  scannedAt: string;
  mediaRoot: string;
  totalDiskFiles: number;
  totalDiskBytes: number;
  referencedCount: number;
  missingDbFiles: Array<{ id: string; filename: string; projectId: string; kind: string }>;
  unreferencedFiles: MediaCleanupEntryClient[];
  reclaimableBytes: number;
}

export interface ClearLibraryDependencyRecordClient {
  entityType: 'media' | 'artifact';
  id: string;
  label: string;
  projectId?: string;
  projectTitle?: string;
  moduleId?: ModuleId;
  reason: string;
  blockingCategory: 'active_job' | 'unsafe_path' | 'approved_project_stage';
  overridable: boolean;
}

export interface ClearLibraryPreviewClient {
  scannedAt: string;
  includeProjectLinked: boolean;
  mediaRoot: string;
  storagePathValid: boolean;
  totalMediaFiles: number;
  totalArtifacts: number;
  totalProjects: number;
  deletableMediaFilesCount: number;
  deletableArtifactsCount: number;
  deletablePhysicalFilesCount: number;
  deletableBytes: number;
  projectLinkedBlockedCount: number;
  hardBlockedCount: number;
  blockedRecords: ClearLibraryDependencyRecordClient[];
  preservedSummary: string[];
}

export interface ClearLibraryExecutionResultClient {
  clearedAt: string;
  includeProjectLinked: boolean;
  deletedMediaCount: number;
  deletedArtifactsCount: number;
  deletedPhysicalFilesCount: number;
  freedBytes: number;
  resetProjectStagesCount: number;
  skippedRecords: ClearLibraryDependencyRecordClient[];
  failedDeletions: Array<{
    entityType: 'media' | 'physical_file';
    id: string;
    filename?: string;
    reason: string;
  }>;
  remainingMediaCount: number;
  remainingArtifactsCount: number;
  remainingPhysicalFilesCount: number;
  preservedProjectsCount: number;
  partialFailure: boolean;
  completeSuccess: boolean;
}

export interface SaveModuleVersionResult {
  ok: boolean;
  nextModule: ModuleId | null;
  error?: string;
  validation?: {
    valid: boolean;
    errors: string[];
    warnings: string[];
    missingItems: string[];
  };
  isRateLimit?: boolean;
  retryAfterSec?: number;
}

export interface YoutubeStatusClient {
  state: 'unconfigured' | 'connected' | 'expired' | 'error';
  statusCode?: number;
  expired?: boolean;
  permissionDenied?: boolean;
  error?: string;
  channels?: any[];
  requiredScopes?: string[];
}

export interface MediaDiskHealthEntry {
  existsOnDisk: boolean;
  sizeBytesOnDisk: number;
  integrityOk: boolean;
  integrityError?: string;
  classification: StorageRecoveryClassification;
}

interface BootstrapPayload {
  projects: ProjectRecord[];
  artifacts: ArtifactRecord[];
  mediaFiles: MediaFileRecord[];
  mediaHealthMap?: Record<string, MediaDiskHealthEntry>;
  jobs: JobRecord[];
  events: EventRecord[];
  logs: LogEntry[];
  settings: GlobalSettings;
  contracts: Record<ModuleId, ModuleContractDefinition>;
  pipelineOrder: ModuleId[];
  providers: ProviderRecord[];
  models: ProviderModelInfo[];
  providerRuntimeStates?: Record<string, ProviderRuntimeStateClient>;
  storageStats: { fileCount: number; totalBytes: number };
}

export type AppSection =
  | 'dashboard'
  | 'workspace'
  | 'library'
  | 'providers'
  | 'infrastructure'
  | 'settings';

interface CreatorContextValue {
  loading: boolean;
  data: BootstrapPayload | null;
  section: AppSection;
  setSection: (s: AppSection) => void;
  activeProjectId: string | null;
  activeProject: ProjectRecord | null;
  activeModuleId: ModuleId;
  setActiveModuleId: (m: ModuleId) => void;
  selectProject: (projectId: string, openWorkspace?: boolean) => Promise<void>;
  refresh: () => Promise<void>;
  t: (key: string) => string;
  lang: UiLang;
  toasts: ToastNotice[];
  notify: (kind: ToastNotice['kind'], message: string) => void;
  dismissToast: (id: string) => void;
  createProject: (input: {
    title: string;
    description: string;
    defaultLanguage: string;
    defaultGenre: string;
    aspectRatio: '16:9' | '9:16' | '1:1';
    targetDurationMin: number;
  }) => Promise<ProjectRecord | null>;
  updateProject: (id: string, patch: Record<string, unknown>) => Promise<void>;
  deleteProject: (id: string) => Promise<boolean>;
  switchModuleMode: (projectId: string, moduleId: ModuleId, mode: ModuleMode) => Promise<void>;
  skipModule: (projectId: string, moduleId: ModuleId) => Promise<void>;
  saveModuleVersion: <T>(params: {
    projectId: string;
    moduleId: ModuleId;
    type: ArtifactType;
    label: string;
    payload: T;
    notes?: string;
    approve?: boolean;
    replaceLatestCandidate?: boolean;
    providerId?: string;
    modelId?: string;
    modelUsed?: string;
    modelVersion?: string;
    operation?: string;
    generationParams?: Record<string, unknown>;
    taskId?: string;
    retryCount?: number;
    errorDetails?: string;
    fallbackUsed?: boolean;
    fallbackReason?: string;
  }) => Promise<SaveModuleVersionResult>;
  selectVersion: (
    projectId: string,
    moduleId: ModuleId,
    versionId: string,
    approve?: boolean
  ) => Promise<void>;
  uploadMediaFile: (
    projectId: string,
    kind: MediaFileRecord['kind'],
    file: File | Blob,
    filename: string,
    audioMeta?: { source?: string; licence?: string }
  ) => Promise<MediaFileRecord>;
  getArtifact: <T>(projectId: string, moduleId: ModuleId) => ArtifactRecord<T> | undefined;
  getApprovedPayload: <T>(projectId: string, moduleId: ModuleId) => T | undefined;
  getActivePayload: <T>(projectId: string, moduleId: ModuleId) => T | undefined;
  getProjectContext: (projectId: string) => SharedProjectContext | null;
  updateGlobalSettings: (patch: Partial<GlobalSettings>) => Promise<void>;
  pauseJob: (jobId: string) => Promise<void>;
  resumeJob: (jobId: string) => Promise<{ ok: boolean; error?: string; resumedExecution?: boolean; note?: string }>;
  cancelJob: (jobId: string) => Promise<void>;
  refreshProviderStatus: () => Promise<{
    providers: ProviderRecord[];
    models: ProviderModelInfo[];
    runtimeStates: Record<string, ProviderRuntimeStateClient>;
  } | null>;
  scanStorageCleanup: () => Promise<MediaStorageScanReportClient>;
  executeStorageCleanup: (filenames: string[]) => Promise<{
    deleted: string[];
    skipped: Array<{ filename: string; reason: string }>;
    freedBytes: number;
  }>;
  previewClearLibrary: (includeProjectLinked?: boolean) => Promise<ClearLibraryPreviewClient>;
  executeClearLibrary: (params: {
    confirmationPhrase: string;
    includeProjectLinked?: boolean;
  }) => Promise<ClearLibraryExecutionResultClient>;
  scanStorageRecovery: (fast?: boolean) => Promise<StorageRecoveryScanReport>;
  createStorageBackup: (reason?: string) => Promise<{ backup: StorageBackupInfo; backups: StorageBackupInfo[] }>;
  restoreStorageBackup: (backupId: string) => Promise<{ restoredBackupId: string; restoredMediaFilesCount: number }>;
  checkYoutubeStatus: (tokenOverride?: string | null) => Promise<YoutubeStatusClient>;
  youtubeAccessToken: string | null;
  setYoutubeAccessToken: (token: string | null) => void;
}

const CreatorContext = createContext<CreatorContextValue | null>(null);

export const CreatorProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [section, setSection] = useState<AppSection>('dashboard');
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeModuleId, setActiveModuleId] = useState<ModuleId>('story_lab');
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  // Kept strictly in React memory per security guidelines (never localStorage)
  const [youtubeAccessToken, setYoutubeAccessToken] = useState<string | null>(null);
  const refreshSeqRef = useRef(0);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback(
    (kind: ToastNotice['kind'], message: string) => {
      const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-1), { id, kind, message }]);
      setTimeout(() => dismissToast(id), 4000);
    },
    [dismissToast]
  );

  const refresh = useCallback(async () => {
    const reqSeq = ++refreshSeqRef.current;
    try {
      const res = await fetch('/api/bootstrap', {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
      });
      const parsed = await readJsonResponseSafely<BootstrapPayload & { error?: string }>(res);
      if (!res.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Не вдалося завантажити стан Creator OS'));
      }
      if (reqSeq !== refreshSeqRef.current) {
        return;
      }
      const json = parsed.data;
      setData(json);
      setActiveProjectId((prev) => {
        if (prev && json.projects.some((p) => p.id === prev)) return prev;
        const firstActive = json.projects.find((p) => !p.archived) ?? json.projects[0];
        return firstActive ? firstActive.id : null;
      });
    } catch (err) {
      if (reqSeq === refreshSeqRef.current) {
        notify('error', err instanceof Error ? err.message : 'Помилка завантаження');
      }
    } finally {
      if (reqSeq === refreshSeqRef.current) {
        setLoading(false);
      }
    }
  }, [notify]);

  const applyThemeToDom = useCallback((theme: 'light' | 'dark') => {
    const isDark = theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('creator_os_theme', theme);
    } catch {
      // Ignore storage restriction
    }
  }, []);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('creator_os_theme');
      if (saved === 'dark' || saved === 'light') {
        applyThemeToDom(saved);
      }
    } catch {
      // Ignore storage restriction
    }
  }, [applyThemeToDom]);

  useEffect(() => {
    if (data?.settings?.theme) {
      applyThemeToDom(data.settings.theme);
    }
  }, [applyThemeToDom, data?.settings?.theme]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const lang: UiLang = data?.settings.uiLanguage === 'en' ? 'en' : 'uk';
  const t = useCallback(
    (key: string) => TRANSLATIONS[lang][key] ?? key,
    [lang]
  );

  const activeProject =
    data?.projects.find((p) => p.id === activeProjectId) ?? null;

  const selectProject = useCallback(
    async (projectId: string, openWorkspace = true) => {
      setActiveProjectId(projectId);
      if (openWorkspace) setSection('workspace');
      try {
        await fetch(`/api/projects/${projectId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ touchOpened: true }),
        });
        await refresh();
      } catch {
        // Non-blocking
      }
    },
    [refresh]
  );

  const createProject = useCallback(
    async (input: {
      title: string;
      description: string;
      defaultLanguage: string;
      defaultGenre: string;
      aspectRatio: '16:9' | '9:16' | '1:1';
      targetDurationMin: number;
    }) => {
      const res = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const parsed = await readJsonResponseSafely<{ project?: ProjectRecord; error?: string }>(res);
      if (!res.ok || !parsed.data?.project) {
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Помилка створення проєкту'));
        return null;
      }
      const json = parsed.data;
      await refresh();
      setActiveProjectId(json.project!.id);
      setActiveModuleId('story_lab');
      setSection('workspace');
      notify('success', `Проєкт «${json.project!.title}» створено`);
      return json.project as ProjectRecord;
    },
    [notify, refresh]
  );

  const updateProject = useCallback(
    async (id: string, patch: Record<string, unknown>) => {
      const res = await fetch(`/api/projects/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const parsed = await readJsonResponseSafely<{ error?: string }>(res);
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Помилка оновлення проєкту'));
        return;
      }
      await refresh();
    },
    [notify, refresh]
  );

  const deleteProject = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          cache: 'no-store',
        });
        const parsed = await readJsonResponseSafely<{
          deleted?: boolean;
          deletedProjectId?: string;
          error?: string;
        }>(res);
        if (!res.ok || !parsed.data?.deleted) {
          notify('error', extractErrorMessageFromSafeJson(parsed, 'Не вдалося видалити проєкт'));
          return false;
        }
        // Invalidate any older in-flight refresh requests and update local state from confirmed backend deletion
        refreshSeqRef.current += 1;
        setData((prev) =>
          prev
            ? {
                ...prev,
                projects: prev.projects.filter((p) => p.id !== id),
                artifacts: prev.artifacts.filter((a) => a.projectId !== id),
                jobs: prev.jobs.filter((j) => j.projectId !== id),
              }
            : prev
        );
        setActiveProjectId((prev) => (prev === id ? null : prev));
        await refresh();
        notify('info', 'Проєкт остаточно видалено');
        return true;
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Помилка видалення проєкту');
        return false;
      }
    },
    [notify, refresh]
  );

  const switchModuleMode = useCallback(
    async (projectId: string, moduleId: ModuleId, mode: ModuleMode) => {
      const res = await fetch(`/api/projects/${projectId}/modules/${moduleId}/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      if (!res.ok) {
        notify('error', 'Не вдалося змінити режим модуля');
        return;
      }
      await refresh();
    },
    [notify, refresh]
  );

  const skipModule = useCallback(
    async (projectId: string, moduleId: ModuleId) => {
      const res = await fetch(`/api/projects/${projectId}/modules/${moduleId}/skip`, {
        method: 'POST',
      });
      const parsed = await readJsonResponseSafely<{ nextModule?: ModuleId | null; error?: string }>(res);
      if (!res.ok) {
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Не вдалося пропустити етап'));
        return;
      }
      await refresh();
      notify('info', 'Необов’язковий етап пропущено');
      if (parsed.data?.nextModule) {
        setActiveModuleId(parsed.data.nextModule);
      }
    },
    [notify, refresh]
  );

  const saveModuleVersion = useCallback(
    async <T,>(params: {
      projectId: string;
      moduleId: ModuleId;
      type: ArtifactType;
      label: string;
      payload: T;
      notes?: string;
      approve?: boolean;
      replaceLatestCandidate?: boolean;
      providerId?: string;
      modelId?: string;
      modelUsed?: string;
      modelVersion?: string;
      operation?: string;
      generationParams?: Record<string, unknown>;
      taskId?: string;
      retryCount?: number;
      errorDetails?: string;
      fallbackUsed?: boolean;
      fallbackReason?: string;
    }): Promise<SaveModuleVersionResult> => {
      try {
        const res = await fetch(`/api/projects/${params.projectId}/modules/${params.moduleId}/versions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        const parsed = await readJsonResponseSafely<{
          nextModule?: ModuleId | null;
          error?: string;
          validation?: SaveModuleVersionResult['validation'];
          isRateLimit?: boolean;
          retryAfterSec?: number;
        }>(res);
        const json = parsed.data;
        if (!res.ok || !json) {
          const msg = extractErrorMessageFromSafeJson(parsed, 'Не вдалося зберегти версію');
          notify('error', msg);
          return {
            ok: false,
            nextModule: null,
            error: msg,
            validation: json?.validation,
            isRateLimit: res.status === 429 || Boolean(json?.isRateLimit),
            retryAfterSec: json?.retryAfterSec,
          };
        }
        await refresh();
        if (params.approve) {
          notify(
            'success',
            json.nextModule
              ? `Затверджено і передано далі → ${data?.contracts[json.nextModule as ModuleId]?.name ?? json.nextModule}`
              : 'Версію затверджено'
          );
          if (json.nextModule) {
            setActiveModuleId(json.nextModule);
          }
        } else if (!params.replaceLatestCandidate) {
          notify('success', `Варіант «${params.label}» збережено`);
        }
        return { ok: true, nextModule: (json.nextModule ?? null) as ModuleId | null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Помилка мережі при збереженні версії';
        notify('error', msg);
        return { ok: false, nextModule: null, error: msg };
      }
    },
    [data?.contracts, notify, refresh]
  );

  const selectVersion = useCallback(
    async (projectId: string, moduleId: ModuleId, versionId: string, approve = false) => {
      const res = await fetch(
        `/api/projects/${projectId}/modules/${moduleId}/versions/${versionId}/select`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approve }),
        }
      );
      const parsed = await readJsonResponseSafely<{ nextModule?: ModuleId | null; error?: string }>(res);
      if (!res.ok) {
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Не вдалося перемкнути версію'));
        return;
      }
      await refresh();
      if (approve) {
        notify('success', 'Версію відновлено та затверджено');
        if (parsed.data?.nextModule) setActiveModuleId(parsed.data.nextModule);
      } else {
        notify('info', 'Перемкнуто активну версію');
      }
    },
    [notify, refresh]
  );

  const uploadMediaFile = useCallback(
    async (
      projectId: string,
      kind: MediaFileRecord['kind'],
      file: File | Blob,
      filename: string,
      audioMeta?: { source?: string; licence?: string }
    ) => {
      const headers: Record<string, string> = {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Project-Id': projectId,
        'X-Media-Kind': kind,
        'X-File-Name': encodeURIComponent(filename),
      };
      if (audioMeta?.source) headers['X-Audio-Source'] = encodeURIComponent(audioMeta.source);
      if (audioMeta?.licence) headers['X-Audio-Licence'] = encodeURIComponent(audioMeta.licence);

      const res = await fetch('/api/media/upload', {
        method: 'POST',
        headers,
        body: file,
      });
      const parsed = await readJsonResponseSafely<{ mediaFile?: MediaFileRecord; error?: string }>(res);
      if (!res.ok || !parsed.data?.mediaFile) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Не вдалося завантажити файл'));
      }
      await refresh();
      return parsed.data.mediaFile;
    },
    [refresh]
  );

  const getArtifact = useCallback(
    <T,>(projectId: string, moduleId: ModuleId) =>
      data?.artifacts.find(
        (a) => a.projectId === projectId && a.moduleId === moduleId
      ) as ArtifactRecord<T> | undefined,
    [data?.artifacts]
  );

  const getApprovedPayload = useCallback(
    <T,>(projectId: string, moduleId: ModuleId): T | undefined => {
      const art = data?.artifacts.find(
        (a) => a.projectId === projectId && a.moduleId === moduleId
      );
      if (!art) return undefined;
      const verId = art.approvedVersionId || art.activeVersionId;
      const ver = art.versions.find((v) => v.versionId === verId);
      return ver?.payload as T | undefined;
    },
    [data?.artifacts]
  );

  const getActivePayload = useCallback(
    <T,>(projectId: string, moduleId: ModuleId): T | undefined => {
      const art = data?.artifacts.find(
        (a) => a.projectId === projectId && a.moduleId === moduleId
      );
      if (!art) return undefined;
      const verId = art.activeVersionId || art.approvedVersionId;
      const ver = art.versions.find((v) => v.versionId === verId);
      return ver?.payload as T | undefined;
    },
    [data?.artifacts]
  );

  const getProjectContext = useCallback(
    (projectId: string): SharedProjectContext | null => {
      const project = data?.projects.find((p) => p.id === projectId);
      if (!project) return null;
      return buildSharedProjectContext({
        project,
        artifacts: data?.artifacts || [],
        mediaFiles: data?.mediaFiles || [],
      });
    },
    [data?.artifacts, data?.mediaFiles, data?.projects]
  );

  const updateGlobalSettings = useCallback(
    async (patch: Partial<GlobalSettings>) => {
      if (patch.theme === 'dark' || patch.theme === 'light') {
        applyThemeToDom(patch.theme);
      }
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        notify('error', 'Не вдалося зберегти налаштування');
        return;
      }
      await refresh();
      notify('success', 'Налаштування збережено');
    },
    [applyThemeToDom, notify, refresh]
  );

  const pauseJob = useCallback(
    async (jobId: string) => {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/pause`, { method: 'POST' });
      if (!res.ok) {
        const parsed = await readJsonResponseSafely<{ error?: string }>(res);
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Не вдалося призупинити завдання'));
        return;
      }
      await refresh();
      notify('info', 'Завдання призупинено');
    },
    [notify, refresh]
  );

  const resumeJob = useCallback(
    async (jobId: string) => {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/resume`, { method: 'POST' });
      const parsed = await readJsonResponseSafely<{
        error?: string;
        resumedExecution?: boolean;
        note?: string;
      }>(res);
      if (!res.ok || !parsed.data) {
        const msg = extractErrorMessageFromSafeJson(parsed, 'Не вдалося відновити завдання');
        notify('error', msg);
        return { ok: false, error: msg };
      }
      await refresh();
      notify('success', parsed.data.note || 'Завдання відновлено');
      return {
        ok: true,
        resumedExecution: parsed.data.resumedExecution,
        note: parsed.data.note,
      };
    },
    [notify, refresh]
  );

  const cancelJob = useCallback(
    async (jobId: string) => {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
      if (!res.ok) {
        const parsed = await readJsonResponseSafely<{ error?: string }>(res);
        notify('error', extractErrorMessageFromSafeJson(parsed, 'Не вдалося скасувати завдання'));
        return;
      }
      await refresh();
      notify('info', 'Завдання скасовано');
    },
    [notify, refresh]
  );

  const refreshProviderStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/providers/status');
      if (!res.ok) return null;
      const parsed = await readJsonResponseSafely<{
        providers: ProviderRecord[];
        models: ProviderModelInfo[];
        runtimeStates: Record<string, ProviderRuntimeStateClient>;
      }>(res);
      if (!parsed.data) return null;
      const json = parsed.data;
      setData((prev) =>
        prev
          ? {
              ...prev,
              providers: json.providers,
              models: json.models,
              providerRuntimeStates: json.runtimeStates,
            }
          : prev
      );
      return json;
    } catch {
      return null;
    }
  }, []);

  const scanStorageCleanup = useCallback(async (): Promise<MediaStorageScanReportClient> => {
    const res = await fetch('/api/storage/cleanup-scan');
    const parsed = await readJsonResponseSafely<MediaStorageScanReportClient & { error?: string }>(res);
    if (!res.ok || !parsed.data) {
      throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка сканування сховища'));
    }
    return parsed.data;
  }, []);

  const executeStorageCleanup = useCallback(
    async (filenames: string[]) => {
      const res = await fetch('/api/storage/cleanup-execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, filenames }),
      });
      const parsed = await readJsonResponseSafely<{
        deleted: string[];
        skipped: Array<{ filename: string; reason: string }>;
        freedBytes: number;
        error?: string;
      }>(res);
      if (!res.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка очищення сховища'));
      }
      const json = parsed.data;
      await refresh();
      notify('success', `Очищено ${json.deleted?.length || 0} файлів (${Math.round((json.freedBytes || 0) / 1024)} КБ звільнено)`);
      return json;
    },
    [notify, refresh]
  );

  const previewClearLibrary = useCallback(async (includeProjectLinked = false): Promise<ClearLibraryPreviewClient> => {
    const res = await fetch(`/api/library/clear-preview?includeProjectLinked=${includeProjectLinked ? 'true' : 'false'}`, {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache' },
    });
    const parsed = await readJsonResponseSafely<ClearLibraryPreviewClient & { error?: string }>(res);
    if (!res.ok || !parsed.data) {
      throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка підготовки очищення бібліотеки'));
    }
    return parsed.data;
  }, []);

  const executeClearLibrary = useCallback(
    async (params: { confirmationPhrase: string; includeProjectLinked?: boolean }): Promise<ClearLibraryExecutionResultClient> => {
      const res = await fetch('/api/library/clear', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      const parsed = await readJsonResponseSafely<ClearLibraryExecutionResultClient & { error?: string }>(res);
      if (!res.ok || !parsed.data) {
        const msg = extractErrorMessageFromSafeJson(parsed, 'Не вдалося очистити бібліотеку');
        notify('error', msg);
        throw new Error(msg);
      }
      const json = parsed.data;
      refreshSeqRef.current += 1;
      await refresh();
      if (json.partialFailure) {
        notify(
          'info',
          `Бібліотеку частково очищено: видалено ${json.deletedMediaCount} медіа та ${json.deletedArtifactsCount} артефактів; залишилось ${json.remainingMediaCount} медіа / ${json.remainingArtifactsCount} артефактів.`
        );
      } else {
        notify(
          'success',
          `Бібліотеку очищено (${json.deletedMediaCount} медіа, ${json.deletedArtifactsCount} артефактів, ${json.deletedPhysicalFilesCount} файлів на диску).`
        );
      }
      return json;
    },
    [notify, refresh]
  );

  const scanStorageRecovery = useCallback(async (fast = false): Promise<StorageRecoveryScanReport> => {
    const res = await fetch(`/api/storage/recovery-scan${fast ? '?fast=true' : ''}`);
    const parsed = await readJsonResponseSafely<StorageRecoveryScanReport & { error?: string }>(res);
    if (!res.ok || !parsed.data) {
      throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка сканування цілісності сховища'));
    }
    return parsed.data;
  }, []);

  const createStorageBackup = useCallback(
    async (reason = 'manual') => {
      const res = await fetch('/api/storage/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      const parsed = await readJsonResponseSafely<{
        backup: StorageBackupInfo;
        backups: StorageBackupInfo[];
        error?: string;
      }>(res);
      if (!res.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка створення резервної копії'));
      }
      notify('success', `Резервну копію ${parsed.data.backup?.id || ''} створено.`);
      return parsed.data;
    },
    [notify]
  );

  const restoreStorageBackup = useCallback(
    async (backupId: string) => {
      const res = await fetch('/api/storage/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId }),
      });
      const parsed = await readJsonResponseSafely<{
        restoredBackupId: string;
        restoredMediaFilesCount: number;
        error?: string;
      }>(res);
      if (!res.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка відновлення резервної копії'));
      }
      await refresh();
      notify('success', `Відновлено стан з копії ${parsed.data.restoredBackupId}.`);
      return parsed.data;
    },
    [notify, refresh]
  );

  const checkYoutubeStatus = useCallback(
    async (tokenOverride?: string | null): Promise<YoutubeStatusClient> => {
      const token = tokenOverride !== undefined ? tokenOverride : youtubeAccessToken;
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch('/api/youtube/status', { headers });
      const parsed = await readJsonResponseSafely<YoutubeStatusClient>(res);
      if (!parsed.data) {
        return {
          state: 'error',
          statusCode: res.status,
          error: parsed.parseError || 'Не вдалося перевірити статус YouTube.',
        };
      }
      const json = parsed.data;
      if (json.state === 'expired' && token) {
        setYoutubeAccessToken(null);
      }
      return json;
    },
    [youtubeAccessToken]
  );

  return (
    <CreatorContext.Provider
      value={{
        loading,
        data,
        section,
        setSection,
        activeProjectId,
        activeProject,
        activeModuleId,
        setActiveModuleId,
        selectProject,
        refresh,
        t,
        lang,
        toasts,
        notify,
        dismissToast,
        createProject,
        updateProject,
        deleteProject,
        switchModuleMode,
        skipModule,
        saveModuleVersion,
        selectVersion,
        uploadMediaFile,
        getArtifact,
        getApprovedPayload,
        getActivePayload,
        getProjectContext,
        updateGlobalSettings,
        pauseJob,
        resumeJob,
        cancelJob,
        refreshProviderStatus,
        scanStorageCleanup,
        executeStorageCleanup,
        previewClearLibrary,
        executeClearLibrary,
        scanStorageRecovery,
        createStorageBackup,
        restoreStorageBackup,
        checkYoutubeStatus,
        youtubeAccessToken,
        setYoutubeAccessToken,
      }}
    >
      {children}
    </CreatorContext.Provider>
  );
};

export function useCreator(): CreatorContextValue {
  const ctx = useContext(CreatorContext);
  if (!ctx) throw new Error('useCreator must be used inside CreatorProvider');
  return ctx;
}
