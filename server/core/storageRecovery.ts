import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  MediaHealthInfo,
  StorageBackupInfo,
  StorageRecoveryScanReport,
} from '../../src/shared/contracts';
import {
  classifyMediaRecoveryStatus,
  collectMediaReferenceContexts,
  detectImageBufferSignature,
  detectWavBufferSignature,
} from '../../src/shared/storageRecoveryLogic';
import {
  computeFileSha256,
  getBackupsRoot,
  getDbPath,
  getMediaRoot,
  getStorageConfigDiagnostic,
  getTasksSnapshotPath,
  loadDb,
  resetDbCache,
  resolveSafeMediaPath,
} from './storage';
import { scanMediaStorageCleanup } from './storageCleanup';

const execFileAsync = promisify(execFile);

const MAX_MEDIA_COPY_BYTES = 25 * 1024 * 1024;

function ensureBackupsDir(): string {
  return getBackupsRoot();
}

export async function quickFfprobeCheck(
  filePath: string
): Promise<{ valid: boolean; hasVideo: boolean; hasAudio: boolean; durationSec: number; error?: string }> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 5000 }
    );
    const parsed = JSON.parse(stdout || '{}') as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string }>;
    };
    const streams = parsed.streams || [];
    const hasVideo = streams.some((s) => s.codec_type === 'video');
    const hasAudio = streams.some((s) => s.codec_type === 'audio');
    const durationSec = Number(parsed.format?.duration || 0);
    if (!hasVideo && !hasAudio) {
      return { valid: false, hasVideo: false, hasAudio: false, durationSec: 0, error: 'FFprobe не знайшов аудіо/відео потоків.' };
    }
    return { valid: true, hasVideo, hasAudio, durationSec };
  } catch (err) {
    const msg =
      err && typeof err === 'object' && 'stderr' in err && String((err as { stderr?: string }).stderr).trim()
        ? String((err as { stderr?: string }).stderr).trim().slice(0, 260)
        : err instanceof Error
        ? err.message
        : 'FFprobe error';
    return { valid: false, hasVideo: false, hasAudio: false, durationSec: 0, error: msg };
  }
}

function readHeaderBytes(filePath: string, maxBytes = 64): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

export function createStorageBackup(reason = 'manual'): StorageBackupInfo {
  const backupsRoot = ensureBackupsDir();
  const dbPath = getDbPath();
  const mediaRoot = getMediaRoot();
  const tasksSnapshotPath = getTasksSnapshotPath();
  const db = loadDb();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'backup';
  const id = `backup_${stamp}_${safeReason}`;
  const backupDir = path.resolve(backupsRoot, id);
  if (!backupDir.startsWith(backupsRoot + path.sep)) {
    throw new Error('Unsafe backup path rejected.');
  }
  fs.mkdirSync(backupDir, { recursive: true });

  if (fs.existsSync(dbPath)) {
    fs.copyFileSync(dbPath, path.join(backupDir, 'creator-os-db.json'));
  } else {
    fs.writeFileSync(path.join(backupDir, 'creator-os-db.json'), JSON.stringify(db, null, 2), 'utf-8');
  }

  if (fs.existsSync(tasksSnapshotPath)) {
    fs.copyFileSync(tasksSnapshotPath, path.join(backupDir, 'creator-os-tasks.json'));
  }

  const mediaBackupDir = path.join(backupDir, 'media');
  fs.mkdirSync(mediaBackupDir, { recursive: true });

  const mediaManifest: Array<{
    filename: string;
    sizeBytes: number;
    modifiedAt: string;
    copied: boolean;
    sha256?: string;
  }> = [];

  let copiedCount = 0;
  if (fs.existsSync(mediaRoot)) {
    for (const entry of fs.readdirSync(mediaRoot, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const srcPath = path.join(mediaRoot, entry.name);
      const stat = fs.statSync(srcPath);
      let copied = false;
      let sha256: string | undefined;
      if (stat.size <= MAX_MEDIA_COPY_BYTES) {
        const destPath = path.join(mediaBackupDir, path.basename(entry.name));
        fs.copyFileSync(srcPath, destPath);
        const hash = crypto.createHash('sha256').update(fs.readFileSync(srcPath)).digest('hex');
        sha256 = hash;
        copied = true;
        copiedCount += 1;
      }
      mediaManifest.push({
        filename: entry.name,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        copied,
        sha256,
      });
    }
  }

  const meta = {
    id,
    createdAt: new Date().toISOString(),
    reason,
    projectCount: db.projects.length,
    dbMediaCount: db.mediaFiles.length,
    mediaFilesSnapshotted: copiedCount,
    mediaManifest,
  };
  fs.writeFileSync(path.join(backupDir, 'backup-meta.json'), JSON.stringify(meta, null, 2), 'utf-8');

  const dbStat = fs.existsSync(path.join(backupDir, 'creator-os-db.json'))
    ? fs.statSync(path.join(backupDir, 'creator-os-db.json')).size
    : 0;

  return {
    id,
    createdAt: meta.createdAt,
    path: `data/backups/${id}`,
    dbSizeBytes: dbStat,
    mediaFilesSnapshotted: copiedCount,
    projectCount: db.projects.length,
  };
}

export function listStorageBackups(): StorageBackupInfo[] {
  const backupsRoot = ensureBackupsDir();
  const entries = fs.readdirSync(backupsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  const backups: StorageBackupInfo[] = [];

  for (const dir of entries) {
    const dirPath = path.resolve(backupsRoot, dir.name);
    const dbFile = path.join(dirPath, 'creator-os-db.json');
    if (!fs.existsSync(dbFile)) continue;

    const metaPath = path.join(dirPath, 'backup-meta.json');
    const stat = fs.statSync(dbFile);
    let createdAt = stat.mtime.toISOString();
    let mediaFilesSnapshotted = 0;
    let projectCount = 0;

    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as {
          createdAt?: string;
          mediaFilesSnapshotted?: number;
          projectCount?: number;
        };
        if (meta.createdAt) createdAt = meta.createdAt;
        if (typeof meta.mediaFilesSnapshotted === 'number') mediaFilesSnapshotted = meta.mediaFilesSnapshotted;
        if (typeof meta.projectCount === 'number') projectCount = meta.projectCount;
      } catch {
        // fallback to stat
      }
    } else {
      const mediaSub = path.join(dirPath, 'media');
      if (fs.existsSync(mediaSub)) {
        mediaFilesSnapshotted = fs.readdirSync(mediaSub).length;
      }
      try {
        const parsedBackupDb = JSON.parse(fs.readFileSync(dbFile, 'utf-8')) as { projects?: unknown[] };
        if (Array.isArray(parsedBackupDb.projects)) {
          projectCount = parsedBackupDb.projects.length;
        }
      } catch {
        // leave 0 on malformed backup JSON
      }
    }

    backups.push({
      id: dir.name,
      createdAt,
      path: `data/backups/${dir.name}`,
      dbSizeBytes: stat.size,
      mediaFilesSnapshotted,
      projectCount,
    });
  }

  return backups.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export function restoreStorageBackup(backupId: string): {
  preRestoreBackup: StorageBackupInfo;
  restoredBackupId: string;
  restoredMediaFilesCount: number;
} {
  const backupsRoot = ensureBackupsDir();
  const tasksSnapshotPath = getTasksSnapshotPath();
  const cleanId = path.basename(String(backupId || ''));
  const backupDir = path.resolve(backupsRoot, cleanId);
  if (!cleanId || !backupDir.startsWith(backupsRoot + path.sep) || !fs.existsSync(backupDir)) {
    throw new Error(`Резервну копію "${backupId}" не знайдено.`);
  }

  const backupDbPath = path.join(backupDir, 'creator-os-db.json');
  if (!fs.existsSync(backupDbPath)) {
    throw new Error(`У резервній копії "${cleanId}" відсутній файл creator-os-db.json.`);
  }

  // Always snapshot current state before restoring!
  const preRestoreBackup = createStorageBackup('pre_restore');

  const dbPath = getDbPath();
  const tmpDb = `${dbPath}.restore.tmp`;
  fs.copyFileSync(backupDbPath, tmpDb);
  fs.renameSync(tmpDb, dbPath);

  const backupTasks = path.join(backupDir, 'creator-os-tasks.json');
  if (fs.existsSync(backupTasks)) {
    fs.copyFileSync(backupTasks, tasksSnapshotPath);
  }

  let restoredMediaFilesCount = 0;
  const backupMediaDir = path.join(backupDir, 'media');
  if (fs.existsSync(backupMediaDir)) {
    for (const file of fs.readdirSync(backupMediaDir, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const dest = resolveSafeMediaPath(file.name);
      if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) {
        fs.copyFileSync(path.join(backupMediaDir, file.name), dest);
        restoredMediaFilesCount += 1;
      }
    }
  }

  resetDbCache();
  loadDb();

  return {
    preRestoreBackup,
    restoredBackupId: cleanId,
    restoredMediaFilesCount,
  };
}

function indexBackupRecoveryFiles(): Map<string, string> {
  const candidates = new Map<string, string>();
  const backupsRoot = ensureBackupsDir();
  if (!fs.existsSync(backupsRoot)) return candidates;

  for (const dir of fs.readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const mediaSub = path.join(backupsRoot, dir.name, 'media');
    if (!fs.existsSync(mediaSub)) continue;
    for (const file of fs.readdirSync(mediaSub, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const fullPath = path.join(mediaSub, file.name);
      if (fs.statSync(fullPath).size > 0 && !candidates.has(file.name)) {
        candidates.set(file.name, path.relative(process.cwd(), fullPath));
      }
    }
  }

  return candidates;
}

export async function scanStorageIntegrityAndRecovery(options?: {
  fast?: boolean;
}): Promise<StorageRecoveryScanReport> {
  const db = loadDb();
  const diag = getStorageConfigDiagnostic();
  const mediaRoot = diag.mediaRoot;
  const configuredMediaDir = diag.configuredMediaDir;
  const resolvedMediaDir = mediaRoot;
  const dbPath = diag.dbPath;

  let pathConfigOk = true;
  let pathConfigIssue: string | undefined;
  try {
    if (!fs.existsSync(mediaRoot) || !fs.statSync(mediaRoot).isDirectory()) {
      pathConfigOk = false;
      pathConfigIssue = `Директорія ${mediaRoot} не існує або не є текою.`;
    } else {
      fs.accessSync(mediaRoot, fs.constants.R_OK | fs.constants.W_OK);
    }
  } catch (err) {
    pathConfigOk = false;
    pathConfigIssue = err instanceof Error ? err.message : 'Немає доступу до каталогу медіа.';
  }

  const refMap = collectMediaReferenceContexts({
    projects: db.projects,
    artifacts: db.artifacts,
  });
  const projectIds = new Set(db.projects.map((p) => p.id));
  const backupFiles = indexBackupRecoveryFiles();

  const records: MediaHealthInfo[] = [];

  for (const media of db.mediaFiles) {
    let existsOnDisk = false;
    let readable = false;
    let integrityOk = false;
    let integrityError: string | undefined;
    let sizeBytesOnDisk: number | undefined;
    let sha256Actual: string | undefined;
    let hashMatched: boolean | undefined;

    try {
      const fullPath = resolveSafeMediaPath(media.filename);
      if (fs.existsSync(fullPath)) {
        const stat = fs.statSync(fullPath);
        if (stat.isFile()) {
          existsOnDisk = true;
          sizeBytesOnDisk = stat.size;
          if (stat.size === 0) {
            readable = true;
            integrityOk = false;
            integrityError = 'Файл має нульовий розмір (0 байтів).';
          } else {
            try {
              const header = readHeaderBytes(fullPath, 128);
              readable = true;
              if (media.kind === 'image' || media.kind === 'thumbnail') {
                const sig = detectImageBufferSignature(header);
                integrityOk = sig.valid;
                if (!sig.valid) integrityError = sig.reason;
              } else if (media.kind === 'audio' && media.filename.toLowerCase().endsWith('.wav')) {
                const wavSig = detectWavBufferSignature(header);
                integrityOk = wavSig.valid;
                if (!wavSig.valid) integrityError = wavSig.reason;
              } else if (media.kind === 'video' && !options?.fast) {
                const probe = await quickFfprobeCheck(fullPath);
                integrityOk = probe.valid && probe.hasVideo;
                if (!integrityOk) integrityError = probe.error || 'Пошкоджений відеоконтейнер.';
              } else {
                integrityOk = header.length > 0;
              }

              if (integrityOk && media.sha256) {
                sha256Actual = computeFileSha256(fullPath);
                hashMatched = sha256Actual === media.sha256;
                if (!hashMatched) {
                  integrityOk = false;
                  integrityError = `SHA-256 не збігається з БД (очікувалось ${media.sha256.slice(0, 12)}…, отримано ${sha256Actual.slice(0, 12)}…).`;
                }
              }
            } catch (err) {
              readable = false;
              integrityOk = false;
              integrityError = err instanceof Error ? err.message : 'Помилка читання файлу з диска.';
            }
          }
        }
      }
    } catch (err) {
      integrityError = err instanceof Error ? err.message : 'Некоректний шлях до файлу.';
    }

    const recoverySourcePath = !existsOnDisk ? backupFiles.get(media.filename) : undefined;
    const item = classifyMediaRecoveryStatus({
      media,
      existsOnDisk,
      readable,
      integrityOk,
      integrityError,
      sizeBytesOnDisk,
      pathConfigValid: pathConfigOk,
      recoverySourcePath,
      referenceContext: refMap.get(media.id),
      projectExists: projectIds.has(media.projectId),
    });

    if (media.sha256) {
      item.sha256Expected = media.sha256;
      item.sha256Actual = sha256Actual;
      item.hashMatched = hashMatched;
    }

    records.push(item);
  }

  const cleanupReport = scanMediaStorageCleanup();
  const backups = listStorageBackups();

  return {
    scannedAt: new Date().toISOString(),
    configuredMediaDir,
    resolvedMediaDir,
    dbPath,
    pathConfigOk,
    pathConfigIssue,
    totalDbMediaRecords: db.mediaFiles.length,
    validFilesOnDisk: records.filter((r) => r.classification === 'ok').length,
    corruptedFilesOnDisk: records.filter((r) => r.classification === 'corrupted_file').length,
    missingFilesCount: records.filter((r) => !r.existsOnDisk).length,
    recoverableCount: records.filter((r) => r.classification === 'recoverable').length,
    missingRegeneratableCount: records.filter((r) => r.classification === 'missing_regeneratable').length,
    missingUnrecoverableCount: records.filter((r) => r.classification === 'missing_unrecoverable').length,
    invalidReferenceCount: records.filter((r) => r.classification === 'invalid_reference').length,
    unreferencedPhysicalFilesCount: cleanupReport.unreferencedFiles.length,
    records,
    backups,
  };
}

export function buildMediaHealthLookupSync(): Record<
  string,
  {
    existsOnDisk: boolean;
    sizeBytesOnDisk: number;
    integrityOk: boolean;
    integrityError?: string;
    classification: MediaHealthInfo['classification'];
  }
> {
  const db = loadDb();
  const backupFiles = indexBackupRecoveryFiles();
  const refMap = collectMediaReferenceContexts({
    projects: db.projects,
    artifacts: db.artifacts,
  });
  const projectIds = new Set(db.projects.map((p) => p.id));
  const out: Record<
    string,
    {
      existsOnDisk: boolean;
      sizeBytesOnDisk: number;
      integrityOk: boolean;
      integrityError?: string;
      classification: MediaHealthInfo['classification'];
    }
  > = {};

  for (const media of db.mediaFiles) {
    let existsOnDisk = false;
    let sizeBytesOnDisk = 0;
    let integrityOk = false;
    let integrityError: string | undefined;
    try {
      const p = resolveSafeMediaPath(media.filename);
      if (fs.existsSync(p)) {
        const st = fs.statSync(p);
        if (st.isFile() && st.size > 0) {
          existsOnDisk = true;
          sizeBytesOnDisk = st.size;
          integrityOk = true;
          if (media.kind === 'image' || media.mimeType?.startsWith('image/')) {
            const fd = fs.openSync(p, 'r');
            try {
              const head = new Uint8Array(128);
              const readBytes = fs.readSync(fd, head, 0, 128, 0);
              const sig = detectImageBufferSignature(head.subarray(0, readBytes));
              if (!sig.valid) {
                integrityOk = false;
                integrityError = sig.reason;
              }
            } finally {
              fs.closeSync(fd);
            }
          } else if (media.filename.toLowerCase().endsWith('.wav')) {
            const fd = fs.openSync(p, 'r');
            try {
              const head = new Uint8Array(16);
              const readBytes = fs.readSync(fd, head, 0, 16, 0);
              const sig = detectWavBufferSignature(head.subarray(0, readBytes));
              if (!sig.valid) {
                integrityOk = false;
                integrityError = sig.reason;
              }
            } finally {
              fs.closeSync(fd);
            }
          }

          if (integrityOk && media.sha256) {
            const actual = computeFileSha256(p);
            if (actual !== media.sha256) {
              integrityOk = false;
              integrityError = 'Невідповідність SHA-256 контрольної суми.';
            }
          }
        }
      }
    } catch (e) {
      existsOnDisk = false;
      integrityOk = false;
      integrityError = e instanceof Error ? e.message : String(e);
    }
    const recoverySourcePath = !existsOnDisk ? backupFiles.get(media.filename) : undefined;
    const classified = classifyMediaRecoveryStatus({
      media,
      existsOnDisk,
      readable: existsOnDisk,
      integrityOk,
      integrityError,
      sizeBytesOnDisk,
      pathConfigValid: true,
      recoverySourcePath,
      referenceContext: refMap.get(media.id),
      projectExists: projectIds.has(media.projectId),
    });
    out[media.id] = {
      existsOnDisk,
      sizeBytesOnDisk,
      integrityOk,
      integrityError,
      classification: classified.classification,
    };
  }
  return out;
}
