import {
  ArtifactRecord,
  MediaFileRecord,
  MediaHealthInfo,
  ModuleId,
  ProducerArtifactPayload,
  ProjectRecord,
  StorageRecoveryClassification,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from './contracts';

export function detectImageBufferSignature(buf: Uint8Array): {
  valid: boolean;
  format?: 'png' | 'jpeg' | 'webp' | 'gif' | 'svg';
  reason?: string;
} {
  if (!buf || buf.length < 4) {
    return { valid: false, reason: 'Порожній або занадто малий буфер зображення.' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { valid: true, format: 'png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { valid: true, format: 'jpeg' };
  }
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { valid: true, format: 'gif' };
  }
  // WEBP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { valid: true, format: 'webp' };
  }
  // SVG text check
  const headText = new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, 128)).trimStart();
  if (headText.startsWith('<svg') || headText.startsWith('<?xml')) {
    return { valid: true, format: 'svg' };
  }

  return { valid: false, reason: 'Сигнатура файлу не відповідає PNG/JPEG/WEBP/GIF/SVG.' };
}

export function detectWavBufferSignature(buf: Uint8Array): { valid: boolean; reason?: string } {
  if (!buf || buf.length < 12) {
    return { valid: false, reason: 'Занадто малий WAV-буфер.' };
  }
  const riff = buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46;
  const wave = buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45;
  if (!riff || !wave) {
    return { valid: false, reason: 'Заголовок WAV не містить RIFF/WAVE.' };
  }
  return { valid: true };
}

export interface MediaReferenceContext {
  linkedModules: ModuleId[];
  linkedArtifactIds: string[];
  linkedVersionIds: string[];
  sceneIndices: number[];
  hasApprovedStoryScript: boolean;
}

export function collectMediaReferenceContexts(params: {
  projects: ProjectRecord[];
  artifacts: ArtifactRecord[];
}): Map<string, MediaReferenceContext> {
  const map = new Map<string, MediaReferenceContext>();
  const approvedStoryProjects = new Set(
    params.projects
      .filter((p) => p.stages?.story_lab?.status === 'Approved')
      .map((p) => p.id)
  );

  const ensureEntry = (mediaId: string, projectId: string): MediaReferenceContext => {
    let entry = map.get(mediaId);
    if (!entry) {
      entry = {
        linkedModules: [],
        linkedArtifactIds: [],
        linkedVersionIds: [],
        sceneIndices: [],
        hasApprovedStoryScript: approvedStoryProjects.has(projectId),
      };
      map.set(mediaId, entry);
    }
    return entry;
  };

  const linkMedia = (
    mediaId: string | undefined,
    art: ArtifactRecord,
    versionId: string,
    sceneIndex?: number
  ) => {
    if (!mediaId) return;
    const entry = ensureEntry(mediaId, art.projectId);
    if (!entry.linkedModules.includes(art.moduleId)) entry.linkedModules.push(art.moduleId);
    if (!entry.linkedArtifactIds.includes(art.artifactId)) entry.linkedArtifactIds.push(art.artifactId);
    if (!entry.linkedVersionIds.includes(versionId)) entry.linkedVersionIds.push(versionId);
    if (typeof sceneIndex === 'number' && !entry.sceneIndices.includes(sceneIndex)) {
      entry.sceneIndices.push(sceneIndex);
    }
  };

  for (const art of params.artifacts) {
    for (const ver of art.versions) {
      const payload = ver.payload as unknown;
      if (!payload || typeof payload !== 'object') continue;

      if (art.moduleId === 'voice_studio') {
        const vp = payload as VoiceArtifactPayload;
        for (const seg of vp.segments || []) {
          linkMedia(seg.mediaFileId, art, ver.versionId, seg.sceneIndex);
        }
        if (vp.combinedMediaFileId) {
          linkMedia(vp.combinedMediaFileId, art, ver.versionId);
        }
      } else if (art.moduleId === 'visual_studio') {
        const vis = payload as VisualArtifactPayload;
        for (const item of vis.items || []) {
          linkMedia(item.mediaFileId, art, ver.versionId, item.sceneIndex);
        }
      } else if (art.moduleId === 'ai_producer') {
        const prod = payload as ProducerArtifactPayload;
        if (prod.renderedVideoFileId) {
          linkMedia(prod.renderedVideoFileId, art, ver.versionId);
        }
        for (const clip of prod.clips || []) {
          linkMedia(clip.mediaFileId, art, ver.versionId, clip.sceneIndex);
        }
      } else {
        const serialized = JSON.stringify(payload);
        const matches = serialized.match(/med_[a-zA-Z0-9_-]+/g) || [];
        for (const id of matches) {
          linkMedia(id, art, ver.versionId);
        }
      }
    }
  }

  return map;
}

export function classifyMediaRecoveryStatus(params: {
  media: MediaFileRecord;
  existsOnDisk: boolean;
  readable: boolean;
  integrityOk: boolean;
  integrityError?: string;
  sizeBytesOnDisk?: number;
  pathConfigValid: boolean;
  recoverySourcePath?: string;
  referenceContext?: MediaReferenceContext;
  projectExists: boolean;
}): MediaHealthInfo {
  const ctx: MediaReferenceContext = params.referenceContext || {
    linkedModules: [],
    linkedArtifactIds: [],
    linkedVersionIds: [],
    sceneIndices: [],
    hasApprovedStoryScript: false,
  };

  let classification: StorageRecoveryClassification;
  let recommendedAction: string;

  if (!params.pathConfigValid) {
    classification = 'path_config_error';
    recommendedAction = 'Перевірте налаштування каталогу data/media та права доступу до файлової системи.';
  } else if (params.existsOnDisk && params.readable && params.integrityOk) {
    classification = 'ok';
    recommendedAction = 'Файл валідний на диску.';
  } else if (params.existsOnDisk && (!params.readable || !params.integrityOk)) {
    classification = 'corrupted_file';
    recommendedAction =
      params.media.kind === 'video'
        ? 'Файл пошкоджений на диску; перерендеріть фінальне відео у AI Producer.'
        : 'Файл пошкоджений на диску; перегенеруйте його у відповідному модулі.';
  } else if (params.recoverySourcePath) {
    classification = 'recoverable';
    recommendedAction = `Знайдено резервну копію (${params.recoverySourcePath}); можна відновити без регенерації.`;
  } else if (!params.projectExists || (ctx.linkedArtifactIds.length === 0 && !params.media.url)) {
    classification = 'invalid_reference';
    recommendedAction =
      'Запис не прив’язаний до активного артефакту або проєкту. Безпечно очистити запис або перевірити історію.';
  } else if (
    params.media.kind === 'audio' ||
    params.media.kind === 'image' ||
    params.media.kind === 'video' ||
    ctx.linkedModules.includes('voice_studio') ||
    ctx.linkedModules.includes('visual_studio') ||
    ctx.linkedModules.includes('ai_producer')
  ) {
    classification = 'missing_regeneratable';
    if (params.media.kind === 'video' || ctx.linkedModules.includes('ai_producer')) {
      recommendedAction =
        'Фізичний MP4 відсутній у data/media. Спочатку відновіть аудіо/візуал, потім перерендеріть у AI Producer.';
    } else if (params.media.kind === 'audio' || ctx.linkedModules.includes('voice_studio')) {
      recommendedAction =
        'Аудіофайл відсутній у data/media. Відкрийте Voice Studio та натисніть «Згенерувати відсутні сцени».';
    } else {
      recommendedAction =
        'Зображення відсутнє у data/media. Відкрийте Visual Studio та перегенеруйте відсутні сцени.';
    }
  } else {
    classification = 'missing_unrecoverable';
    recommendedAction =
      'Зовнішній або завантажений файл відсутній у data/media і не має локального джерела відновлення. Завантажте файл повторно.';
  }

  return {
    mediaFileId: params.media.id,
    filename: params.media.filename,
    kind: params.media.kind,
    projectId: params.media.projectId,
    existsOnDisk: params.existsOnDisk,
    readable: params.readable,
    integrityOk: params.integrityOk,
    integrityError: params.integrityError,
    sizeBytesInDb: params.media.sizeBytes,
    sizeBytesOnDisk: params.sizeBytesOnDisk,
    classification,
    linkedModules: ctx.linkedModules,
    linkedArtifactIds: ctx.linkedArtifactIds,
    linkedVersionIds: ctx.linkedVersionIds,
    sceneIndices: ctx.sceneIndices,
    recoverySourcePath: params.recoverySourcePath,
    recommendedAction,
  };
}
