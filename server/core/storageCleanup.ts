import fs from 'node:fs';
import path from 'node:path';
import { getMediaRoot, loadDb, resolveSafeMediaPath } from './storage';

export interface MediaCleanupEntry {
  filename: string;
  sizeBytes: number;
  modifiedAt: string;
  category: 'temp_artifact' | 'orphaned_historical';
  reason: string;
}

export interface MediaStorageScanReport {
  scannedAt: string;
  mediaRoot: string;
  totalDiskFiles: number;
  totalDiskBytes: number;
  referencedCount: number;
  missingDbFiles: Array<{ id: string; filename: string; projectId: string; kind: string }>;
  unreferencedFiles: MediaCleanupEntry[];
  reclaimableBytes: number;
}

function collectAllReferencedMediaTokens(): { ids: Set<string>; filenames: Set<string> } {
  const db = loadDb();
  const ids = new Set<string>();
  const filenames = new Set<string>();

  for (const media of db.mediaFiles) {
    if (media.id) ids.add(media.id);
    if (media.filename) filenames.add(media.filename);
  }

  for (const job of db.jobs) {
    if (job.outputMediaFileId) ids.add(job.outputMediaFileId);
    if (job.outputMediaUrl) filenames.add(path.basename(job.outputMediaUrl));
    if (job.intermediateArtifacts) {
      for (const item of job.intermediateArtifacts) {
        filenames.add(path.basename(item));
      }
    }
  }

  // Scan ALL historical artifact versions — never mark files referenced by any saved version as orphaned
  for (const art of db.artifacts) {
    for (const ver of art.versions) {
      const jsonStr = JSON.stringify(ver.payload || {});
      const idMatches = jsonStr.match(/med_[a-zA-Z0-9_-]+/g) || [];
      for (const m of idMatches) ids.add(m);
      const urlMatches = jsonStr.match(/\/api\/media\/([^"\\\s]+)/g) || [];
      for (const u of urlMatches) filenames.add(path.basename(u));
    }
  }

  return { ids, filenames };
}

export function scanMediaStorageCleanup(): MediaStorageScanReport {
  const db = loadDb();
  const mediaRoot = getMediaRoot();
  const { ids, filenames } = collectAllReferencedMediaTokens();

  const missingDbFiles = db.mediaFiles
    .filter((m) => {
      try {
        const p = resolveSafeMediaPath(m.filename);
        return !fs.existsSync(p) || fs.statSync(p).size === 0;
      } catch {
        return true;
      }
    })
    .map((m) => ({
      id: m.id,
      filename: m.filename,
      projectId: m.projectId,
      kind: m.kind,
    }));

  const diskEntries = fs.existsSync(mediaRoot)
    ? fs.readdirSync(mediaRoot, { withFileTypes: true }).filter((d) => d.isFile())
    : [];

  let totalDiskBytes = 0;
  let referencedCount = 0;
  const unreferencedFiles: MediaCleanupEntry[] = [];

  for (const entry of diskEntries) {
    const fullPath = path.join(mediaRoot, entry.name);
    const stat = fs.statSync(fullPath);
    totalDiskBytes += stat.size;

    const isReferencedByFilename = filenames.has(entry.name);
    const medPrefix = entry.name.match(/^(med_[a-zA-Z0-9_-]+)/)?.[1];
    const isReferencedById = medPrefix ? ids.has(medPrefix) : false;

    if (isReferencedByFilename || isReferencedById) {
      referencedCount += 1;
      continue;
    }

    const isTemp =
      entry.name.startsWith('tts_probe_') ||
      entry.name.startsWith('render_sub_') ||
      entry.name.startsWith('synth_') ||
      entry.name.startsWith('proc_') ||
      entry.name.startsWith('merged_') ||
      entry.name.startsWith('render_') ||
      stat.size === 0;

    unreferencedFiles.push({
      filename: entry.name,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      category: isTemp ? 'temp_artifact' : 'orphaned_historical',
      reason: isTemp
        ? 'Тимчасовий або перерваний файл обробки/рендеру без запису в mediaFiles або версіях артефактів.'
        : 'Файл на диску не знайдено в таблиці mediaFiles та історії версій артефактів (можливо історичний залишок).',
    });
  }

  const reclaimableBytes = unreferencedFiles.reduce((acc, f) => acc + f.sizeBytes, 0);

  return {
    scannedAt: new Date().toISOString(),
    mediaRoot,
    totalDiskFiles: diskEntries.length,
    totalDiskBytes,
    referencedCount,
    missingDbFiles,
    unreferencedFiles: unreferencedFiles.sort((a, b) => b.sizeBytes - a.sizeBytes),
    reclaimableBytes,
  };
}

export function executeSafeMediaCleanup(confirmedFilenames: string[]): {
  deleted: string[];
  skipped: Array<{ filename: string; reason: string }>;
  freedBytes: number;
} {
  const scan = scanMediaStorageCleanup();
  const allowedSet = new Set(scan.unreferencedFiles.map((f) => f.filename));
  const sizeMap = new Map(scan.unreferencedFiles.map((f) => [f.filename, f.sizeBytes]));

  const deleted: string[] = [];
  const skipped: Array<{ filename: string; reason: string }> = [];
  let freedBytes = 0;

  for (const name of confirmedFilenames) {
    const clean = path.basename(String(name || ''));
    if (!allowedSet.has(clean)) {
      skipped.push({
        filename: name,
        reason: 'Файл використовується проєктом/історією версій або не існує — видалення заблоковано.',
      });
      continue;
    }
    try {
      const fullPath = resolveSafeMediaPath(clean);
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
        deleted.push(clean);
        freedBytes += sizeMap.get(clean) || 0;
      }
    } catch (err) {
      skipped.push({
        filename: clean,
        reason: err instanceof Error ? err.message : 'Помилка файлової системи',
      });
    }
  }

  return { deleted, skipped, freedBytes };
}
