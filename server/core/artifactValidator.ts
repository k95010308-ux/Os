import fs from 'node:fs';
import {
  ArtifactRecord,
  MediaFileRecord,
  ModuleId,
  ModuleMode,
  ProducerArtifactPayload,
  ProjectRecord,
  ThumbnailArtifactPayload,
  VisualArtifactPayload,
} from '../../src/shared/contracts';
import {
  ArtifactValidationResult,
  validateModuleArtifactForApproval,
} from '../../src/shared/artifactValidation';
import { detectImageBufferSignature } from '../../src/shared/storageRecoveryLogic';
import { MODULE_CONTRACTS } from '../../src/shared/workflowLogic';
import { probeMediaFile } from '../media/mediaProcessor';
import { CreatorOsDatabase, resolveSafeMediaPath } from './storage';

export function checkMediaFileDiskStatus(
  mediaFiles: MediaFileRecord[],
  mediaFileId: string
): { exists: boolean; sizeBytes: number } {
  const record = mediaFiles.find((m) => m.id === mediaFileId);
  if (!record) return { exists: false, sizeBytes: 0 };
  try {
    const fullPath = resolveSafeMediaPath(record.filename);
    if (!fs.existsSync(fullPath)) return { exists: false, sizeBytes: 0 };
    const stat = fs.statSync(fullPath);
    return { exists: stat.isFile() && stat.size > 0, sizeBytes: stat.size };
  } catch {
    return { exists: false, sizeBytes: 0 };
  }
}

export async function validateModuleApprovalServerSide(params: {
  db: CreatorOsDatabase;
  project: ProjectRecord;
  moduleId: ModuleId;
  payload: unknown;
  versionMeta?: {
    createdByMode?: ModuleMode;
    providerId?: string;
    modelId?: string;
    modelUsed?: string;
    attributionStatus?: string;
  };
}): Promise<ArtifactValidationResult> {
  const { db, project, moduleId, payload, versionMeta } = params;
  const projectArtifacts: ArtifactRecord[] = db.artifacts.filter((a) => a.projectId === project.id);

  const result = validateModuleArtifactForApproval({
    moduleId,
    project,
    payload,
    existingMediaFiles: db.mediaFiles,
    mediaFileExistsOnDisk: (id) => checkMediaFileDiskStatus(db.mediaFiles, id),
    projectArtifacts,
    versionMeta,
  });

  const contract = MODULE_CONTRACTS[moduleId];
  if (contract && contract.dependencies.length > 0 && project.stages) {
    for (const depId of contract.dependencies) {
      const depStage = project.stages[depId];
      const depContract = MODULE_CONTRACTS[depId];
      const depArtifact = projectArtifacts.find((a) => a.moduleId === depId);
      const satisfied =
        depStage?.status === 'Approved' ||
        depStage?.status === 'Completed' ||
        Boolean(depContract?.optional && depStage?.status === 'Skipped') ||
        Boolean(depArtifact?.approvedVersionId);
      if (!satisfied) {
        result.valid = false;
        result.errors.push(
          `${contract.name}: спершу необхідно затвердити обов’язковий попередній етап "${depContract?.name || depId}".`
        );
        result.missingItems.push(`dependency_${depId}`);
      }
    }
  }

  if (moduleId === 'voice_studio' && result.valid && payload && typeof payload === 'object') {
    const voice = payload as { segments?: Array<{ sceneIndex: number; voiceoverEnabled?: boolean; text?: string; mediaFileId?: string }> };
    for (const seg of voice.segments || []) {
      if (seg.voiceoverEnabled === false || !seg.text?.trim()) continue;
      if (!seg.mediaFileId) continue;
      const rec = db.mediaFiles.find((m) => m.id === seg.mediaFileId);
      if (!rec) continue;
      try {
        const probe = await probeMediaFile(resolveSafeMediaPath(rec.filename));
        if (!probe.hasAudio || probe.durationSec <= 0) {
          result.valid = false;
          result.errors.push(
            `Voice Studio: аудіофайл сцени #${seg.sceneIndex} ("${rec.filename}") не пройшов FFprobe-перевірку (відсутній аудіопотік або 0с).`
          );
          result.missingItems.push(`scene_${seg.sceneIndex}_ffprobe`);
        }
      } catch (err) {
        result.valid = false;
        result.errors.push(
          `Voice Studio: не вдалося перевірити аудіо сцени #${seg.sceneIndex} через FFprobe (${err instanceof Error ? err.message : 'error'}).`
        );
        result.missingItems.push(`scene_${seg.sceneIndex}_ffprobe`);
      }
    }
  }

  if (moduleId === 'visual_studio' && result.valid && payload && typeof payload === 'object') {
    const visual = payload as VisualArtifactPayload;
    for (const item of visual.items || []) {
      if (!item.mediaFileId) continue;
      const rec = db.mediaFiles.find((m) => m.id === item.mediaFileId);
      if (!rec || !rec.mimeType.startsWith('image/')) continue;
      try {
        const p = resolveSafeMediaPath(rec.filename);
        const head = Buffer.alloc(16);
        const fd = fs.openSync(p, 'r');
        try {
          fs.readSync(fd, head, 0, 16, 0);
        } finally {
          fs.closeSync(fd);
        }
        const sig = detectImageBufferSignature(head);
        if (!sig.valid) {
          result.valid = false;
          result.errors.push(`Visual Studio: зображення сцени #${item.sceneIndex} ("${rec.filename}") пошкоджене (невалідний заголовок зображення).`);
          result.missingItems.push(`scene_${item.sceneIndex}_image_header`);
        }
      } catch {
        result.valid = false;
        result.errors.push(`Visual Studio: не вдалося прочитати зображення сцени #${item.sceneIndex} на диску.`);
        result.missingItems.push(`scene_${item.sceneIndex}_read`);
      }
    }
  }

  if (moduleId === 'thumbnail_studio' && result.valid && payload && typeof payload === 'object') {
    const thumb = payload as ThumbnailArtifactPayload;
    if (thumb.mediaFileId) {
      const rec = db.mediaFiles.find((m) => m.id === thumb.mediaFileId);
      if (rec) {
        try {
          const p = resolveSafeMediaPath(rec.filename);
          const head = Buffer.alloc(16);
          const fd = fs.openSync(p, 'r');
          try {
            fs.readSync(fd, head, 0, 16, 0);
          } finally {
            fs.closeSync(fd);
          }
          const sig = detectImageBufferSignature(head);
          if (!sig.valid) {
            result.valid = false;
            result.errors.push(`Thumbnail Studio: обкладинка "${rec.filename}" має пошкоджений формат файлу.`);
            result.missingItems.push('thumbnail_header');
          }
        } catch {
          result.valid = false;
          result.errors.push('Thumbnail Studio: не вдалося прочитати файл обкладинки на диску.');
          result.missingItems.push('thumbnail_read');
        }
      }
    }
  }

  if (moduleId === 'ai_producer' && result.valid && payload && typeof payload === 'object') {
    const prod = payload as ProducerArtifactPayload;
    if (prod.renderedVideoFileId) {
      const rec = db.mediaFiles.find((m) => m.id === prod.renderedVideoFileId);
      if (rec) {
        try {
          const probe = await probeMediaFile(resolveSafeMediaPath(rec.filename));
          if (!probe.hasVideo || probe.durationSec <= 0) {
            result.valid = false;
            result.errors.push(
              `AI Producer: фінальний файл "${rec.filename}" не пройшов перевірку FFprobe (відсутній відеопотік або нульова тривалість).`
            );
            result.missingItems.push('rendered_video_integrity');
          }
          const hasAudioClips =
            Array.isArray(prod.clips) &&
            prod.clips.some(
              (c) => ['voice', 'music', 'ambience', 'sfx'].includes(c.track) && Boolean(c.mediaFileId)
            );
          if (hasAudioClips && !probe.hasAudio) {
            result.valid = false;
            result.errors.push(
              `AI Producer: фінальний файл "${rec.filename}" не містить аудіодоріжки, попри наявність аудіокліпів.`
            );
            result.missingItems.push('rendered_video_audio_stream');
          }
        } catch (err) {
          result.valid = false;
          result.errors.push(
            `AI Producer: не вдалося перевірити цілісність відео через FFprobe (${err instanceof Error ? err.message : 'error'}).`
          );
          result.missingItems.push('rendered_video_ffprobe');
        }
      }
    }
  }

  return result;
}
