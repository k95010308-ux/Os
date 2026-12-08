import {
  ModuleContractDefinition,
  ModuleId,
  ModuleMode,
  ModuleStageState,
  StageStatus,
} from './contracts';

export const PIPELINE_ORDER: ModuleId[] = [
  'story_lab',
  'voice_studio',
  'visual_studio',
  'subtitle_studio',
  'ai_producer',
  'thumbnail_studio',
  'metadata_studio',
  'youtube_auditor',
  'youtube_publisher',
  'channel_analytics',
];

export const MODULE_CONTRACTS: Record<ModuleId, ModuleContractDefinition> = {
  story_lab: {
    moduleId: 'story_lab',
    name: 'AI Story Lab',
    version: '1.0.0',
    order: 1,
    optional: false,
    dependencies: [],
    inputArtifacts: [],
    outputArtifact: 'script',
    supportedCapabilities: ['concept', 'genre_shaping', 'scene_plan', 'script_generation', 'text_analysis'],
    implementationState: 'Fully Implemented',
  },
  voice_studio: {
    moduleId: 'voice_studio',
    name: 'Voice Studio',
    version: '1.0.0',
    order: 2,
    optional: false,
    dependencies: ['story_lab'],
    inputArtifacts: ['script'],
    outputArtifact: 'audio_voice',
    supportedCapabilities: ['voice_catalog', 'chunked_tts', 'local_synth', 'audio_trim_split_merge'],
    implementationState: 'Fully Implemented',
  },
  visual_studio: {
    moduleId: 'visual_studio',
    name: 'Visual Studio',
    version: '1.0.0',
    order: 3,
    optional: false,
    dependencies: ['story_lab'],
    inputArtifacts: ['script'],
    outputArtifact: 'visual_library',
    supportedCapabilities: ['scene_analysis', 'style_bible', 'local_scene_render', 'file_upload', 'paid_ai_image_optin'],
    implementationState: 'Fully Implemented',
  },
  subtitle_studio: {
    moduleId: 'subtitle_studio',
    name: 'Subtitle Studio',
    version: '1.0.0',
    order: 4,
    optional: true,
    dependencies: ['story_lab'],
    inputArtifacts: ['script', 'audio_voice'],
    outputArtifact: 'subtitles',
    supportedCapabilities: ['auto_cue_sync', 'audio_transcription', 'srt_export', 'vtt_export', 'skip_stage'],
    implementationState: 'Fully Implemented',
  },
  ai_producer: {
    moduleId: 'ai_producer',
    name: 'AI Producer',
    version: '1.0.0',
    order: 5,
    optional: false,
    dependencies: ['voice_studio', 'visual_studio'],
    inputArtifacts: ['script', 'audio_voice', 'visual_library', 'subtitles'],
    outputArtifact: 'final_video',
    supportedCapabilities: ['multitrack_timeline', 'audio_mixing', 'ffmpeg_mp4_render', 'final_video_review'],
    implementationState: 'Fully Implemented',
  },
  thumbnail_studio: {
    moduleId: 'thumbnail_studio',
    name: 'Thumbnail Studio',
    version: '1.0.0',
    order: 6,
    optional: false,
    dependencies: ['story_lab'],
    inputArtifacts: ['script', 'visual_library'],
    outputArtifact: 'thumbnail',
    supportedCapabilities: ['canvas_composer', 'contrast_check', 'small_preview', 'png_export'],
    implementationState: 'Fully Implemented',
  },
  metadata_studio: {
    moduleId: 'metadata_studio',
    name: 'Metadata Studio',
    version: '1.0.0',
    order: 7,
    optional: false,
    dependencies: ['story_lab'],
    inputArtifacts: ['script', 'final_video'],
    outputArtifact: 'metadata',
    supportedCapabilities: ['title_variants', 'chapters', 'seo_validation', 'keyword_overlap'],
    implementationState: 'Fully Implemented',
  },
  youtube_auditor: {
    moduleId: 'youtube_auditor',
    name: 'YouTube Auditor',
    version: '1.0.0',
    order: 8,
    optional: false,
    dependencies: ['ai_producer', 'thumbnail_studio', 'metadata_studio'],
    inputArtifacts: ['final_video', 'thumbnail', 'metadata', 'subtitles'],
    outputArtifact: 'audit_report',
    supportedCapabilities: ['ffprobe_inspection', 'audio_loudness_check', 'contract_verification'],
    implementationState: 'Fully Implemented',
  },
  youtube_publisher: {
    moduleId: 'youtube_publisher',
    name: 'YouTube Publisher',
    version: '1.0.0',
    order: 9,
    optional: false,
    dependencies: ['youtube_auditor'],
    inputArtifacts: ['final_video', 'thumbnail', 'metadata', 'audit_report'],
    outputArtifact: 'publication_record',
    supportedCapabilities: ['youtube_data_api_v3', 'explicit_confirm_gate', 'release_package_export'],
    implementationState: 'Blocked by External Dependency',
    limitationNote: 'Пряме завантаження на YouTube потребує авторизованого Google OAuth токена з правами youtube.upload; без нього доступний експорт готового реліз-пакету.',
  },
  channel_analytics: {
    moduleId: 'channel_analytics',
    name: 'Channel Analytics',
    version: '1.0.0',
    order: 10,
    optional: true,
    dependencies: ['youtube_publisher'],
    inputArtifacts: ['publication_record'],
    outputArtifact: 'analytics_report',
    supportedCapabilities: ['youtube_analytics_v2', 'ai_recommendations'],
    implementationState: 'Blocked by External Dependency',
    limitationNote: 'Реальні метрики каналу (перегляди, CTR, утримання) доступні лише після підключення YouTube Analytics OAuth.',
  },
};

export function createInitialStages(nowIso: string): Record<ModuleId, ModuleStageState> {
  const result = {} as Record<ModuleId, ModuleStageState>;
  for (const id of PIPELINE_ORDER) {
    const contract = MODULE_CONTRACTS[id];
    result[id] = {
      moduleId: id,
      status: id === 'story_lab' ? 'Ready' : 'Not Started',
      mode: id === 'ai_producer' || id === 'thumbnail_studio' ? 'hybrid' : 'ai',
      optional: contract.optional,
      lastUpdatedAt: nowIso,
    };
  }
  return result;
}

export function areDependenciesSatisfied(
  moduleId: ModuleId,
  stages: Record<ModuleId, ModuleStageState>
): boolean {
  const deps = MODULE_CONTRACTS[moduleId].dependencies;
  return deps.every((depId) => {
    const depState = stages[depId];
    if (!depState) return false;
    if (depState.status === 'Approved' || depState.status === 'Completed') return true;
    if (depState.optional && depState.status === 'Skipped') return true;
    return false;
  });
}

export function recomputeReadiness(
  stages: Record<ModuleId, ModuleStageState>,
  nowIso: string
): Record<ModuleId, ModuleStageState> {
  const next = { ...stages };
  for (const id of PIPELINE_ORDER) {
    const current = next[id];
    if (
      current.status === 'Approved' ||
      current.status === 'Completed' ||
      current.status === 'Skipped' ||
      current.status === 'In Progress' ||
      current.status === 'Needs Review'
    ) {
      continue;
    }
    const satisfied = areDependenciesSatisfied(id, next);
    if (satisfied && current.status === 'Not Started') {
      next[id] = {
        ...current,
        status: 'Ready',
        lastUpdatedAt: nowIso,
      };
    }
  }
  return next;
}

export function approveStageAndAdvance(
  stages: Record<ModuleId, ModuleStageState>,
  moduleId: ModuleId,
  artifactId: string,
  versionId: string,
  nowIso: string
): { stages: Record<ModuleId, ModuleStageState>; unlockedModules: ModuleId[]; nextModule: ModuleId | null } {
  const updated: Record<ModuleId, ModuleStageState> = {
    ...stages,
    [moduleId]: {
      ...stages[moduleId],
      status: 'Approved',
      approvedArtifactId: artifactId,
      approvedVersionId: versionId,
      lastUpdatedAt: nowIso,
      errorMessage: undefined,
    },
  };

  const unlockedModules: ModuleId[] = [];
  for (const id of PIPELINE_ORDER) {
    if (id === moduleId) continue;
    const prevStatus = updated[id].status;
    if (
      (prevStatus === 'Not Started' || prevStatus === 'Blocked') &&
      areDependenciesSatisfied(id, updated)
    ) {
      updated[id] = {
        ...updated[id],
        status: 'Ready',
        lastUpdatedAt: nowIso,
      };
      unlockedModules.push(id);
    }
  }

  const currentIdx = PIPELINE_ORDER.indexOf(moduleId);
  let nextModule: ModuleId | null = null;
  for (let i = currentIdx + 1; i < PIPELINE_ORDER.length; i++) {
    const candidate = PIPELINE_ORDER[i];
    if (updated[candidate].status === 'Ready' || updated[candidate].status === 'Needs Review') {
      nextModule = candidate;
      break;
    }
  }

  return { stages: updated, unlockedModules, nextModule };
}

export function skipOptionalStage(
  stages: Record<ModuleId, ModuleStageState>,
  moduleId: ModuleId,
  nowIso: string
): { stages: Record<ModuleId, ModuleStageState>; nextModule: ModuleId | null } {
  const contract = MODULE_CONTRACTS[moduleId];
  if (!contract.optional) {
    throw new Error(`Module "${moduleId}" is mandatory and cannot be skipped.`);
  }

  const updated: Record<ModuleId, ModuleStageState> = {
    ...stages,
    [moduleId]: {
      ...stages[moduleId],
      status: 'Skipped',
      lastUpdatedAt: nowIso,
    },
  };

  const withReadiness = recomputeReadiness(updated, nowIso);
  const currentIdx = PIPELINE_ORDER.indexOf(moduleId);
  const nextModule = PIPELINE_ORDER[currentIdx + 1] ?? null;
  return { stages: withReadiness, nextModule };
}

export function setModuleMode(
  stages: Record<ModuleId, ModuleStageState>,
  moduleId: ModuleId,
  mode: ModuleMode,
  nowIso: string
): Record<ModuleId, ModuleStageState> {
  return {
    ...stages,
    [moduleId]: {
      ...stages[moduleId],
      mode,
      lastUpdatedAt: nowIso,
    },
  };
}

export function markStageStatus(
  stages: Record<ModuleId, ModuleStageState>,
  moduleId: ModuleId,
  status: StageStatus,
  nowIso: string,
  errorMessage?: string
): Record<ModuleId, ModuleStageState> {
  return {
    ...stages,
    [moduleId]: {
      ...stages[moduleId],
      status,
      errorMessage,
      lastUpdatedAt: nowIso,
    },
  };
}
