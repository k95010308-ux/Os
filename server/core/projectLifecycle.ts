import { emitPlatformEvent } from './eventBus';
import {
  isProjectDeleted,
  loadDb,
  resetDbCache,
  saveDb,
} from './storage';
import { removeJobsForProject } from './taskManager';

export interface DeleteProjectResult {
  deleted: true;
  deletedProjectId: string;
  deletedTitle: string;
  removedArtifactsCount: number;
  removedJobsCount: number;
  remainingProjectsCount: number;
  preservedMediaCount: number;
}

export function deleteProjectPersistently(projectId: string): DeleteProjectResult | null {
  const cleanId = String(projectId || '').trim();
  if (!cleanId) return null;

  const initialDb = loadDb();
  const target = initialDb.projects.find((p) => p.id === cleanId);
  if (!target) {
    return null;
  }

  // 1. Cancel and remove all background jobs & sync tasks snapshot for this project
  const removedJobsCount = removeJobsForProject(cleanId);

  // 2. Reload latest DB, record tombstone, remove project and its artifacts (preserve Library mediaFiles)
  const db = loadDb();
  const artifactsBefore = db.artifacts.length;
  const tombstones = new Set(db.deletedProjectIds || []);
  tombstones.add(cleanId);

  db.deletedProjectIds = Array.from(tombstones);
  db.projects = db.projects.filter((p) => p.id !== cleanId);
  db.artifacts = db.artifacts.filter((a) => a.projectId !== cleanId);
  const removedArtifactsCount = Math.max(0, artifactsBefore - db.artifacts.length);

  // 3. Persist atomically to disk
  saveDb(db);

  // 4. Verify on-disk persistence from fresh disk read (not stale cache)
  resetDbCache();
  const verifiedDb = loadDb();
  if (verifiedDb.projects.some((p) => p.id === cleanId) || !isProjectDeleted(verifiedDb, cleanId)) {
    throw new Error(`Помилка підтвердження видалення проєкту "${cleanId}" на диску.`);
  }

  emitPlatformEvent({
    type: 'project.deleted',
    projectId: cleanId,
    summary: `Остаточно видалено проєкт «${target.title}» (артефактів: ${removedArtifactsCount}, завдань: ${removedJobsCount}).`,
  });

  return {
    deleted: true,
    deletedProjectId: cleanId,
    deletedTitle: target.title,
    removedArtifactsCount,
    removedJobsCount,
    remainingProjectsCount: verifiedDb.projects.length,
    preservedMediaCount: verifiedDb.mediaFiles.length,
  };
}
