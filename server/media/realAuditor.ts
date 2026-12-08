import path from 'node:path';
import fs from 'node:fs';
import {
  AuditCheckItem,
  AuditCheckStatus,
  AuditReportPayload,
  MetadataArtifactPayload,
  ProducerArtifactPayload,
  ProjectRecord,
  SubtitleArtifactPayload,
  ThumbnailArtifactPayload,
} from '../../src/shared/contracts';
import { analyzeMetadata } from '../../src/shared/metadataAnalyzer';
import { validateGlobalStoryConsistency } from '../../src/shared/globalConsistencyValidator';
import { checkMediaFileDiskStatus } from '../core/artifactValidator';
import { loadDb, resolveSafeMediaPath } from '../core/storage';
import { probeMediaFile } from './mediaProcessor';

function getApprovedOrActivePayload<T>(projectId: string, moduleId: ProjectRecord['id'] | string): T | null {
  const db = loadDb();
  const artifact = db.artifacts.find((a) => a.projectId === projectId && a.moduleId === moduleId);
  if (!artifact) return null;
  const targetVerId = artifact.approvedVersionId || artifact.activeVersionId;
  const version = artifact.versions.find((v) => v.versionId === targetVerId);
  return (version?.payload as T) ?? null;
}

export async function runRealYouTubeAudit(project: ProjectRecord): Promise<AuditReportPayload> {
  const checks: AuditCheckItem[] = [];
  const db = loadDb();

  const producerPayload = getApprovedOrActivePayload<ProducerArtifactPayload>(project.id, 'ai_producer');
  const subtitlePayload = getApprovedOrActivePayload<SubtitleArtifactPayload>(project.id, 'subtitle_studio');
  const thumbnailPayload = getApprovedOrActivePayload<ThumbnailArtifactPayload>(project.id, 'thumbnail_studio');
  const metadataPayload = getApprovedOrActivePayload<MetadataArtifactPayload>(project.id, 'metadata_studio');

  // 1. Real Final Video File Presence & FFprobe Inspection
  const videoFileId = producerPayload?.renderedVideoFileId;
  const videoRecord = videoFileId ? db.mediaFiles.find((m) => m.id === videoFileId) : undefined;

  if (!videoRecord) {
    checks.push({
      id: 'final_video_presence',
      title: 'Наявність та відтворення фінального відеофайлу',
      status: 'Failed',
      verifiedBy: 'filesystem',
      severity: 'critical',
      description: 'Фінальний відрендерений відеофайл відсутній.',
      cause: 'У модулі AI Producer ще не виконано реальний рендеринг відео.',
      recommendation: 'Перейдіть у AI Producer, перевірте доріжки та виконайте рендеринг MP4/WebM.',
      targetModule: 'ai_producer',
    });
  } else {
    const filePath = resolveSafeMediaPath(videoRecord.filename);
    if (!fs.existsSync(filePath)) {
      checks.push({
        id: 'final_video_presence',
        title: 'Наявність та відтворення фінального відеофайлу',
        status: 'Failed',
        verifiedBy: 'filesystem',
        severity: 'critical',
        description: 'Запис про відео існує, але файл відсутній на диску.',
        cause: 'Медіафайл було видалено або пошкоджено.',
        recommendation: 'Повторно виконайте рендеринг у AI Producer.',
        targetModule: 'ai_producer',
      });
    } else {
      try {
        const probe = await probeMediaFile(filePath);

        checks.push({
          id: 'final_video_playability',
          title: 'Цілісність відеопотоку та тривалість (FFprobe)',
          status: probe.hasVideo && probe.durationSec > 0.5 ? 'Passed' : 'Failed',
          verifiedBy: 'ffprobe',
          severity: probe.hasVideo && probe.durationSec > 0.5 ? 'info' : 'critical',
          description: probe.hasVideo
            ? `Відеопотік ${probe.videoCodec} (${probe.width}x${probe.height}, ${probe.fps ?? '?'} fps), тривалість ${probe.durationSec.toFixed(1)} с.`
            : 'Файл не містить коректного відеопотоку.',
          measuredValue: `${probe.width ?? 0}x${probe.height ?? 0} · ${probe.durationSec.toFixed(1)}s · ${(probe.sizeBytes / 1024).toFixed(0)} KB`,
          targetModule: 'ai_producer',
          recommendation: probe.hasVideo ? undefined : 'Перезапустіть рендеринг із валідними візуальними кліпами.',
        });

        // Audio Stream & Loudness
        if (!probe.hasAudio) {
          checks.push({
            id: 'audio_presence_quality',
            title: 'Наявність та гучність аудіодоріжки (FFprobe)',
            status: 'Failed',
            verifiedBy: 'ffprobe',
            severity: 'high',
            description: 'У фінальному відеофайлі відсутній аудіопотік.',
            cause: 'На доріжках Voice / Music / Ambience в AI Producer не було активних аудіофрагментів.',
            recommendation: 'Додайте озвучення з Voice Studio або фонову доріжку в AI Producer і повторіть рендеринг.',
            targetModule: 'ai_producer',
          });
        } else {
          const isSilent = probe.meanVolumeDb !== undefined && probe.meanVolumeDb < -55;
          const isClipping = probe.maxVolumeDb !== undefined && probe.maxVolumeDb > -0.2;
          let status: AuditCheckStatus = 'Passed';
          let desc = `Аудіопотік ${probe.audioCodec} активний (середня гучність ${probe.meanVolumeDb ?? '?'} dB, пік ${probe.maxVolumeDb ?? '?'} dB).`;
          let rec: string | undefined;
          if (isSilent) {
            status = 'Warning';
            desc = `Рівень звуку дуже низький (${probe.meanVolumeDb} dB), можливі порожні фрагменти.`;
            rec = 'Підвищіть гучність голосу в мікшері AI Producer.';
          } else if (isClipping) {
            status = 'Warning';
            desc = `Виявлено пікову гучність близьку до кліпінгу (${probe.maxVolumeDb} dB).`;
            rec = 'Зменшіть загальне підсилення доріжок в AI Producer.';
          }

          checks.push({
            id: 'audio_presence_quality',
            title: 'Наявність та технічний рівень аудіо (FFprobe)',
            status,
            verifiedBy: 'ffprobe',
            severity: status === 'Passed' ? 'info' : 'medium',
            description: desc,
            measuredValue: `mean ${probe.meanVolumeDb ?? '?'} dB · max ${probe.maxVolumeDb ?? '?'} dB`,
            recommendation: rec,
            targetModule: 'ai_producer',
          });
        }
      } catch (err) {
        checks.push({
          id: 'final_video_playability',
          title: 'Аналіз відеофайлу (FFprobe)',
          status: 'Failed',
          verifiedBy: 'ffprobe',
          severity: 'critical',
          description: 'Не вдалося декодувати фінальний відеофайл.',
          cause: err instanceof Error ? err.message : 'Помилка ffprobe',
          recommendation: 'Повторіть рендеринг у AI Producer.',
          targetModule: 'ai_producer',
        });
      }
    }
  }

  // 2. Subtitles check (handles skipped or explicitly disabled optional stage cleanly)
  if (project.stages.subtitle_studio.status === 'Skipped' || (subtitlePayload && subtitlePayload.enabled === false)) {
    checks.push({
      id: 'subtitles_check',
      title: 'Субтитри',
      status: 'Not Applicable',
      verifiedBy: 'contract',
      severity: 'info',
      description:
        project.stages.subtitle_studio.status === 'Skipped'
          ? 'Користувач пропустив необов’язковий етап Subtitle Studio (No Subtitles).'
          : 'Субтитри вимкнено користувачем у Subtitle Studio (No Subtitles).',
      targetModule: 'subtitle_studio',
    });
  } else if (!subtitlePayload || subtitlePayload.cues.length === 0) {
    checks.push({
      id: 'subtitles_check',
      title: 'Наявність та формат субтитрів',
      status: 'Warning',
      verifiedBy: 'contract',
      severity: 'low',
      description: 'Етап субтитрів активний, але не містить жодної репліки.',
      recommendation: 'Створіть субтитри у Subtitle Studio або позначте етап як пропущений.',
      targetModule: 'subtitle_studio',
    });
  } else {
    checks.push({
      id: 'subtitles_check',
      title: 'Наявність та формат субтитрів (SRT/VTT)',
      status: 'Passed',
      verifiedBy: 'contract',
      severity: 'info',
      description: `Підготовлено ${subtitlePayload.cues.length} синхронізованих фрагментів субтитрів.`,
      measuredValue: `${subtitlePayload.cues.length} cues`,
      targetModule: 'subtitle_studio',
    });
  }

  // 3. Thumbnail check
  const thumbFile = thumbnailPayload?.mediaFileId
    ? db.mediaFiles.find((m) => m.id === thumbnailPayload.mediaFileId)
    : undefined;
  if (!thumbFile || !fs.existsSync(resolveSafeMediaPath(path.basename(thumbFile.filename)))) {
    checks.push({
      id: 'thumbnail_check',
      title: 'Наявність обкладинки (Thumbnail)',
      status: 'Failed',
      verifiedBy: 'filesystem',
      severity: 'high',
      description: 'Експортований файл обкладинки відсутній.',
      recommendation: 'Збережіть та затвердіть обкладинку у Thumbnail Studio.',
      targetModule: 'thumbnail_studio',
    });
  } else {
    const sizeKb = Math.round(thumbFile.sizeBytes / 1024);
    const overLimit = thumbFile.sizeBytes > 2 * 1024 * 1024;
    checks.push({
      id: 'thumbnail_check',
      title: 'Обкладинка YouTube (розмір та файл)',
      status: overLimit ? 'Warning' : 'Passed',
      verifiedBy: 'filesystem',
      severity: overLimit ? 'medium' : 'info',
      description: overLimit
        ? `Файл обкладинки перевищує ліміт YouTube 2 МБ (${sizeKb} КБ).`
        : `Файл обкладинки збережено (${sizeKb} КБ, ${thumbFile.mimeType}).`,
      measuredValue: `${sizeKb} KB`,
      recommendation: overLimit ? 'Стисніть зображення або експортуйте з меншою вагою.' : undefined,
      targetModule: 'thumbnail_studio',
    });
  }

  // 4. Metadata check
  if (!metadataPayload || metadataPayload.variants.length === 0) {
    checks.push({
      id: 'metadata_check',
      title: 'Метадані публікації',
      status: 'Failed',
      verifiedBy: 'contract',
      severity: 'high',
      description: 'Назва, опис і теги відео не підготовлені.',
      recommendation: 'Заповніть і затвердіть метадані у Metadata Studio.',
      targetModule: 'metadata_studio',
    });
  } else {
    const activeVar =
      metadataPayload.variants.find((v) => v.id === metadataPayload.activeVariantId) ||
      metadataPayload.variants[0];
    const analysis = analyzeMetadata({
      title: activeVar.title,
      description: activeVar.description,
      keywords: metadataPayload.keywords,
      chapters: metadataPayload.chapters,
    });
    const hasIssues = analysis.warnings.length > 0 || !analysis.chaptersValid;
    checks.push({
      id: 'metadata_check',
      title: 'Валідація назви, опису та глав',
      status: hasIssues ? 'Warning' : 'Passed',
      verifiedBy: 'contract',
      severity: hasIssues ? 'medium' : 'info',
      description: hasIssues
        ? [...analysis.warnings, ...analysis.chapterErrors].join(' ')
        : `Назва (${analysis.titleLength} симв.), опис та глави відповідають вимогам YouTube.`,
      measuredValue: `Readability ${analysis.readabilityScore}/100`,
      recommendation: hasIssues ? 'Уточніть метадані у Metadata Studio.' : undefined,
      targetModule: 'metadata_studio',
    });
  }

  // 5. Global Cross-Module Story & Visual Consistency check
  const projectArtifacts = db.artifacts.filter((a) => a.projectId === project.id);
  const consistency = validateGlobalStoryConsistency({
    project,
    artifacts: projectArtifacts,
    mediaFiles: db.mediaFiles,
    mediaFileExistsOnDisk: (id) => checkMediaFileDiskStatus(db.mediaFiles, id),
  });
  checks.push({
    id: 'global_story_consistency',
    title: 'Глобальна узгодженість сюжету, сцен, персонажів та таймлайну',
    status: consistency.overallStatus,
    verifiedBy: 'contract',
    severity:
      consistency.overallStatus === 'Failed'
        ? 'critical'
        : consistency.overallStatus === 'Warning'
          ? 'medium'
          : 'info',
    description:
      consistency.blockingErrors.length > 0
        ? consistency.blockingErrors.join(' ')
        : consistency.warnings.length > 0
          ? consistency.warnings.join(' ')
          : `Усі ${consistency.summary.totalScenes} сцен повністю узгоджені між Story Lab, Voice, Visual, Subtitle і AI Producer.`,
    measuredValue: `${consistency.summary.passed}/${consistency.checks.length} checks`,
    recommendation:
      consistency.blockingErrors.length > 0 || consistency.warnings.length > 0
        ? 'Перевірте панель «Global Story Consistency» у AI Producer або Visual Studio перед фінальною публікацією.'
        : undefined,
    targetModule: consistency.hasBlockingErrors ? 'visual_studio' : 'ai_producer',
  });

  // 6. Honest declaration of what CANNOT be verified locally
  checks.push({
    id: 'copyright_policy_external',
    title: 'Перевірка авторських прав (Content ID) та монетизації YouTube',
    status: 'Not Applicable',
    verifiedBy: 'unverifiable',
    severity: 'info',
    description:
      'Система чесно позначає: локальне середовище не може перевірити зовнішню базу Content ID YouTube чи автоматичну придатність до реклами до завантаження відео на сервери YouTube.',
    targetModule: 'youtube_publisher',
  });

  const summary = {
    passed: checks.filter((c) => c.status === 'Passed').length,
    warning: checks.filter((c) => c.status === 'Warning').length,
    failed: checks.filter((c) => c.status === 'Failed').length,
    notApplicable: checks.filter((c) => c.status === 'Not Applicable').length,
  };

  let overallStatus: AuditCheckStatus = 'Passed';
  if (summary.failed > 0) overallStatus = 'Failed';
  else if (summary.warning > 0) overallStatus = 'Warning';

  return {
    overallStatus,
    checkedAt: new Date().toISOString(),
    checks,
    summary,
  };
}
