import fs from 'node:fs';
import path from 'node:path';
import { ModuleId } from '../../src/shared/contracts';
import { emitPlatformEvent } from './eventBus';
import {
  getMediaRoot,
  loadDb,
  resetDbCache,
  resolveSafeMediaPath,
  saveDb,
} from './storage';

export interface ClearLibraryDependencyRecord {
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

export interface ClearLibraryPreview {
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
  blockedRecords: ClearLibraryDependencyRecord[];
  preservedSummary: string[];
}

export interface ClearLibraryExecutionResult {
  clearedAt: string;
  includeProjectLinked: boolean;
  deletedMediaCount: number;
  deletedArtifactsCount: number;
  deletedPhysicalFilesCount: number;
  freedBytes: number;
  resetProjectStagesCount: number;
  skippedRecords: ClearLibraryDependencyRecord[];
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

function isMediaFilenameSafeAndInsideRoot(filename: string, mediaRoot: string): { safe: boolean; fullPath?: string; reason?: string } {
  if (!filename || typeof filename !== 'string') {
    return { safe: false, reason: 'Порожній шлях до медіафайлу.' };
  }
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return { safe: false, reason: 'Небезпечний шлях до медіафайлу (path traversal / підкаталог заборонено).' };
  }
  try {
    const resolved = resolveSafeMediaPath(filename);
    const normalizedRoot = path.resolve(mediaRoot);
    if (!resolved.startsWith(normalizedRoot + path.sep)) {
      return { safe: false, reason: 'Шлях до файлу виходить за межі безпечного каталогу data/media.' };
    }
    return { safe: true, fullPath: resolved };
  } catch (err) {
    return {
      safe: false,
      reason: err instanceof Error ? err.message : 'Некоректний шлях у сховищі.',
    };
  }
}

function extractMediaTokensFromPayload(payload: unknown): { ids: Set<string>; filenames: Set<string> } {
  const ids = new Set<string>();
  const filenames = new Set<string>();
  const jsonStr = JSON.stringify(payload || {});
  const idMatches = jsonStr.match(/med_[a-zA-Z0-9_-]+/g) || [];
  for (const m of idMatches) ids.add(m);
  const urlMatches = jsonStr.match(/\/api\/media\/([^"\\\s]+)/g) || [];
  for (const u of urlMatches) filenames.add(path.basename(u));
  return { ids, filenames };
}

interface InternalPlan {
  preview: ClearLibraryPreview;
  deletableArtifactIds: Set<string>;
  deletableMediaIds: Set<string>;
  deletablePhysicalFiles: Array<{ filename: string; fullPath: string; sizeBytes: number; mediaIds: string[] }>;
  affectedProjectStages: Array<{ projectId: string; moduleId: ModuleId; artifactId: string }>;
}

function buildClearLibraryPlan(includeProjectLinked: boolean): InternalPlan {
  const db = loadDb();
  const mediaRoot = getMediaRoot();
  let storagePathValid = false;
  try {
    storagePathValid = fs.existsSync(mediaRoot) && fs.statSync(mediaRoot).isDirectory();
  } catch {
    storagePathValid = false;
  }

  const projectMap = new Map(db.projects.map((p) => [p.id, p]));
  const activeJobs = db.jobs.filter((j) =>
    j.status === 'queued' || j.status === 'running' || j.status === 'processing' || j.status === 'paused'
  );

  const activeJobMediaIds = new Set<string>();
  const activeJobFilenames = new Set<string>();
  const activeJobModuleKeys = new Set<string>();

  for (const job of activeJobs) {
    if (job.projectId && job.moduleId) {
      activeJobModuleKeys.add(`${job.projectId}:${job.moduleId}`);
    }
    if (job.outputMediaFileId) activeJobMediaIds.add(job.outputMediaFileId);
    if (job.outputMediaUrl) activeJobFilenames.add(path.basename(job.outputMediaUrl));
    for (const item of job.intermediateArtifacts || []) {
      activeJobFilenames.add(path.basename(item));
    }
    const inputTokens = extractMediaTokensFromPayload(job.inputPayload);
    for (const id of inputTokens.ids) activeJobMediaIds.add(id);
    for (const fn of inputTokens.filenames) activeJobFilenames.add(fn);
  }

  // Approved/Completed project stage artifact & media dependencies
  const approvedArtifactProjectMap = new Map<string, { projectId: string; projectTitle: string; moduleId: ModuleId }>();
  const approvedMediaIdProjectMap = new Map<string, { projectId: string; projectTitle: string; moduleId: ModuleId }>();
  const approvedFilenameProjectMap = new Map<string, { projectId: string; projectTitle: string; moduleId: ModuleId }>();

  for (const project of db.projects) {
    for (const [modKey, stage] of Object.entries(project.stages || {})) {
      const moduleId = modKey as ModuleId;
      if (stage.status !== 'Approved' && stage.status !== 'Completed') continue;

      const art = db.artifacts.find(
        (a) =>
          a.projectId === project.id &&
          a.moduleId === moduleId &&
          (!stage.approvedArtifactId || a.artifactId === stage.approvedArtifactId)
      );
      if (!art) continue;

      const refMeta = { projectId: project.id, projectTitle: project.title, moduleId };
      approvedArtifactProjectMap.set(art.artifactId, refMeta);

      const targetVersionId = stage.approvedVersionId || art.approvedVersionId || art.activeVersionId;
      const ver = art.versions.find((v) => v.versionId === targetVersionId) || art.versions[0];
      if (ver) {
        const tokens = extractMediaTokensFromPayload(ver.payload);
        for (const id of tokens.ids) approvedMediaIdProjectMap.set(id, refMeta);
        for (const fn of tokens.filenames) approvedFilenameProjectMap.set(fn, refMeta);
      }
    }
  }

  const blockedRecords: ClearLibraryDependencyRecord[] = [];
  const deletableArtifactIds = new Set<string>();
  const keptArtifactMediaIds = new Set<string>();
  const keptArtifactFilenames = new Set<string>();
  const affectedProjectStages: Array<{ projectId: string; moduleId: ModuleId; artifactId: string }> = [];

  for (const art of db.artifacts) {
    const projectTitle = projectMap.get(art.projectId)?.title;
    const isActiveJobArt = activeJobModuleKeys.has(`${art.projectId}:${art.moduleId}`);
    if (isActiveJobArt) {
      blockedRecords.push({
        entityType: 'artifact',
        id: art.artifactId,
        label: `${art.moduleId} (${art.type})`,
        projectId: art.projectId,
        projectTitle,
        moduleId: art.moduleId,
        reason: 'Використовується активним або призупиненим фоновим завданням.',
        blockingCategory: 'active_job',
        overridable: false,
      });
      for (const ver of art.versions) {
        const tokens = extractMediaTokensFromPayload(ver.payload);
        for (const id of tokens.ids) keptArtifactMediaIds.add(id);
        for (const fn of tokens.filenames) keptArtifactFilenames.add(fn);
      }
      continue;
    }

    const approvedRef = approvedArtifactProjectMap.get(art.artifactId);
    if (approvedRef && !includeProjectLinked) {
      blockedRecords.push({
        entityType: 'artifact',
        id: art.artifactId,
        label: `${art.moduleId} (${art.type})`,
        projectId: approvedRef.projectId,
        projectTitle: approvedRef.projectTitle,
        moduleId: approvedRef.moduleId,
        reason: `Затверджений етап «${approvedRef.moduleId}» у проєкті «${approvedRef.projectTitle}» посилається на цей артефакт.`,
        blockingCategory: 'approved_project_stage',
        overridable: true,
      });
      for (const ver of art.versions) {
        const tokens = extractMediaTokensFromPayload(ver.payload);
        for (const id of tokens.ids) keptArtifactMediaIds.add(id);
        for (const fn of tokens.filenames) keptArtifactFilenames.add(fn);
      }
      continue;
    }

    if (approvedRef && includeProjectLinked) {
      affectedProjectStages.push({
        projectId: approvedRef.projectId,
        moduleId: approvedRef.moduleId,
        artifactId: art.artifactId,
      });
    }
    deletableArtifactIds.add(art.artifactId);
  }

  const deletableMediaIds = new Set<string>();
  const keptMediaFilenames = new Set<string>();
  const candidateFiles = new Map<string, { fullPath: string; sizeBytes: number; mediaIds: string[] }>();

  for (const media of db.mediaFiles) {
    const projectTitle = projectMap.get(media.projectId)?.title;
    const pathCheck = isMediaFilenameSafeAndInsideRoot(media.filename, mediaRoot);

    if (!pathCheck.safe || !pathCheck.fullPath) {
      blockedRecords.push({
        entityType: 'media',
        id: media.id,
        label: media.filename || media.id,
        projectId: media.projectId,
        projectTitle,
        reason: pathCheck.reason || 'Небезпечний шлях у сховищі.',
        blockingCategory: 'unsafe_path',
        overridable: false,
      });
      continue;
    }

    if (
      activeJobMediaIds.has(media.id) ||
      activeJobFilenames.has(media.filename) ||
      keptArtifactMediaIds.has(media.id) ||
      keptArtifactFilenames.has(media.filename)
    ) {
      const isActiveJob = activeJobMediaIds.has(media.id) || activeJobFilenames.has(media.filename);
      const approvedRef = approvedMediaIdProjectMap.get(media.id) || approvedFilenameProjectMap.get(media.filename);
      blockedRecords.push({
        entityType: 'media',
        id: media.id,
        label: media.filename,
        projectId: approvedRef?.projectId ?? media.projectId,
        projectTitle: approvedRef?.projectTitle ?? projectTitle,
        moduleId: approvedRef?.moduleId,
        reason: isActiveJob
          ? 'Медіафайл задіяний в активному або призупиненому фоновому завданні.'
          : `Медіафайл використовується захищеним артефактом проєкту «${approvedRef?.projectTitle || projectTitle || media.projectId}».`,
        blockingCategory: isActiveJob ? 'active_job' : 'approved_project_stage',
        overridable: !isActiveJob,
      });
      keptMediaFilenames.add(media.filename);
      continue;
    }

    const approvedMediaRef =
      approvedMediaIdProjectMap.get(media.id) || approvedFilenameProjectMap.get(media.filename);
    if (approvedMediaRef && !includeProjectLinked) {
      blockedRecords.push({
        entityType: 'media',
        id: media.id,
        label: media.filename,
        projectId: approvedMediaRef.projectId,
        projectTitle: approvedMediaRef.projectTitle,
        moduleId: approvedMediaRef.moduleId,
        reason: `Медіафайл прив’язаний до затвердженого етапу «${approvedMediaRef.moduleId}» у проєкті «${approvedMediaRef.projectTitle}».`,
        blockingCategory: 'approved_project_stage',
        overridable: true,
      });
      keptMediaFilenames.add(media.filename);
      continue;
    }

    deletableMediaIds.add(media.id);

    try {
      if (fs.existsSync(pathCheck.fullPath)) {
        const lstat = fs.lstatSync(pathCheck.fullPath);
        if (lstat.isFile() && !lstat.isSymbolicLink()) {
          const existing = candidateFiles.get(media.filename);
          if (existing) {
            existing.mediaIds.push(media.id);
          } else {
            candidateFiles.set(media.filename, {
              fullPath: pathCheck.fullPath,
              sizeBytes: lstat.size,
              mediaIds: [media.id],
            });
          }
        }
      }
    } catch {
      // Missing or unreadable file handled safely
    }
  }

  const deletablePhysicalFiles: InternalPlan['deletablePhysicalFiles'] = [];
  let deletableBytes = 0;
  for (const [filename, info] of candidateFiles.entries()) {
    if (
      keptMediaFilenames.has(filename) ||
      keptArtifactFilenames.has(filename) ||
      activeJobFilenames.has(filename)
    ) {
      continue;
    }
    deletablePhysicalFiles.push({
      filename,
      fullPath: info.fullPath,
      sizeBytes: info.sizeBytes,
      mediaIds: info.mediaIds,
    });
    deletableBytes += info.sizeBytes;
  }

  const projectLinkedBlockedCount = blockedRecords.filter(
    (r) => r.blockingCategory === 'approved_project_stage'
  ).length;
  const hardBlockedCount = blockedRecords.length - projectLinkedBlockedCount;

  return {
    preview: {
      scannedAt: new Date().toISOString(),
      includeProjectLinked,
      mediaRoot,
      storagePathValid,
      totalMediaFiles: db.mediaFiles.length,
      totalArtifacts: db.artifacts.length,
      totalProjects: db.projects.length,
      deletableMediaFilesCount: deletableMediaIds.size,
      deletableArtifactsCount: deletableArtifactIds.size,
      deletablePhysicalFilesCount: deletablePhysicalFiles.length,
      deletableBytes,
      projectLinkedBlockedCount,
      hardBlockedCount,
      blockedRecords,
      preservedSummary: [
        `Проєкти (${db.projects.length}) зберігаються як окремі сутності та НЕ видаляються.`,
        'Резервні копії у data/backups, налаштування платформи та конфігурація AI-провайдерів не видаляються.',
      ],
    },
    deletableArtifactIds,
    deletableMediaIds,
    deletablePhysicalFiles,
    affectedProjectStages,
  };
}

export function previewClearLibrary(options?: { includeProjectLinked?: boolean }): ClearLibraryPreview {
  return buildClearLibraryPlan(Boolean(options?.includeProjectLinked)).preview;
}

export function executeClearLibrary(params: {
  confirmationPhrase: string;
  includeProjectLinked?: boolean;
}): ClearLibraryExecutionResult {
  if (String(params.confirmationPhrase || '').trim() !== 'CLEAR LIBRARY') {
    throw new Error('Для підтвердження очищення бібліотеки введіть точну фразу: CLEAR LIBRARY');
  }

  const includeProjectLinked = Boolean(params.includeProjectLinked);
  const plan = buildClearLibraryPlan(includeProjectLinked);
  if (!plan.preview.storagePathValid) {
    throw new Error(`Каталог сховища медіафайлів недоступний або не є директорією: ${plan.preview.mediaRoot}`);
  }

  const mediaRoot = getMediaRoot();
  const normalizedRoot = path.resolve(mediaRoot);
  const failedDeletions: ClearLibraryExecutionResult['failedDeletions'] = [];
  const failedMediaIds = new Set<string>();
  let deletedPhysicalFilesCount = 0;
  let freedBytes = 0;

  for (const fileEntry of plan.deletablePhysicalFiles) {
    try {
      const resolved = path.resolve(fileEntry.fullPath);
      if (!resolved.startsWith(normalizedRoot + path.sep)) {
        throw new Error('Шлях до файлу виходить за межі data/media.');
      }
      if (fs.existsSync(resolved)) {
        const lstat = fs.lstatSync(resolved);
        if (!lstat.isFile() || lstat.isSymbolicLink()) {
          throw new Error('Цільовий об’єкт не є звичайним файлом.');
        }
        fs.unlinkSync(resolved);
        deletedPhysicalFilesCount += 1;
        freedBytes += fileEntry.sizeBytes;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Помилка видалення файлу з диска.';
      failedDeletions.push({
        entityType: 'physical_file',
        id: fileEntry.filename,
        filename: fileEntry.filename,
        reason,
      });
      for (const mId of fileEntry.mediaIds) {
        failedMediaIds.add(mId);
      }
    }
  }

  const db = loadDb();
  const artifactsBefore = db.artifacts.length;
  const mediaBefore = db.mediaFiles.length;

  db.artifacts = db.artifacts.filter((a) => !plan.deletableArtifactIds.has(a.artifactId));
  db.mediaFiles = db.mediaFiles.filter(
    (m) => !plan.deletableMediaIds.has(m.id) || failedMediaIds.has(m.id)
  );

  let resetProjectStagesCount = 0;
  if (includeProjectLinked && plan.affectedProjectStages.length > 0) {
    const now = new Date().toISOString();
    const affectedByProject = new Map<string, Set<ModuleId>>();
    for (const item of plan.affectedProjectStages) {
      const set = affectedByProject.get(item.projectId) || new Set<ModuleId>();
      set.add(item.moduleId);
      affectedByProject.set(item.projectId, set);
    }
    for (const proj of db.projects) {
      const modSet = affectedByProject.get(proj.id);
      if (!modSet) continue;
      for (const moduleId of modSet) {
        const st = proj.stages?.[moduleId];
        if (!st) continue;
        proj.stages[moduleId] = {
          ...st,
          status: 'Ready',
          approvedArtifactId: undefined,
          approvedVersionId: undefined,
          lastUpdatedAt: now,
        };
        resetProjectStagesCount += 1;
      }
      proj.updatedAt = now;
    }
  }

  const deletedArtifactsCount = Math.max(0, artifactsBefore - db.artifacts.length);
  const deletedMediaCount = Math.max(0, mediaBefore - db.mediaFiles.length);

  saveDb(db);
  resetDbCache();
  const verifiedDb = loadDb();

  let remainingPhysicalFilesCount = 0;
  for (const media of verifiedDb.mediaFiles) {
    const check = isMediaFilenameSafeAndInsideRoot(media.filename, mediaRoot);
    if (check.safe && check.fullPath && fs.existsSync(check.fullPath)) {
      remainingPhysicalFilesCount += 1;
    }
  }

  emitPlatformEvent({
    type: 'library.cleared',
    summary: `Очищено бібліотеку: видалено ${deletedMediaCount} медіазаписів, ${deletedArtifactsCount} артефактів і ${deletedPhysicalFilesCount} файлів на диску (${Math.round(freedBytes / 1024)} КБ). Проєктів збережено: ${verifiedDb.projects.length}.`,
  });

  const partialFailure = failedDeletions.length > 0 || plan.preview.blockedRecords.length > 0;
  const completeSuccess =
    failedDeletions.length === 0 &&
    plan.preview.blockedRecords.length === 0 &&
    verifiedDb.mediaFiles.length === 0 &&
    verifiedDb.artifacts.length === 0;

  return {
    clearedAt: new Date().toISOString(),
    includeProjectLinked,
    deletedMediaCount,
    deletedArtifactsCount,
    deletedPhysicalFilesCount,
    freedBytes,
    resetProjectStagesCount,
    skippedRecords: plan.preview.blockedRecords,
    failedDeletions,
    remainingMediaCount: verifiedDb.mediaFiles.length,
    remainingArtifactsCount: verifiedDb.artifacts.length,
    remainingPhysicalFilesCount,
    preservedProjectsCount: verifiedDb.projects.length,
    partialFailure,
    completeSuccess,
  };
}
