import {
  ArtifactRecord,
  MediaFileRecord,
  ModuleId,
  ProducerArtifactPayload,
  ProjectRecord,
  ScriptArtifactPayload,
  SharedProjectContext,
  SubtitleArtifactPayload,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from './contracts';
import { buildSharedProjectContext } from './projectContext';
import { evaluateVisualScriptCorrespondence } from './visualCorrespondence';
import { evaluateVoiceBatchCompleteness } from './voiceBatchManager';

export type ConsistencyCheckStatus = 'Passed' | 'Warning' | 'Failed';

export interface GlobalConsistencyCheckItem {
  id: string;
  title: string;
  status: ConsistencyCheckStatus;
  severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
  targetModule: ModuleId;
  details: string;
  affectedScenes?: number[];
  recommendation?: string;
}

export interface GlobalStoryConsistencyReport {
  checkedAt: string;
  overallStatus: ConsistencyCheckStatus;
  hasBlockingErrors: boolean;
  blockingErrors: string[];
  warnings: string[];
  placeholderDetections: string[];
  checks: GlobalConsistencyCheckItem[];
  summary: {
    totalScenes: number;
    scenesWithValidVisuals: number;
    scenesWithValidAudio: number;
    scenesOnTimeline: number;
    passed: number;
    warning: number;
    failed: number;
  };
}

function getPayload<T>(artifacts: ArtifactRecord[], project: ProjectRecord, moduleId: ModuleId): T | undefined {
  const art = artifacts.find((a) => a.projectId === project.id && a.moduleId === moduleId);
  if (!art || art.versions.length === 0) return undefined;
  const preferredId = project.stages?.[moduleId]?.approvedVersionId || art.approvedVersionId || art.activeVersionId;
  const ver = art.versions.find((v) => v.versionId === preferredId) || art.versions[art.versions.length - 1];
  return ver?.payload as T | undefined;
}

export function validateGlobalStoryConsistency(params: {
  project: ProjectRecord;
  artifacts: ArtifactRecord[];
  mediaFiles: MediaFileRecord[];
  mediaFileExistsOnDisk?: (mediaFileId: string) => { exists: boolean; sizeBytes: number };
  context?: SharedProjectContext;
}): GlobalStoryConsistencyReport {
  const { project, artifacts, mediaFiles, mediaFileExistsOnDisk } = params;
  const context = params.context || buildSharedProjectContext({ project, artifacts, mediaFiles });

  const script = getPayload<ScriptArtifactPayload>(artifacts, project, 'story_lab');
  const voice = getPayload<VoiceArtifactPayload>(artifacts, project, 'voice_studio');
  const visual = getPayload<VisualArtifactPayload>(artifacts, project, 'visual_studio');
  const subtitles =
    project.stages.subtitle_studio?.status === 'Skipped'
      ? undefined
      : getPayload<SubtitleArtifactPayload>(artifacts, project, 'subtitle_studio');
  const producer = getPayload<ProducerArtifactPayload>(artifacts, project, 'ai_producer');

  const checks: GlobalConsistencyCheckItem[] = [];
  const blockingErrors: string[] = [];
  const warnings: string[] = [];
  const placeholderDetections: string[] = [];

  const fileOk = (mediaFileId?: string): boolean => {
    if (!mediaFileId) return false;
    const rec = mediaFiles.find((m) => m.id === mediaFileId);
    if (!rec || rec.sizeBytes <= 0) return false;
    if (mediaFileExistsOnDisk) {
      const disk = mediaFileExistsOnDisk(mediaFileId);
      return disk.exists && disk.sizeBytes > 0;
    }
    return true;
  };

  if (!script || !Array.isArray(script.scenes) || script.scenes.length === 0) {
    blockingErrors.push('Story Lab: відсутній сценарій зі сценами — глобальна узгодженість неможлива.');
    checks.push({
      id: 'script_source_of_truth',
      title: '1. Сценарій та спільний контекст проєкту',
      status: 'Failed',
      severity: 'critical',
      targetModule: 'story_lab',
      details: 'У проєкті відсутній затверджений або активний сценарій зі сценами.',
      recommendation: 'Створіть і затвердіть сценарій у Story Lab.',
    });

    return {
      checkedAt: new Date().toISOString(),
      overallStatus: 'Failed',
      hasBlockingErrors: true,
      blockingErrors,
      warnings,
      placeholderDetections,
      checks,
      summary: {
        totalScenes: 0,
        scenesWithValidVisuals: 0,
        scenesWithValidAudio: 0,
        scenesOnTimeline: 0,
        passed: 0,
        warning: 0,
        failed: 1,
      },
    };
  }

  const totalScenes = script.scenes.length;

  // Check 1: Every required scene has valid visual material on disk
  const visualItems = visual?.items || [];
  const missingVisualScenes: number[] = [];
  let scenesWithValidVisuals = 0;

  for (const sc of script.scenes) {
    const item = visualItems.find((i) => i.sceneId === sc.id || i.sceneIndex === sc.index);
    if (!item || !fileOk(item.mediaFileId)) {
      missingVisualScenes.push(sc.index);
    } else {
      scenesWithValidVisuals += 1;
    }
  }

  if (missingVisualScenes.length > 0) {
    const msg = `Відсутній або невалідний візуальний матеріал для сцен: ${missingVisualScenes.join(', ')}.`;
    blockingErrors.push(msg);
    checks.push({
      id: 'scenes_visual_completeness',
      title: '1. Наявність візуалів для кожної сцени',
      status: 'Failed',
      severity: 'critical',
      targetModule: 'visual_studio',
      details: msg,
      affectedScenes: missingVisualScenes,
      recommendation: 'Згенеруйте або завантажте зображення/відео для пропущених сцен у Visual Studio.',
    });
  } else {
    checks.push({
      id: 'scenes_visual_completeness',
      title: '1. Наявність візуалів для кожної сцени',
      status: 'Passed',
      severity: 'info',
      targetModule: 'visual_studio',
      details: `Усі ${totalScenes}/${totalScenes} сцен мають валідні візуальні файли на диску.`,
    });
  }

  // Check 2: Scene order matches script
  const scriptOrder = script.scenes.map((s) => s.index);
  const visualOrder = [...visualItems]
    .filter((i) => scriptOrder.includes(i.sceneIndex))
    .map((i) => i.sceneIndex);
  const voiceOrder = [...(voice?.segments || [])]
    .filter((s) => scriptOrder.includes(s.sceneIndex))
    .map((s) => s.sceneIndex);

  const visualOrderMismatch =
    visualOrder.length > 0 && visualOrder.join(',') !== scriptOrder.join(',');
  const voiceOrderMismatch =
    voiceOrder.length > 0 && voiceOrder.join(',') !== scriptOrder.join(',');

  const timelineVisualClips = (producer?.clips || [])
    .filter((c) => c.track === 'video' || c.track === 'images')
    .sort((a, b) => a.startSec - b.startSec);
  const timelineSceneIndices = timelineVisualClips
    .map((c) => c.sceneIndex)
    .filter((idx): idx is number => typeof idx === 'number');
  const timelineOrderMismatch =
    timelineSceneIndices.length > 0 && timelineSceneIndices.join(',') !== scriptOrder.join(',');

  if (visualOrderMismatch || voiceOrderMismatch || timelineOrderMismatch) {
    const parts: string[] = [];
    if (visualOrderMismatch) parts.push(`Visual [${visualOrder.join(',')}]`);
    if (voiceOrderMismatch) parts.push(`Voice [${voiceOrder.join(',')}]`);
    if (timelineOrderMismatch) parts.push(`Timeline [${timelineSceneIndices.join(',')}]`);
    const msg = `Порядок сцен розходиться зі сценарієм (${scriptOrder.join(',')}): ${parts.join('; ')}.`;
    blockingErrors.push(msg);
    checks.push({
      id: 'scene_order_alignment',
      title: '2. Відповідність порядку сцен сценарію',
      status: 'Failed',
      severity: 'high',
      targetModule: timelineOrderMismatch ? 'ai_producer' : visualOrderMismatch ? 'visual_studio' : 'voice_studio',
      details: msg,
      recommendation: 'Синхронізуйте порядок сцен у Visual Studio / Voice Studio / AI Producer.',
    });
  } else {
    checks.push({
      id: 'scene_order_alignment',
      title: '2. Відповідність порядку сцен сценарію',
      status: 'Passed',
      severity: 'info',
      targetModule: 'ai_producer',
      details: `Послідовність сцен [${scriptOrder.join(' → ')}] узгоджена між Story Lab, Voice, Visual і Timeline.`,
    });
  }

  // Check 3: Generated images correspond to their scenes
  const correspondence = evaluateVisualScriptCorrespondence({ script, items: visualItems });
  if (correspondence.hasBlockingErrors) {
    blockingErrors.push(...correspondence.blockingErrors);
    checks.push({
      id: 'visual_scene_correspondence',
      title: '3. Смислова відповідність візуалів сценам сценарію',
      status: 'Failed',
      severity: 'high',
      targetModule: 'visual_studio',
      details: correspondence.blockingErrors.join(' '),
      affectedScenes: correspondence.missingSceneIndices,
      recommendation: 'Запустіть Visual Director Agent і оновіть промпти під конкретні події, локацію та персонажів сцени.',
    });
  } else if (correspondence.warnings.length > 0) {
    warnings.push(...correspondence.warnings);
    checks.push({
      id: 'visual_scene_correspondence',
      title: '3. Смислова відповідність візуалів сценам сценарію',
      status: 'Warning',
      severity: 'medium',
      targetModule: 'visual_studio',
      details: correspondence.warnings[0],
    });
  } else {
    checks.push({
      id: 'visual_scene_correspondence',
      title: '3. Смислова відповідність візуалів сценам сценарію',
      status: 'Passed',
      severity: 'info',
      targetModule: 'visual_studio',
      details: `Усі ${totalScenes} візуальних кадрів відповідають локаціям, персонажам та діям сценарію.`,
    });
  }

  // Check 4: Cross-scene character, location, lighting & style consistency
  const consistencyNotes: string[] = [];
  if (!visual?.styleBible?.trim()) {
    consistencyNotes.push('Не задано єдину Style Bible у Visual Studio.');
  }
  const ratios = new Set(visualItems.map((i) => i.aspectRatio).filter(Boolean));
  if (ratios.size > 1) {
    consistencyNotes.push(`Змішані формати кадру між сценами: ${Array.from(ratios).join(', ')}.`);
  }
  const recurringChars = context.characters.filter(
    (char) => context.scenes.filter((s) => s.whoAppears.some((c) => c.id === char.id)).length >= 2
  );
  for (const char of recurringChars) {
    const charSceneUnits = context.scenes.filter((s) => s.whoAppears.some((c) => c.id === char.id));
    const missingCharAnchors = charSceneUnits.filter((unit) => {
      const vItem = visualItems.find((i) => i.sceneIndex === unit.sceneIndex);
      if (!vItem) return true;
      const combined = `${vItem.description} ${vItem.directorPrompt || ''} ${vItem.charactersNote || ''}`.toLowerCase();
      return !combined.includes(char.name.toLowerCase()) && !vItem.referenceCharacterIds?.includes(char.id);
    });
    if (missingCharAnchors.length > 0) {
      consistencyNotes.push(
        `Повторюваний персонаж «${char.name}» не закріплений у візуальному описі сцен: ${missingCharAnchors.map((u) => u.sceneIndex).join(', ')}.`
      );
    }
  }
  const recurringLocs = context.locations.filter(
    (loc) => context.scenes.filter((s) => s.whereItHappens?.id === loc.id).length >= 2
  );
  for (const loc of recurringLocs) {
    const locUnits = context.scenes.filter((s) => s.whereItHappens?.id === loc.id);
    const missingLocAnchors = locUnits.filter((unit) => {
      const vItem = visualItems.find((i) => i.sceneIndex === unit.sceneIndex);
      if (!vItem) return true;
      const combined = `${vItem.description} ${vItem.directorPrompt || ''} ${vItem.locationNote || ''}`.toLowerCase();
      return !combined.includes(loc.name.toLowerCase().slice(0, 6)) && vItem.referenceLocationId !== loc.id;
    });
    if (missingLocAnchors.length > 0) {
      consistencyNotes.push(
        `Повторювана локація «${loc.name}» не закріплена у сцені(ах): ${missingLocAnchors.map((u) => u.sceneIndex).join(', ')}.`
      );
    }
  }

  if (consistencyNotes.length > 0) {
    warnings.push(...consistencyNotes);
    checks.push({
      id: 'cross_scene_character_location_consistency',
      title: '4. Міжсценна узгодженість персонажів, локацій і стилю',
      status: 'Warning',
      severity: 'medium',
      targetModule: 'visual_studio',
      details: consistencyNotes.join(' '),
      recommendation: 'Запустіть Visual Director Agent зі спільного контексту проєкту для синхронізації персонажів і локацій.',
    });
  } else {
    checks.push({
      id: 'cross_scene_character_location_consistency',
      title: '4. Міжсценна узгодженість персонажів, локацій і стилю',
      status: 'Passed',
      severity: 'info',
      targetModule: 'visual_studio',
      details:
        recurringChars.length > 0 || recurringLocs.length > 0
          ? `Підтверджено якорування повторюваних персонажів (${recurringChars.length}) і локацій (${recurringLocs.length}) у рамках єдиної Style Bible.`
          : 'Єдина Style Bible та однакове співвідношення сторін збережено між усіма сценами.',
    });
  }

  // Check 5: Audio corresponds to the correct scenes
  const voiceSegs = voice?.segments || [];
  const voiceSummary = evaluateVoiceBatchCompleteness(voiceSegs, {
    isMediaAvailable: (id) => fileOk(id),
  });
  const missingAudioScenes: number[] = [];
  let scenesWithValidAudio = 0;

  for (const sc of script.scenes) {
    if (sc.voiceoverEnabled === false || !sc.narration?.trim()) {
      scenesWithValidAudio += 1;
      continue;
    }
    const seg = voiceSegs.find((s) => s.sceneId === sc.id || s.sceneIndex === sc.index);
    if (!seg || !fileOk(seg.mediaFileId)) {
      missingAudioScenes.push(sc.index);
    } else {
      scenesWithValidAudio += 1;
    }
  }

  if (!voice || !voiceSummary.isComplete || missingAudioScenes.length > 0) {
    const msg =
      missingAudioScenes.length > 0
        ? `Відсутній або невалідний аудіофайл озвучення для сцен: ${missingAudioScenes.join(', ')}.`
        : 'Voice Studio не завершено на 100%.';
    blockingErrors.push(msg);
    checks.push({
      id: 'audio_scene_alignment',
      title: '5. Відповідність озвучення сценам сценарію',
      status: 'Failed',
      severity: 'critical',
      targetModule: 'voice_studio',
      details: msg,
      affectedScenes: missingAudioScenes,
      recommendation: 'Згенеруйте або завантажте озвучення для кожної сцени у Voice Studio.',
    });
  } else {
    checks.push({
      id: 'audio_scene_alignment',
      title: '5. Відповідність озвучення сценам сценарію',
      status: 'Passed',
      severity: 'info',
      targetModule: 'voice_studio',
      details: `Усі ${scenesWithValidAudio}/${totalScenes} сцен мають валідне аудіо на диску у правильному порядку.`,
    });
  }

  // Check 6: Timing & transitions preserve narrative
  const scenesOnTimeline = timelineVisualClips.length;
  const timingNotes: string[] = [];
  if (producer && producer.clips?.length) {
    if (scenesOnTimeline < totalScenes) {
      timingNotes.push(`На таймлайні лише ${scenesOnTimeline} із ${totalScenes} візуальних сцен.`);
    }
    for (let i = 1; i < timelineVisualClips.length; i++) {
      const prevEnd = timelineVisualClips[i - 1].startSec + timelineVisualClips[i - 1].durationSec;
      const curStart = timelineVisualClips[i].startSec;
      if (Math.abs(curStart - prevEnd) > 0.6) {
        timingNotes.push(
          `Розрив або накладання між кліпами сцени #${timelineVisualClips[i - 1].sceneIndex ?? i} (кінець ${prevEnd.toFixed(1)}s) та сцени #${timelineVisualClips[i].sceneIndex ?? i + 1} (старт ${curStart.toFixed(1)}s).`
        );
      }
    }
    const totalTimelineDur = timelineVisualClips.reduce((s, c) => s + (c.durationSec || 0), 0);
    if (subtitles?.enabled && subtitles.cues?.length) {
      const lastCueEnd = Math.max(...subtitles.cues.map((c) => c.endSec));
      if (lastCueEnd > totalTimelineDur + 1.5) {
        timingNotes.push(
          `Останній субтитр завершується на ${lastCueEnd.toFixed(1)}s, що перевищує таймлайн (${totalTimelineDur.toFixed(1)}s).`
        );
      }
    }
    if (timingNotes.length > 0) {
      warnings.push(...timingNotes);
      checks.push({
        id: 'timing_and_narrative_transitions',
        title: '6. Таймінг, переходи та синхронізація субтитрів',
        status: 'Warning',
        severity: 'medium',
        targetModule: 'ai_producer',
        details: timingNotes.join(' '),
        recommendation: 'Перезберіть шкалу зі сцен та голосу в AI Producer і перевірте переходи.',
      });
    } else {
      checks.push({
        id: 'timing_and_narrative_transitions',
        title: '6. Таймінг, переходи та синхронізація субтитрів',
        status: 'Passed',
        severity: 'info',
        targetModule: 'ai_producer',
        details: `Послідовні безшовні переходи (${scenesOnTimeline} кліпів, ${totalTimelineDur.toFixed(1)}с), субтитри узгоджені.`,
      });
    }
  } else {
    checks.push({
      id: 'timing_and_narrative_transitions',
      title: '6. Таймінг, переходи та синхронізація субтитрів',
      status: 'Warning',
      severity: 'low',
      targetModule: 'ai_producer',
      details: 'Монтажна шкала AI Producer ще не сформована — виконайте збірку перед рендерингом.',
    });
    warnings.push('Монтажна шкала AI Producer ще не сформована.');
  }

  // Check 7: No unrelated placeholder content silently inserted
  const toneVoiceSegs = voiceSegs.filter(
    (s) =>
      s.voiceoverEnabled !== false &&
      (s.modelId === 'local-wav-synth' ||
        (s.providerUsed || '').toLowerCase().includes('placeholder') ||
        (s.providerUsed || '').toLowerCase().includes('tone'))
  );
  const proceduralVisuals = visualItems.filter(
    (i) =>
      i.modelId === 'local-procedural-visual' ||
      i.consistencySupportLevel === 'procedural_non_diffusion' ||
      (i.sourceType === 'generated_local' && (i.modelUsed || '').toLowerCase().includes('procedural'))
  );

  if (toneVoiceSegs.length > 0) {
    const pMsg = `Voice Studio містить ${toneVoiceSegs.length} тонових WAV-заготовок без людської мови (сцени: ${toneVoiceSegs.map((s) => s.sceneIndex).join(', ')}) — чесно позначено як таймінг-заготовка.`;
    placeholderDetections.push(pMsg);
    warnings.push(pMsg);
  }
  if (proceduralVisuals.length > 0) {
    const pMsg = `Visual Studio містить ${proceduralVisuals.length} процедурних PNG-карток сцен замість дифузійної генерації (сцени: ${proceduralVisuals.map((i) => i.sceneIndex).join(', ')}) — чесно позначено.`;
    placeholderDetections.push(pMsg);
    warnings.push(pMsg);
  }

  checks.push({
    id: 'silent_placeholder_audit',
    title: '7. Контроль прихованих заглушок та плейсхолдерів',
    status: placeholderDetections.length > 0 ? 'Warning' : 'Passed',
    severity: placeholderDetections.length > 0 ? 'medium' : 'info',
    targetModule: toneVoiceSegs.length > 0 ? 'voice_studio' : 'visual_studio',
    details:
      placeholderDetections.length > 0
        ? placeholderDetections.join(' ')
        : 'Усі аудіо- та візуальні асети походять від нейромережевих моделей або завантажені користувачем (без тонових/процедурних замін).',
  });

  const passed = checks.filter((c) => c.status === 'Passed').length;
  const warning = checks.filter((c) => c.status === 'Warning').length;
  const failed = checks.filter((c) => c.status === 'Failed').length;

  const overallStatus: ConsistencyCheckStatus =
    failed > 0 || blockingErrors.length > 0 ? 'Failed' : warning > 0 ? 'Warning' : 'Passed';

  return {
    checkedAt: new Date().toISOString(),
    overallStatus,
    hasBlockingErrors: blockingErrors.length > 0 || failed > 0,
    blockingErrors,
    warnings,
    placeholderDetections,
    checks,
    summary: {
      totalScenes,
      scenesWithValidVisuals,
      scenesWithValidAudio,
      scenesOnTimeline,
      passed,
      warning,
      failed,
    },
  };
}
