import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ArtifactRecord,
  AudioSourceAttribution,
  EventRecord,
  GlobalSettings,
  HardwareProfile,
  JobRecord,
  LocalEndpointsConfig,
  LogEntry,
  MediaFileRecord,
  ProducerArtifactPayload,
  ProjectRecord,
  RoutingPreferences,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from '../../src/shared/contracts';
import { evaluateVoiceBatchCompleteness } from '../../src/shared/voiceBatchManager';
import { createInitialStages } from '../../src/shared/workflowLogic';

export interface CreatorOsDatabase {
  projects: ProjectRecord[];
  deletedProjectIds?: string[];
  artifacts: ArtifactRecord[];
  mediaFiles: MediaFileRecord[];
  jobs: JobRecord[];
  events: EventRecord[];
  logs: LogEntry[];
  settings: GlobalSettings;
}

export function isProjectDeleted(db: CreatorOsDatabase, projectId?: string | null): boolean {
  if (!projectId) return false;
  return Array.isArray(db.deletedProjectIds) && db.deletedProjectIds.includes(projectId);
}

export interface StartupIntegrityDiscrepancyReport {
  checkedAt: string;
  readOnly: true;
  dataRoot: string;
  mediaRoot: string;
  dbPath: string;
  missingMediaIds: string[];
  corruptedMediaIds: string[];
  unregisteredDiskFiles: string[];
  stageMismatches: Array<{
    projectId: string;
    moduleId: string;
    currentStatus: string;
    issue: string;
  }>;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(MODULE_DIR, '..', '..');

export function getDataRoot(): string {
  const override = process.env.CREATOR_OS_DATA_ROOT?.trim();
  const root = override ? path.resolve(override) : path.resolve(APP_ROOT, 'data');
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  return root;
}

export function getMediaRoot(): string {
  const dir = path.resolve(getDataRoot(), 'media');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getTempMediaRoot(): string {
  const dir = path.resolve(getDataRoot(), '.tmp');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getDbPath(): string {
  getDataRoot();
  return path.resolve(getDataRoot(), 'creator-os-db.json');
}

export function getBackupsRoot(): string {
  const dir = path.resolve(getDataRoot(), 'backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getTasksSnapshotPath(): string {
  getDataRoot();
  return path.resolve(getDataRoot(), 'creator-os-tasks.json');
}

export function getAuditsPath(): string {
  getDataRoot();
  return path.resolve(getDataRoot(), 'system-audit-reports.json');
}

export function getStorageConfigDiagnostic() {
  const dataRoot = getDataRoot();
  const mediaRoot = getMediaRoot();
  const dbPath = getDbPath();
  const backupsRoot = getBackupsRoot();
  let writable = false;
  try {
    fs.accessSync(mediaRoot, fs.constants.R_OK | fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  return {
    appRoot: APP_ROOT,
    cwd: process.cwd(),
    configuredMediaDir: process.env.CREATOR_OS_DATA_ROOT ? mediaRoot : 'data/media',
    dataRoot,
    mediaRoot,
    tempMediaRoot: getTempMediaRoot(),
    dbPath,
    backupsRoot,
    tasksSnapshotPath: getTasksSnapshotPath(),
    writable,
  };
}

function ensureDirs() {
  getDataRoot();
  getMediaRoot();
  getTempMediaRoot();
}

export function getDefaultLocalEndpoints(): LocalEndpointsConfig {
  return {
    llmBackend: 'ollama',
    llmBaseUrl: process.env.LOCAL_LLM_URL || 'http://127.0.0.1:11434',
    llmModelName: process.env.LOCAL_LLM_MODEL || 'qwen2.5:7b-instruct',
    ttsBackend: 'piper_http',
    ttsBaseUrl: process.env.LOCAL_TTS_URL || 'http://127.0.0.1:5000',
    ttsVoiceId: process.env.LOCAL_TTS_VOICE || 'uk_UA-ukrainian_tts-medium',
    imageBackend: 'comfyui',
    imageBaseUrl: process.env.LOCAL_IMAGE_URL || 'http://127.0.0.1:8188',
    sttBackend: 'faster_whisper_http',
    sttBaseUrl: process.env.LOCAL_STT_URL || 'http://127.0.0.1:9000',
    audioBackend: 'ace_step_http',
    audioBaseUrl: process.env.LOCAL_AUDIO_URL || 'http://127.0.0.1:7865',
  };
}

export function detectServerHardwareDefaults(): HardwareProfile {
  const totalRamGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
  let freeStorageGb = 20;
  try {
    const stat = fs.statfsSync(getDataRoot());
    freeStorageGb = Math.max(1, Math.round((stat.bavail * stat.bsize) / (1024 ** 3)));
  } catch {
    freeStorageGb = 20;
  }
  const platform = os.platform();
  const mappedOs: HardwareProfile['os'] =
    platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';

  return {
    os: mappedOs,
    deviceClass: process.env.K_SERVICE || process.env.CLOUD_RUN_JOB ? 'cloud_ide' : 'desktop_cpu',
    cpuCores: os.cpus().length || 2,
    ramGb: totalRamGb,
    gpuName: 'Не виявлено окремого GPU (CPU-середовище)',
    vramGb: 0,
    freeStorageGb,
  };
}

export function normalizeRoutingPreferences(
  incoming?: Partial<RoutingPreferences>
): RoutingPreferences {
  const defaultEndpoints = getDefaultLocalEndpoints();
  const defaultHardware = detectServerHardwareDefaults();
  const rawBackups = incoming?.backupSelections || {};
  const backupSelections: RoutingPreferences['backupSelections'] = {};
  for (const [op, list] of Object.entries(rawBackups)) {
    if (Array.isArray(list)) {
      const cleaned = Array.from(new Set(list.map((v) => String(v || '').trim()).filter(Boolean)));
      if (cleaned.length > 0) {
        backupSelections[op as keyof typeof backupSelections] = cleaned;
      }
    }
  }
  const disabledProviderIds = Array.isArray(incoming?.disabledProviderIds)
    ? Array.from(new Set(incoming.disabledProviderIds.map((v) => String(v || '').trim()).filter(Boolean)))
    : [];
  const disabledModelIds = Array.isArray(incoming?.disabledModelIds)
    ? Array.from(new Set(incoming.disabledModelIds.map((v) => String(v || '').trim()).filter(Boolean)))
    : [];

  return {
    mode: incoming?.mode === 'manual' ? 'manual' : 'automatic',
    failoverEnabled: incoming?.failoverEnabled ?? true,
    allowHostedFreeTier: Boolean(incoming?.allowHostedFreeTier ?? false),
    paidApiOptIn: false, // Strictly locked to false per Only Zero-Cost AI policy
    manualSelections: incoming?.manualSelections || {},
    backupSelections,
    disabledProviderIds,
    disabledModelIds,
    localEndpoints: {
      ...defaultEndpoints,
      ...(incoming?.localEndpoints || {}),
    },
    targetHardware: {
      ...defaultHardware,
      ...(incoming?.targetHardware || {}),
    },
  };
}

export function resolveSafeMediaPath(filename: string): string {
  const mediaRoot = getMediaRoot();
  const cleanName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const resolved = path.resolve(mediaRoot, cleanName);
  if (!resolved.startsWith(mediaRoot + path.sep)) {
    throw new Error('Unsafe media file path rejected.');
  }
  return resolved;
}

export function resolveTempMediaPath(filename: string): string {
  const tempRoot = getTempMediaRoot();
  const cleanName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const resolved = path.resolve(tempRoot, cleanName);
  if (!resolved.startsWith(tempRoot + path.sep)) {
    throw new Error('Unsafe temp media path rejected.');
  }
  return resolved;
}

export function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export function resetDbCache(): void {
  cachedDb = null;
}

function createDefaultDb(): CreatorOsDatabase {
  const now = new Date().toISOString();
  const sampleProjectId = 'proj_lighthouse_mystery';
  const sampleProject: ProjectRecord = {
    id: sampleProjectId,
    title: 'Тіні старого маяка',
    description:
      'Атмосферне містичне відео про покинутий маяк на північному мисі та останній запис у вахтовому журналі 1924 року.',
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: now,
    settings: {
      defaultLanguage: 'Українська',
      defaultGenre: 'Містика',
      aspectRatio: '16:9',
      targetDurationMin: 3,
    },
    stages: createInitialStages(now),
  };

  return {
    projects: [sampleProject],
    deletedProjectIds: [],
    artifacts: [],
    mediaFiles: [],
    jobs: [],
    events: [
      {
        id: `evt_${crypto.randomUUID().slice(0, 8)}`,
        timestamp: now,
        type: 'system.initialized',
        projectId: sampleProjectId,
        summary: 'Платформу Creator OS ініціалізовано у режимі Only Zero-Cost AI.',
      },
    ],
    logs: [
      {
        id: `log_${crypto.randomUUID().slice(0, 8)}`,
        timestamp: now,
        level: 'info',
        moduleId: 'core',
        component: 'StorageService',
        message: 'Сховище даних та реєстр zero-cost провайдерів успішно ініціалізовано.',
        recoverable: true,
        affectedModules: [],
      },
    ],
    settings: {
      uiLanguage: 'uk',
      theme: 'light',
      defaultResolution: '1280x720',
      routing: normalizeRoutingPreferences(),
    },
  };
}

let cachedDb: CreatorOsDatabase | null = null;
let lastStartupIntegrityCheck: StartupIntegrityDiscrepancyReport | null = null;

export function runReadOnlyStorageDiscrepancyCheck(
  dbInput?: CreatorOsDatabase
): StartupIntegrityDiscrepancyReport {
  const db = dbInput ?? loadDb();
  const mediaRoot = getMediaRoot();
  const mediaById = new Map((db.mediaFiles || []).map((m) => [m.id, m]));
  const dbFilenames = new Set((db.mediaFiles || []).map((m) => m.filename));
  const missingMediaIds: string[] = [];
  const corruptedMediaIds: string[] = [];
  const unregisteredDiskFiles: string[] = [];
  const stageMismatches: StartupIntegrityDiscrepancyReport['stageMismatches'] = [];

  for (const media of db.mediaFiles || []) {
    try {
      const p = resolveSafeMediaPath(media.filename);
      if (!fs.existsSync(p)) {
        missingMediaIds.push(media.id);
        continue;
      }
      const st = fs.statSync(p);
      if (!st.isFile() || st.size <= 0) {
        corruptedMediaIds.push(media.id);
        continue;
      }
      if (media.sha256 && computeFileSha256(p) !== media.sha256) {
        corruptedMediaIds.push(media.id);
      }
    } catch {
      missingMediaIds.push(media.id);
    }
  }

  if (fs.existsSync(mediaRoot)) {
    for (const entry of fs.readdirSync(mediaRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!dbFilenames.has(entry.name)) {
        unregisteredDiskFiles.push(entry.name);
      }
    }
  }

  const hasValidDiskFile = (mediaFileId?: string): boolean => {
    if (!mediaFileId) return false;
    const rec = mediaById.get(mediaFileId);
    if (!rec) return false;
    if (missingMediaIds.includes(rec.id) || corruptedMediaIds.includes(rec.id)) return false;
    try {
      const p = resolveSafeMediaPath(rec.filename);
      return fs.existsSync(p) && fs.statSync(p).size > 0;
    } catch {
      return false;
    }
  };

  for (const proj of db.projects || []) {
    const voiceStage = proj.stages?.voice_studio;
    if (voiceStage && voiceStage.status === 'Approved') {
      const voiceArt = (db.artifacts || []).find(
        (a) => a.projectId === proj.id && a.moduleId === 'voice_studio'
      );
      const ver = voiceArt?.versions.find(
        (v) =>
          v.versionId ===
          (voiceStage.approvedVersionId || voiceArt.approvedVersionId || voiceArt.activeVersionId)
      );
      const voicePayload = ver?.payload as VoiceArtifactPayload | undefined;
      if (voicePayload && Array.isArray(voicePayload.segments)) {
        const summary = evaluateVoiceBatchCompleteness(voicePayload.segments);
        const allExistOnDisk = voicePayload.segments
          .filter((s) => s.voiceoverEnabled !== false && s.text.trim().length > 0)
          .every((s) => hasValidDiskFile(s.mediaFileId));
        if (!summary.isComplete || !allExistOnDisk) {
          stageMismatches.push({
            projectId: proj.id,
            moduleId: 'voice_studio',
            currentStatus: voiceStage.status,
            issue: `Озвучено ${summary.readyCount}/${summary.totalEnabled} сцен або фізичні WAV-файли відсутні/пошкоджені.`,
          });
        }
      }
    }

    const visualStage = proj.stages?.visual_studio;
    if (visualStage && visualStage.status === 'Approved') {
      const visualArt = (db.artifacts || []).find(
        (a) => a.projectId === proj.id && a.moduleId === 'visual_studio'
      );
      const ver = visualArt?.versions.find(
        (v) =>
          v.versionId ===
          (visualStage.approvedVersionId || visualArt.approvedVersionId || visualArt.activeVersionId)
      );
      const visualPayload = ver?.payload as VisualArtifactPayload | undefined;
      if (visualPayload && Array.isArray(visualPayload.items) && visualPayload.items.length > 0) {
        const missingScenes = visualPayload.items
          .filter((item) => !hasValidDiskFile(item.mediaFileId))
          .map((item) => item.sceneIndex);
        if (missingScenes.length > 0) {
          stageMismatches.push({
            projectId: proj.id,
            moduleId: 'visual_studio',
            currentStatus: visualStage.status,
            issue: `Відсутні або пошкоджені візуальні файли сцен: ${missingScenes.join(', ')}.`,
          });
        }
      }
    }

    const producerStage = proj.stages?.ai_producer;
    if (
      producerStage &&
      (producerStage.status === 'Approved' || producerStage.status === 'Completed')
    ) {
      const prodArt = (db.artifacts || []).find(
        (a) => a.projectId === proj.id && a.moduleId === 'ai_producer'
      );
      const ver = prodArt?.versions.find(
        (v) =>
          v.versionId ===
          (producerStage.approvedVersionId || prodArt.approvedVersionId || prodArt.activeVersionId)
      );
      const prodPayload = ver?.payload as ProducerArtifactPayload | undefined;
      if (prodPayload?.renderedVideoFileId && !hasValidDiskFile(prodPayload.renderedVideoFileId)) {
        stageMismatches.push({
          projectId: proj.id,
          moduleId: 'ai_producer',
          currentStatus: producerStage.status,
          issue: `Фінальний відеофайл ${prodPayload.renderedVideoFileId} відсутній або пошкоджений на диску.`,
        });
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    readOnly: true,
    dataRoot: getDataRoot(),
    mediaRoot,
    dbPath: getDbPath(),
    missingMediaIds,
    corruptedMediaIds,
    unregisteredDiskFiles,
    stageMismatches,
  };
}

export function getLastStartupIntegrityCheck(): StartupIntegrityDiscrepancyReport {
  if (!lastStartupIntegrityCheck) {
    lastStartupIntegrityCheck = runReadOnlyStorageDiscrepancyCheck();
  }
  return lastStartupIntegrityCheck;
}

export function loadDb(): CreatorOsDatabase {
  ensureDirs();
  if (cachedDb) return cachedDb;
  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    cachedDb = createDefaultDb();
    saveDb(cachedDb);
    lastStartupIntegrityCheck = runReadOnlyStorageDiscrepancyCheck(cachedDb);
    return cachedDb;
  }
  try {
    const raw = fs.readFileSync(dbPath, 'utf-8');
    const parsed = JSON.parse(raw) as CreatorOsDatabase;
    parsed.deletedProjectIds = Array.isArray(parsed.deletedProjectIds)
      ? Array.from(new Set(parsed.deletedProjectIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
      : [];

    let reconciled = false;
    if (parsed.deletedProjectIds.length > 0) {
      const deletedSet = new Set(parsed.deletedProjectIds);
      const beforeProj = (parsed.projects || []).length;
      const beforeArt = (parsed.artifacts || []).length;
      const beforeJobs = (parsed.jobs || []).length;
      parsed.projects = (parsed.projects || []).filter((p) => !deletedSet.has(p.id));
      parsed.artifacts = (parsed.artifacts || []).filter((a) => !deletedSet.has(a.projectId));
      parsed.jobs = (parsed.jobs || []).filter((j) => !deletedSet.has(j.projectId));
      if (
        parsed.projects.length !== beforeProj ||
        parsed.artifacts.length !== beforeArt ||
        parsed.jobs.length !== beforeJobs
      ) {
        reconciled = true;
      }
    }

    parsed.settings = {
      uiLanguage: parsed.settings?.uiLanguage === 'en' ? 'en' : 'uk',
      theme: parsed.settings?.theme === 'dark' ? 'dark' : 'light',
      defaultResolution: parsed.settings?.defaultResolution || '1280x720',
      routing: normalizeRoutingPreferences(parsed.settings?.routing),
    };

    const now = new Date().toISOString();
    parsed.jobs = (parsed.jobs || []).map((job) => {
      const hasPayload = Boolean(job.inputPayload && Object.keys(job.inputPayload).length > 0);
      const isInterruptedAtStartup =
        job.status === 'running' || job.status === 'processing' || job.status === 'queued';
      const isInvalidRecoverable =
        (job.status === 'recoverable' || (job.status === 'interrupted' && job.resumable === true)) && !hasPayload;
      const isLegacyRestartFailure =
        job.status === 'failed' &&
        typeof job.errorMessage === 'string' &&
        job.errorMessage.includes('перервано перезапуском сервера') &&
        !job.errorMessage.includes('історичний запис');

      if (isInterruptedAtStartup || isLegacyRestartFailure || isInvalidRecoverable) {
        reconciled = true;
        if (hasPayload) {
          const isVideoRender = job.operationKey === 'video_render';
          return {
            ...job,
            status: 'recoverable' as const,
            resumable: true,
            updatedAt: now,
            errorCategory: 'internal' as const,
            errorMessage: isVideoRender
              ? 'Фоновий рендеринг FFmpeg перервано перезапуском сервера; доступний контрольований перезапуск рендеру зі збереженням попередніх версій артефакту.'
              : 'Фонове завдання перервано перезапуском сервера; доступне для безпечного відновлення (Resume) без дублювання.',
          };
        }
        return {
          ...job,
          status: 'interrupted' as const,
          resumable: false,
          updatedAt: now,
          errorCategory: 'internal' as const,
          errorMessage:
            'Завдання перервано перезапуском сервера; вхідний payload не був збережений у попередній версії (історичний запис). Запустіть заново у модулі.',
        };
      }
      return job;
    });

    cachedDb = parsed;
    if (reconciled) {
      saveDb(parsed);
    }
    // Strict read-only DB-vs-disk inspection at startup: reports discrepancies without mutating artifacts/projects
    lastStartupIntegrityCheck = runReadOnlyStorageDiscrepancyCheck(parsed);
    return cachedDb;
  } catch {
    const backupPath = `${dbPath}.corrupt-${Date.now()}`;
    fs.copyFileSync(dbPath, backupPath);
    cachedDb = createDefaultDb();
    saveDb(cachedDb);
    lastStartupIntegrityCheck = runReadOnlyStorageDiscrepancyCheck(cachedDb);
    return cachedDb;
  }
}

export function saveDb(db: CreatorOsDatabase): void {
  ensureDirs();
  const deletedSet = new Set(
    Array.isArray(db.deletedProjectIds)
      ? db.deletedProjectIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : []
  );
  if (deletedSet.size > 0) {
    db.deletedProjectIds = Array.from(deletedSet);
    db.projects = (db.projects || []).filter((p) => !deletedSet.has(p.id));
    db.artifacts = (db.artifacts || []).filter((a) => !deletedSet.has(a.projectId));
    db.jobs = (db.jobs || []).filter((j) => !deletedSet.has(j.projectId));
  } else {
    db.deletedProjectIds = [];
  }

  const dbPath = getDbPath();
  const tmpPath = `${dbPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const serialized = JSON.stringify(db, null, 2);
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, serialized, 0, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, dbPath);
  cachedDb = db;
}

function safeUnlink(targetPath: string): void {
  try {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  } catch {
    // Best-effort cleanup
  }
}

export function saveMediaBuffer(params: {
  projectId: string;
  kind: MediaFileRecord['kind'];
  originalName: string;
  mimeType: string;
  buffer: Buffer;
  durationSec?: number;
  width?: number;
  height?: number;
  audioAttribution?: AudioSourceAttribution;
  modelUsed?: string;
}): MediaFileRecord {
  if (!Buffer.isBuffer(params.buffer) || params.buffer.length === 0) {
    throw new Error('Відхилено спробу зберегти порожній медіафайл (0 байтів).');
  }

  const expectedSha256 = crypto.createHash('sha256').update(params.buffer).digest('hex');
  const id = `med_${crypto.randomUUID().slice(0, 10)}`;
  const ext = path.extname(params.originalName) || '.bin';
  const safeBase = path.basename(params.originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'file';
  const storedFilename = `${id}_${safeBase}${ext}`;
  const fullPath = resolveSafeMediaPath(storedFilename);
  const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeSync(fd, params.buffer, 0, params.buffer.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, fullPath);

    if (!fs.existsSync(fullPath)) {
      throw new Error(`Файл не з'явився на диску після атомарного запису: ${storedFilename}`);
    }
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size !== params.buffer.length || stat.size === 0) {
      throw new Error(
        `Порушення розміру після запису ${storedFilename}: очікувалось ${params.buffer.length}, на диску ${stat.size}.`
      );
    }
    const actualSha256 = computeFileSha256(fullPath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(`Контрольна сума SHA-256 не співпала після запису ${storedFilename}.`);
    }

    const record: MediaFileRecord = {
      id,
      projectId: params.projectId,
      kind: params.kind,
      filename: storedFilename,
      mimeType: params.mimeType,
      sizeBytes: stat.size,
      url: `/api/media/${storedFilename}`,
      durationSec: params.durationSec,
      width: params.width,
      height: params.height,
      createdAt: new Date().toISOString(),
      sha256: actualSha256,
      audioAttribution: params.audioAttribution,
      modelUsed: params.modelUsed,
    };

    const db = loadDb();
    const prevSnapshot = [...db.mediaFiles];
    db.mediaFiles.unshift(record);
    try {
      saveDb(db);
    } catch (dbErr) {
      db.mediaFiles = prevSnapshot;
      cachedDb = db;
      throw dbErr;
    }
    return record;
  } catch (err) {
    safeUnlink(tmpPath);
    safeUnlink(fullPath);
    throw err;
  }
}

export function saveMediaFileFromTemp(params: {
  tempFilePath: string;
  projectId: string;
  kind: MediaFileRecord['kind'];
  originalName: string;
  mimeType: string;
  durationSec?: number;
  width?: number;
  height?: number;
  audioAttribution?: AudioSourceAttribution;
  modelUsed?: string;
}): MediaFileRecord {
  if (!fs.existsSync(params.tempFilePath)) {
    throw new Error(`Тимчасовий файл не знайдено для збереження: ${params.tempFilePath}`);
  }
  const srcStat = fs.statSync(params.tempFilePath);
  if (!srcStat.isFile() || srcStat.size === 0) {
    throw new Error('Тимчасовий медіафайл порожній (0 байтів).');
  }

  const expectedSha256 = computeFileSha256(params.tempFilePath);
  const id = `med_${crypto.randomUUID().slice(0, 10)}`;
  const ext = path.extname(params.originalName) || path.extname(params.tempFilePath) || '.bin';
  const safeBase = path.basename(params.originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'file';
  const storedFilename = `${id}_${safeBase}${ext}`;
  const fullPath = resolveSafeMediaPath(storedFilename);
  const tmpDest = `${fullPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    try {
      fs.renameSync(params.tempFilePath, tmpDest);
    } catch {
      fs.copyFileSync(params.tempFilePath, tmpDest);
      safeUnlink(params.tempFilePath);
    }
    fs.renameSync(tmpDest, fullPath);

    const destStat = fs.statSync(fullPath);
    if (!destStat.isFile() || destStat.size !== srcStat.size || destStat.size === 0) {
      throw new Error(`Порушення розміру після переміщення ${storedFilename}.`);
    }
    const actualSha256 = computeFileSha256(fullPath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(`Контрольна сума SHA-256 не співпала для ${storedFilename}.`);
    }

    const record: MediaFileRecord = {
      id,
      projectId: params.projectId,
      kind: params.kind,
      filename: storedFilename,
      mimeType: params.mimeType,
      sizeBytes: destStat.size,
      url: `/api/media/${storedFilename}`,
      durationSec: params.durationSec,
      width: params.width,
      height: params.height,
      createdAt: new Date().toISOString(),
      sha256: actualSha256,
      audioAttribution: params.audioAttribution,
      modelUsed: params.modelUsed,
    };

    const db = loadDb();
    const prevSnapshot = [...db.mediaFiles];
    db.mediaFiles.unshift(record);
    try {
      saveDb(db);
    } catch (dbErr) {
      db.mediaFiles = prevSnapshot;
      cachedDb = db;
      throw dbErr;
    }
    return record;
  } catch (err) {
    safeUnlink(tmpDest);
    safeUnlink(fullPath);
    throw err;
  }
}

export function getMediaStorageStats(): { fileCount: number; totalBytes: number } {
  const db = loadDb();
  const totalBytes = db.mediaFiles.reduce((acc, f) => acc + (f.sizeBytes || 0), 0);
  return { fileCount: db.mediaFiles.length, totalBytes };
}
