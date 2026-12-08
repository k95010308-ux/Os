import {
  ArtifactRecord,
  AuditReportPayload,
  MediaFileRecord,
  MetadataArtifactPayload,
  ModuleId,
  ModuleMode,
  ProducerArtifactPayload,
  ProjectRecord,
  PublicationPayload,
  ScriptArtifactPayload,
  SubtitleArtifactPayload,
  ThumbnailArtifactPayload,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from './contracts';
import { evaluateVoiceBatchCompleteness } from './voiceBatchManager';
import { evaluateVisualScriptCorrespondence } from './visualCorrespondence';

export interface ArtifactValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  missingItems: string[];
}

export interface ArtifactValidationInput {
  moduleId: ModuleId;
  project?: ProjectRecord;
  payload: unknown;
  existingMediaFiles?: MediaFileRecord[];
  mediaFileExistsOnDisk?: (mediaFileId: string) => { exists: boolean; sizeBytes: number };
  projectArtifacts?: ArtifactRecord[];
  versionMeta?: {
    createdByMode?: ModuleMode;
    providerId?: string;
    modelId?: string;
    modelUsed?: string;
    attributionStatus?: string;
  };
}

function getArtifactPayloadByModule<T>(artifacts: ArtifactRecord[] | undefined, project: ProjectRecord | undefined, moduleId: ModuleId): T | undefined {
  if (!artifacts) return undefined;
  const art = artifacts.find((a) => a.moduleId === moduleId);
  if (!art || art.versions.length === 0) return undefined;
  const preferredId = project?.stages?.[moduleId]?.approvedVersionId || art.approvedVersionId || art.activeVersionId;
  const ver = art.versions.find((v) => v.versionId === preferredId) || art.versions[art.versions.length - 1];
  return ver?.payload as T | undefined;
}

function verifyMediaReference(
  mediaFileId: string | undefined,
  label: string,
  input: ArtifactValidationInput
): string | null {
  if (!mediaFileId) {
    return `${label}: відсутній ідентифікатор медіафайлу (mediaFileId).`;
  }
  if (input.existingMediaFiles) {
    const record = input.existingMediaFiles.find((m) => m.id === mediaFileId);
    if (!record) {
      return `${label}: медіафайл "${mediaFileId}" не зареєстровано у сховищі проєкту.`;
    }
    if (
      input.project &&
      record.projectId &&
      record.projectId !== input.project.id &&
      record.projectId !== 'global'
    ) {
      return `${label}: медіафайл "${mediaFileId}" належить іншому проєкту (${record.projectId}).`;
    }
    if (record.sizeBytes <= 0) {
      return `${label}: медіафайл "${mediaFileId}" має нульовий розмір (0 байт).`;
    }
  }
  if (input.mediaFileExistsOnDisk) {
    const disk = input.mediaFileExistsOnDisk(mediaFileId);
    if (!disk.exists) {
      return `${label}: фізичний медіафайл "${mediaFileId}" відсутній на диску.`;
    }
    if (disk.sizeBytes <= 0) {
      return `${label}: фізичний медіафайл "${mediaFileId}" порожній (0 байт).`;
    }
  }
  return null;
}

export function validateModuleArtifactForApproval(input: ArtifactValidationInput): ArtifactValidationResult {
  const { moduleId, payload, project, projectArtifacts } = input;
  const errors: string[] = [];
  const warnings: string[] = [];
  const missingItems: string[] = [];

  if (!payload || typeof payload !== 'object') {
    return {
      valid: false,
      errors: [`Порожній або пошкоджений payload модуля "${moduleId}".`],
      warnings: [],
      missingItems: ['payload'],
    };
  }

  if (
    input.versionMeta?.createdByMode === 'ai' &&
    !input.versionMeta.modelUsed &&
    !input.versionMeta.modelId
  ) {
    warnings.push(`Модуль "${moduleId}": AI-версія не має заповненого modelId/modelUsed (legacy або неповна атрибуція).`);
  }

  switch (moduleId) {
    case 'story_lab': {
      const script = payload as ScriptArtifactPayload;
      if (!script.concept || script.concept.trim().length < 15) {
        errors.push('Story Lab: відсутня або занадто коротка концепція сценарію (мінімум 15 символів).');
        missingItems.push('concept');
      }
      if (!Array.isArray(script.scenes) || script.scenes.length === 0) {
        errors.push('Story Lab: сценарій повинен містити хоча б 1 сцену.');
        missingItems.push('scenes');
      } else {
        script.scenes.forEach((sc, idx) => {
          const n = sc.index || idx + 1;
          if (!sc.title?.trim()) {
            errors.push(`Story Lab: сцена #${n} не має назви.`);
            missingItems.push(`scene_${n}_title`);
          }
          if (!sc.visualPrompt?.trim()) {
            errors.push(`Story Lab: сцена #${n} не має visualPrompt для Visual Studio.`);
            missingItems.push(`scene_${n}_visualPrompt`);
          }
          if (sc.voiceoverEnabled !== false && !sc.narration?.trim()) {
            errors.push(`Story Lab: сцена #${n} має увімкнену озвучку, але порожній текст (narration).`);
            missingItems.push(`scene_${n}_narration`);
          }
        });
      }
      if (!script.structureNotes?.trim()) {
        warnings.push('Story Lab: не вказано примітки щодо структури/цілісності сюжету (structureNotes).');
      }
      break;
    }

    case 'voice_studio': {
      const voice = payload as VoiceArtifactPayload;
      const script = getArtifactPayloadByModule<ScriptArtifactPayload>(projectArtifacts, project, 'story_lab');
      const segments = Array.isArray(voice.segments) ? voice.segments : [];

      if (script && Array.isArray(script.scenes)) {
        const requiredScenes = script.scenes.filter((s) => s.voiceoverEnabled !== false && s.narration?.trim().length > 0);
        for (const sc of requiredScenes) {
          const seg = segments.find((s) => s.sceneId === sc.id || s.sceneIndex === sc.index);
          if (!seg) {
            errors.push(`Voice Studio: відсутній сегмент озвучки для сцени #${sc.index} ("${sc.title}").`);
            missingItems.push(`scene_${sc.index}`);
            continue;
          }
          if (seg.voiceoverEnabled === false && !seg.handledWithoutAudio) {
            errors.push(`Voice Studio: сцена #${sc.index} потребує аудіо або явного виключення користувачем.`);
            missingItems.push(`scene_${sc.index}`);
          }
        }
      }

      if (segments.length === 0) {
        errors.push('Voice Studio: список аудіосегментів порожній.');
        missingItems.push('segments');
      } else {
        const batchSummary = evaluateVoiceBatchCompleteness(segments);
        if (!batchSummary.isComplete) {
          errors.push(
            `Voice Studio: озвучено лише ${batchSummary.readyCount} із ${batchSummary.totalEnabled} обов'язкових сцен (відсутні/помилкові сцени: ${batchSummary.missingSceneIndices.join(', ') || 'невідомо'}). Затвердження неповного озвучення заборонено.`
          );
          batchSummary.missingSceneIndices.forEach((idx) => missingItems.push(`scene_${idx}`));
        }
        for (const seg of segments) {
          if (seg.voiceoverEnabled === false || !seg.text.trim()) continue;
          if (seg.generationStatus === 'blocked') {
            errors.push(`Voice Studio: сцена #${seg.sceneIndex} заблокована (${seg.blockedReason || seg.errorMessage || 'BLOCKED/OFFLINE'}).`);
            continue;
          }
          if (seg.generationStatus === 'error') {
            errors.push(`Voice Studio: сцена #${seg.sceneIndex} завершилась помилкою (${seg.errorMessage || 'Generation failed'}).`);
            continue;
          }
          const mediaErr = verifyMediaReference(seg.mediaFileId, `Voice Studio сцена #${seg.sceneIndex}`, input);
          if (mediaErr) {
            errors.push(mediaErr);
            missingItems.push(`scene_${seg.sceneIndex}_file`);
          }
        }
      }
      break;
    }

    case 'visual_studio': {
      const visual = payload as VisualArtifactPayload;
      const script = getArtifactPayloadByModule<ScriptArtifactPayload>(projectArtifacts, project, 'story_lab');
      const items = Array.isArray(visual.items) ? visual.items : [];

      if (items.length === 0) {
        errors.push('Visual Studio: немає жодного візуального кадру або відеосцени.');
        missingItems.push('items');
      } else {
        for (const item of items) {
          const mediaErr = verifyMediaReference(item.mediaFileId, `Visual Studio кадр #${item.sceneIndex}`, input);
          if (mediaErr) {
            errors.push(mediaErr);
            missingItems.push(`scene_${item.sceneIndex}_media`);
          }
        }
        if (script) {
          const corr = evaluateVisualScriptCorrespondence({ script, items });
          if (corr.hasBlockingErrors) {
            errors.push(...corr.blockingErrors);
            missingItems.push(...corr.missingSceneIndices.map((idx) => `scene_${idx}`));
          }
          if (corr.warnings.length > 0) {
            warnings.push(...corr.warnings);
          }
        } else {
          items.forEach((it) => {
            if (!it.description?.trim()) {
              errors.push(`Visual Studio: сцена #${it.sceneIndex} має порожній опис / промпт.`);
              missingItems.push(`scene_${it.sceneIndex}_description`);
            }
          });
        }
      }
      break;
    }

    case 'subtitle_studio': {
      const subs = payload as SubtitleArtifactPayload;
      if (subs.enabled) {
        if (!Array.isArray(subs.cues) || subs.cues.length === 0) {
          errors.push('Subtitle Studio: субтитри увімкнено, але немає жодного тайм-код сегменту (cue).');
          missingItems.push('cues');
        } else {
          subs.cues.forEach((cue, i) => {
            if (!cue.text?.trim()) {
              errors.push(`Subtitle Studio: репліка #${i + 1} порожня.`);
              missingItems.push(`cue_${i + 1}_text`);
            }
            const validNumbers =
              typeof cue.startSec === 'number' &&
              typeof cue.endSec === 'number' &&
              Number.isFinite(cue.startSec) &&
              Number.isFinite(cue.endSec);
            if (!validNumbers || cue.startSec < 0 || cue.endSec <= cue.startSec) {
              errors.push(
                `Subtitle Studio: репліка #${i + 1} має некоректний таймінг (${cue.startSec}s -> ${cue.endSec}s).`
              );
              missingItems.push(`cue_${i + 1}_timing`);
            } else if (i > 0) {
              const prevCue = subs.cues[i - 1];
              if (
                typeof prevCue.startSec === 'number' &&
                Number.isFinite(prevCue.startSec) &&
                cue.startSec < prevCue.startSec
              ) {
                errors.push(
                  `Subtitle Studio: репліка #${i + 1} порушує хронологічний порядок тайм-кодів (${cue.startSec}s < ${prevCue.startSec}s).`
                );
                missingItems.push(`cue_${i + 1}_order`);
              }
            }
          });
          if (!subs.srtContent?.trim()) {
            errors.push('Subtitle Studio: відсутній згенерований SRT-вміст.');
            missingItems.push('srtContent');
          }
        }
      }
      if (subs.srtFileId) {
        const err = verifyMediaReference(subs.srtFileId, 'Subtitle Studio SRT файл', input);
        if (err) {
          errors.push(err);
          missingItems.push('srtFileId');
        }
      }
      if (subs.vttFileId) {
        const err = verifyMediaReference(subs.vttFileId, 'Subtitle Studio VTT файл', input);
        if (err) {
          errors.push(err);
          missingItems.push('vttFileId');
        }
      }
      break;
    }

    case 'ai_producer': {
      const producer = payload as ProducerArtifactPayload;
      // 1. Validate upstream Voice Studio completeness AND disk files
      const voicePayload = getArtifactPayloadByModule<VoiceArtifactPayload>(projectArtifacts, project, 'voice_studio');
      if (voicePayload) {
        const voiceSummary = evaluateVoiceBatchCompleteness(voicePayload.segments || []);
        if (!voiceSummary.isComplete) {
          errors.push(
            `AI Producer: неповне озвучення Voice Studio (${voiceSummary.readyCount}/${voiceSummary.totalEnabled} сцен, відсутні: ${voiceSummary.missingSceneIndices.join(', ')}). Догенеруйте голос перед фіналізацією.`
          );
          missingItems.push('voice_studio_incomplete');
        }
        for (const seg of voicePayload.segments || []) {
          if (seg.voiceoverEnabled === false || !seg.text.trim()) continue;
          const vErr = verifyMediaReference(seg.mediaFileId, `Voice Studio аудіо сцена #${seg.sceneIndex}`, input);
          if (vErr) {
            errors.push(vErr);
            missingItems.push(`voice_scene_${seg.sceneIndex}_file`);
          }
        }
      } else {
        errors.push('AI Producer: відсутній затверджений артефакт Voice Studio.');
        missingItems.push('voice_studio');
      }

      // 2. Validate Visual Studio AND disk files
      const visualPayload = getArtifactPayloadByModule<VisualArtifactPayload>(projectArtifacts, project, 'visual_studio');
      if (!visualPayload || !visualPayload.items || visualPayload.items.length === 0) {
        errors.push('AI Producer: відсутні візуальні матеріали Visual Studio.');
        missingItems.push('visual_studio');
      } else {
        for (const item of visualPayload.items) {
          const visErr = verifyMediaReference(item.mediaFileId, `Visual Studio кадр #${item.sceneIndex}`, input);
          if (visErr) {
            errors.push(visErr);
            missingItems.push(`visual_scene_${item.sceneIndex}_file`);
          }
        }
      }

      // 3. Validate timeline clips + rendered output file on disk
      if (!Array.isArray(producer.clips) || producer.clips.length === 0) {
        errors.push('AI Producer: таймлайн порожній (немає кліпів).');
        missingItems.push('clips');
      } else {
        const mediaClips = producer.clips.filter((c) => c.mediaFileId);
        for (const clip of mediaClips) {
          const mediaErr = verifyMediaReference(clip.mediaFileId, `Таймлайн кліп "${clip.label}"`, input);
          if (mediaErr) {
            errors.push(mediaErr);
            missingItems.push(`clip_${clip.id}`);
          }
        }
      }

      const renderErr = verifyMediaReference(producer.renderedVideoFileId, 'AI Producer фінальне відео', input);
      if (renderErr) {
        errors.push(renderErr);
        missingItems.push('renderedVideoFileId');
      }
      break;
    }

    case 'thumbnail_studio': {
      const thumb = payload as ThumbnailArtifactPayload;
      if (!thumb.titleText?.trim() && !thumb.concept?.trim()) {
        errors.push('Thumbnail Studio: вкажіть текст заголовка або концепт обкладинки.');
        missingItems.push('concept');
      }
      if (thumb.mediaFileId) {
        const imgErr = verifyMediaReference(thumb.mediaFileId, 'Thumbnail Studio PNG', input);
        if (imgErr) {
          errors.push(imgErr);
          missingItems.push('thumbnail_media_file');
        }
      } else if (input.existingMediaFiles || input.mediaFileExistsOnDisk) {
        errors.push('Thumbnail Studio: збережіть згенерований PNG обкладинки у сховище перед затвердженням.');
        missingItems.push('mediaFileId');
      }
      break;
    }

    case 'metadata_studio': {
      const meta = payload as MetadataArtifactPayload;
      const active = meta.variants?.find((v) => v.id === meta.activeVariantId) || meta.variants?.[0];
      if (!active || !active.title?.trim()) {
        errors.push('Metadata Studio: назва відео (Title) не може бути порожньою.');
        missingItems.push('title');
      }
      if (!active?.description?.trim()) {
        warnings.push('Metadata Studio: опис відео (Description) порожній.');
      }
      if (meta.analysis && !meta.analysis.chaptersValid) {
        warnings.push('Metadata Studio: виявлено зауваження до формату чаптерів (chapters).');
      }
      break;
    }

    case 'youtube_auditor': {
      const audit = payload as AuditReportPayload;
      if (!Array.isArray(audit.checks) || audit.checks.length === 0) {
        errors.push('YouTube Auditor: спочатку запустіть технічну перевірку відео та реліз-пакету.');
        missingItems.push('audit_checks');
      } else if (audit.summary?.failed > 0 || audit.overallStatus === 'Failed') {
        errors.push(
          `YouTube Auditor: зафіксовано ${audit.summary?.failed || 1} критичних помилок (Failed). Виправте проблеми у відповідних модулях перед затвердженням.`
        );
        missingItems.push('audit_failed_checks');
      }
      break;
    }

    case 'youtube_publisher': {
      const pub = payload as PublicationPayload;
      if (pub.status !== 'published' || !pub.youtubeVideoId?.trim()) {
        errors.push(
          'YouTube Publisher: затвердження етапу можливе лише після реальної публікації (або використайте експорт реліз-пакету без затвердження публікації).'
        );
        missingItems.push('youtubeVideoId');
      }
      break;
    }

    case 'channel_analytics': {
      const analytics = payload as { snapshot?: { channelTitle?: string } | null };
      if (!analytics.snapshot || !analytics.snapshot.channelTitle) {
        errors.push('Channel Analytics: відсутні реальні метрики каналу (отримайте дані з YouTube API або пропустіть необов’язковий етап).');
        missingItems.push('snapshot');
      }
      break;
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    missingItems,
  };
}

export function validateAiProducerRenderInputs(params: {
  project?: ProjectRecord;
  clips: ProducerArtifactPayload['clips'];
  existingMediaFiles: MediaFileRecord[];
  mediaFileExistsOnDisk: (mediaFileId: string) => { exists: boolean; sizeBytes: number };
  projectArtifacts?: ArtifactRecord[];
}): ArtifactValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const missingItems: string[] = [];

  if (!Array.isArray(params.clips) || params.clips.length === 0) {
    return {
      valid: false,
      errors: ['Таймлайн порожній: додайте візуальні кадри та озвучення перед запуском рендерингу.'],
      warnings: [],
      missingItems: ['clips'],
    };
  }

  const fakeInput: ArtifactValidationInput = {
    moduleId: 'ai_producer',
    project: params.project,
    payload: { clips: params.clips },
    existingMediaFiles: params.existingMediaFiles,
    mediaFileExistsOnDisk: params.mediaFileExistsOnDisk,
    projectArtifacts: params.projectArtifacts,
  };

  // Validate upstream Voice Studio completeness + physical audio files
  const voicePayload = getArtifactPayloadByModule<VoiceArtifactPayload>(
    params.projectArtifacts,
    params.project,
    'voice_studio'
  );
  if (voicePayload && Array.isArray(voicePayload.segments)) {
    const summary = evaluateVoiceBatchCompleteness(voicePayload.segments);
    if (!summary.isComplete) {
      errors.push(
        `Voice Studio неповний (${summary.readyCount}/${summary.totalEnabled} сцен, відсутні: ${summary.missingSceneIndices.join(', ')}).`
      );
      missingItems.push('voice_studio_incomplete');
    }
    for (const seg of voicePayload.segments) {
      if (seg.voiceoverEnabled === false || !seg.text.trim()) continue;
      const err = verifyMediaReference(seg.mediaFileId, `Озвучення сцена #${seg.sceneIndex}`, fakeInput);
      if (err) {
        errors.push(err);
        missingItems.push(`voice_scene_${seg.sceneIndex}`);
      }
    }
  }

  // Validate every timeline clip with a mediaFileId (video/images/voice/music/ambience/sfx)
  for (const clip of params.clips) {
    if (!clip.mediaFileId) continue;
    const err = verifyMediaReference(
      clip.mediaFileId,
      `Кліп [${clip.track}] "${clip.label}"`,
      fakeInput
    );
    if (err) {
      errors.push(err);
      missingItems.push(`clip_${clip.id}_${clip.mediaFileId}`);
    }
  }

  const hasVisualClip = params.clips.some((c) => c.track === 'images' || c.track === 'video');
  if (!hasVisualClip) {
    errors.push('На таймлайні відсутня жодна візуальна сцена або відеокліп.');
    missingItems.push('visual_clips');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    missingItems,
  };
}

