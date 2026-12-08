export type ModuleId =
  | 'story_lab'
  | 'voice_studio'
  | 'visual_studio'
  | 'subtitle_studio'
  | 'ai_producer'
  | 'thumbnail_studio'
  | 'metadata_studio'
  | 'youtube_auditor'
  | 'youtube_publisher'
  | 'channel_analytics';

export type ModuleMode = 'ai' | 'hybrid' | 'manual';

export type StageStatus =
  | 'Not Started'
  | 'Ready'
  | 'In Progress'
  | 'Needs Review'
  | 'Approved'
  | 'Skipped'
  | 'Not Applicable'
  | 'Blocked'
  | 'Failed'
  | 'Completed';

/** Diagnostic classification values used exclusively by system auditing. */
export type ModuleImplementationState =
  | 'Fully Implemented'
  | 'Partially Implemented'
  | 'Not Implemented'
  | 'Failed'
  | 'Blocked by External Dependency';

export type ArtifactType =
  | 'script'
  | 'audio_voice'
  | 'visual_library'
  | 'subtitles'
  | 'timeline_project'
  | 'final_video'
  | 'thumbnail'
  | 'metadata'
  | 'audit_report'
  | 'publication_record'
  | 'analytics_report';

export type ErrorCategory =
  | 'user'
  | 'provider'
  | 'api'
  | 'storage'
  | 'media'
  | 'workflow'
  | 'internal';

export type TaskOperationType =
  | 'story_generation'
  | 'text_analysis'
  | 'voice_tts'
  | 'speech_transcription'
  | 'image_generation'
  | 'music_generation'
  | 'sfx_generation'
  | 'producer_planning'
  | 'video_generation'
  | 'video_rendering'
  | 'material_audit'
  | 'analytics_insights';

export type ProviderInterfaceName =
  | 'TextGenerationProvider'
  | 'ReasoningProvider'
  | 'ContentAnalysisProvider'
  | 'TextToSpeechProvider'
  | 'VoiceProvider'
  | 'SpeechTimingProvider'
  | 'ImageGenerationProvider'
  | 'ImageEditingProvider'
  | 'VisualConsistencyProvider'
  | 'SpeechToTextProvider'
  | 'TimestampProvider'
  | 'SubtitleSegmentationProvider'
  | 'ProducerReasoningProvider'
  | 'EditPlanProvider'
  | 'VideoRenderProvider'
  | 'MusicGenerationProvider'
  | 'AmbienceProvider'
  | 'SoundEffectProvider'
  | 'AudioSelectionProvider'
  | 'ThumbnailGenerationProvider'
  | 'LayoutAnalysisProvider'
  | 'MetadataGenerationProvider'
  | 'SEOAnalysisProvider'
  | 'ChannelDataProvider'
  | 'ReportGenerationProvider';

export interface StoryCharacterSpec {
  id: string;
  name: string;
  role: string;
  visualDescription: string;
  clothingAndFeatures: string;
  referenceImageFileId?: string;
  referenceSeed?: number;
}

export interface StoryLocationSpec {
  id: string;
  name: string;
  visualCharacteristics: string;
  timeOfDay: string;
  lightingAndWeather: string;
  referenceImageFileId?: string;
}

export interface StyleConsistencyBible {
  stylePrompt: string;
  atmosphere: string;
  lightingPalette: string;
  cameraRules: string;
  negativeRules: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  consistencyStrategy: string;
}

export interface StoryBibleMetadata {
  atmosphere?: string;
  visualStyle?: string;
  lightingRules?: string;
  cameraRules?: string;
  characters: StoryCharacterSpec[];
  locations: StoryLocationSpec[];
}

export interface ScriptScene {
  id: string;
  index: number;
  title: string;
  narration: string;
  visualPrompt: string;
  audioCue: string;
  estimatedDurationSec: number;
  voiceoverEnabled?: boolean;
  // Scene-level intelligence (optional for backwards compatibility with existing projects)
  whatHappens?: string;
  characterIds?: string[];
  charactersSummary?: string;
  locationId?: string;
  locationSummary?: string;
  timeAndLighting?: string;
  shotComposition?: string;
  continuityFromPrev?: string;
  continuityToNext?: string;
}

export interface ScriptArtifactPayload {
  idea: string;
  concept: string;
  genre: string;
  audience: string;
  language: string;
  narrativeStyle: string;
  targetDurationMin: number;
  structureNotes: string;
  scenes: ScriptScene[];
  storyBible?: StoryBibleMetadata;
  analysisSummary?: string;
  modelUsed?: string;
  modelVersion?: string;
  providerId?: string;
  modelId?: string;
  correspondenceWarnings?: string[];
  correspondenceStatus?: 'aligned' | 'warning' | 'mismatch' | 'missing';
}

export type VoiceSegmentStatus = 'pending' | 'queued' | 'generating' | 'ready' | 'error' | 'blocked';

export interface VoiceSegment {
  id: string;
  sceneId: string;
  sceneIndex: number;
  text: string;
  voiceName: string;
  language: string;
  speed: number;
  intonation: string;
  style: string;
  volume: number;
  voiceoverEnabled?: boolean;
  generationStatus?: VoiceSegmentStatus;
  errorMessage?: string;
  blockedReason?: string;
  mediaFileId?: string;
  mediaUrl?: string;
  fileSizeBytes?: number;
  durationSec: number;
  providerUsed: string;
  providerId?: string;
  modelId?: string;
  modelVersion?: string;
  taskId?: string;
  retryCount?: number;
  audioVerifiedByFfprobe?: boolean;
  handledWithoutAudio?: boolean;
  skippedVoiceReason?: string;
  trimStartSec?: number;
  trimEndSec?: number;
}

export interface VoiceArtifactPayload {
  segments: VoiceSegment[];
  combinedMediaFileId?: string;
  combinedMediaUrl?: string;
  totalDurationSec: number;
  voiceCatalogId: string;
  ttsProviderId?: string;
  completenessVerified?: boolean;
}

export type ConsistencySupportLevel =
  | 'reference_supported'
  | 'prompt_and_seed_only'
  | 'procedural_non_diffusion'
  | 'user_uploaded';

export interface VisualAssetItem {
  id: string;
  sceneId: string;
  sceneIndex: number;
  description: string;
  directorPrompt?: string;
  sceneGoal?: string;
  charactersNote?: string;
  locationNote?: string;
  timeAndLightingNote?: string;
  atmosphereNote?: string;
  continuityNote?: string;
  referenceCharacterIds?: string[];
  referenceLocationId?: string;
  referenceImageFileId?: string;
  consistencySeed?: number;
  consistencySupportLevel?: ConsistencySupportLevel;
  consistencyLimitation?: string;
  styleBible: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  sourceType: 'generated_local' | 'generated_ai' | 'uploaded' | 'stock';
  mediaFileId: string;
  mediaUrl: string;
  mimeType: string;
  durationSec: number;
  providerId?: string;
  modelId?: string;
  modelUsed?: string;
  modelVersion?: string;
  taskId?: string;
  retryCount?: number;
  errorDetails?: string;
  generatedAt?: string;
}

export interface VisualArtifactPayload {
  styleBible: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  items: VisualAssetItem[];
  directorSummary?: string;
  consistencyGuaranteeNote?: string;
}

export interface SceneIntelligenceUnit {
  sceneId: string;
  sceneIndex: number;
  title: string;
  previousSceneId?: string;
  nextSceneId?: string;
  whatHappens: string;
  whoAppears: StoryCharacterSpec[];
  whereItHappens: StoryLocationSpec | null;
  timeAndLighting: string;
  whatViewerSees: string;
  whatViewerHears: string;
  audioCue: string;
  continuityFromPrev: string;
  continuityToNext: string;
  estimatedDurationSec: number;
  actualVoiceDurationSec?: number;
  voiceoverEnabled: boolean;
  linkedAssets: {
    voiceMediaFileId?: string;
    voiceMediaUrl?: string;
    voiceProviderUsed?: string;
    visualMediaFileId?: string;
    visualMediaUrl?: string;
    visualSourceType?: VisualAssetItem['sourceType'];
    visualModelUsed?: string;
    consistencySupportLevel?: ConsistencySupportLevel;
    subtitleCuesCount: number;
    timelineClipIds: string[];
  };
}

export interface SharedProjectContext {
  schemaVersion: '1.0.0';
  projectId: string;
  projectTitle: string;
  generatedAt: string;
  sourceOfTruth: {
    storyLabApproved: boolean;
    storyLabVersionId?: string;
    voiceApproved: boolean;
    voiceVersionId?: string;
    visualApproved: boolean;
    visualVersionId?: string;
    subtitlesApproved: boolean;
    subtitlesSkipped: boolean;
    producerApproved: boolean;
  };
  story: {
    idea: string;
    concept: string;
    genre: string;
    atmosphere: string;
    audience: string;
    language: string;
    narrativeStyle: string;
    structureNotes: string;
    targetDurationMin: number;
  };
  characters: StoryCharacterSpec[];
  locations: StoryLocationSpec[];
  visualStyleBible: StyleConsistencyBible;
  scenes: SceneIntelligenceUnit[];
  approvedArtifacts: Array<{
    moduleId: ModuleId;
    artifactId: string;
    activeVersionId: string;
    approvedVersionId?: string;
    status: StageStatus;
  }>;
  totalEstimatedDurationSec: number;
  totalActualVoiceDurationSec: number;
}

export interface SubtitleCue {
  id: string;
  index: number;
  startSec: number;
  endSec: number;
  text: string;
}

export interface SubtitleStyle {
  fontFamily: string;
  fontSize: number;
  textColor: string;
  backgroundColor: string;
  position: 'bottom' | 'middle' | 'top';
}

export interface SubtitleArtifactPayload {
  enabled: boolean;
  cues: SubtitleCue[];
  style: SubtitleStyle;
  srtContent: string;
  vttContent: string;
  srtFileId?: string;
  vttFileId?: string;
  modelUsed?: string;
  modelVersion?: string;
}

export type TimelineTrackType =
  | 'video'
  | 'images'
  | 'voice'
  | 'music'
  | 'ambience'
  | 'sfx'
  | 'subtitles';

export interface AudioSourceAttribution {
  source: string;
  licence: string;
  commercialUseAllowed: boolean;
  originType: 'generated_local' | 'free_library' | 'user_uploaded';
  notes?: string;
}

export type MotionTreatment = 'static' | 'zoom_in' | 'zoom_out' | 'pan_left' | 'pan_right';

export interface TimelineClip {
  id: string;
  track: TimelineTrackType;
  label: string;
  mediaFileId?: string;
  mediaUrl?: string;
  startSec: number;
  durationSec: number;
  trimStartSec: number;
  volume: number; // 0 to 1.5
  fadeInSec: number;
  fadeOutSec: number;
  transition?: 'none' | 'fade' | 'crossfade';
  motionTreatment?: MotionTreatment;
  sceneIndex?: number;
  audioAttribution?: AudioSourceAttribution;
}

export interface EditPlanScene {
  sceneIndex: number;
  title: string;
  startSec: number;
  durationSec: number;
  visualLabel: string;
  transition: 'none' | 'fade' | 'crossfade';
  motionTreatment: MotionTreatment;
  animationNote: string;
  narrationSyncNote: string;
  musicAmbienceCue: string;
  sfxCue: string;
  pacingNote: string;
}

export interface ProducerEditPlan {
  generatedAt: string;
  reasoningModelUsed: string;
  reasoningModelVersion: string;
  overallPacing: string;
  storyMood: string;
  audioMixStrategy: string;
  subtitlesSynced: boolean;
  scenes: EditPlanScene[];
}

export interface AudioMixSettings {
  voiceGain: number;
  musicGain: number;
  ambienceGain: number;
  sfxGain: number;
}

export interface RenderConfig {
  resolution: '1280x720' | '1920x1080' | '1080x1920';
  format: 'mp4' | 'webm';
  fps: 24 | 30;
  includeSubtitles: boolean;
}

export interface ProducerArtifactPayload {
  clips: TimelineClip[];
  mix: AudioMixSettings;
  renderConfig: RenderConfig;
  editPlan?: ProducerEditPlan;
  renderedVideoFileId?: string;
  renderedVideoUrl?: string;
  renderedDurationSec?: number;
  renderedFileSizeBytes?: number;
  renderedAt?: string;
  renderJobId?: string;
  aiSuggestions?: string[];
}

export interface ThumbnailArtifactPayload {
  concept: string;
  titleText: string;
  subtitleText: string;
  bgColor: string;
  accentColor: string;
  textColor: string;
  sourceImageUrl?: string;
  mediaFileId?: string;
  mediaUrl?: string;
  contrastRatio?: number;
  readabilityNotes?: string;
  modelUsed?: string;
}

export interface VideoChapter {
  timestamp: string;
  title: string;
}

export interface MetadataVariant {
  id: string;
  label: string;
  title: string;
  description: string;
}

export interface MetadataArtifactPayload {
  activeVariantId: string;
  variants: MetadataVariant[];
  tags: string[];
  hashtags: string[];
  keywords: string[];
  category: string;
  language: string;
  chapters: VideoChapter[];
  analysis?: MetadataAnalysisResult;
  modelUsed?: string;
  modelVersion?: string;
}

export interface MetadataAnalysisResult {
  titleLength: number;
  titleStatus: 'optimal' | 'short' | 'too_long';
  readabilityScore: number;
  duplicateWords: string[];
  chaptersValid: boolean;
  chapterErrors: string[];
  keywordCoveragePercent: number;
  warnings: string[];
}

export type AuditCheckStatus = 'Passed' | 'Warning' | 'Failed' | 'Not Applicable';

export interface AuditCheckItem {
  id: string;
  title: string;
  status: AuditCheckStatus;
  verifiedBy: 'ffprobe' | 'filesystem' | 'contract' | 'heuristic' | 'unverifiable';
  severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
  description: string;
  cause?: string;
  recommendation?: string;
  targetModule?: ModuleId;
  measuredValue?: string;
}

export interface AuditReportPayload {
  overallStatus: AuditCheckStatus;
  checkedAt: string;
  checks: AuditCheckItem[];
  summary: {
    passed: number;
    warning: number;
    failed: number;
    notApplicable: number;
  };
}

export interface PublicationPayload {
  channelId?: string;
  channelTitle?: string;
  privacyStatus: 'private' | 'unlisted' | 'public';
  scheduledAt?: string;
  status: 'not_published' | 'uploading' | 'published' | 'error';
  youtubeVideoId?: string;
  youtubeUrl?: string;
  publishedAt?: string;
  errorMessage?: string;
}

export interface ArtifactVersion<T = unknown> {
  versionId: string;
  versionNumber: number;
  label: string;
  createdAt: string;
  createdByMode: ModuleMode;
  status: 'candidate' | 'approved' | 'archived';
  payload: T;
  notes?: string;
  providerId?: string;
  modelId?: string;
  modelUsed?: string;
  modelVersion?: string;
  operation?: string;
  generationParams?: Record<string, unknown>;
  taskId?: string;
  retryCount?: number;
  errorDetails?: string;
  generatedAt?: string;
  fallbackUsed?: boolean;
  fallbackReason?: string;
  attributionStatus?: 'verified' | 'manual' | 'legacy_unattributed' | 'unknown';
}

export interface ArtifactRecord<T = unknown> {
  artifactId: string;
  projectId: string;
  moduleId: ModuleId;
  type: ArtifactType;
  activeVersionId: string;
  approvedVersionId?: string;
  versions: ArtifactVersion<T>[];
  updatedAt: string;
}

export interface ModuleStageState {
  moduleId: ModuleId;
  status: StageStatus;
  mode: ModuleMode;
  optional: boolean;
  approvedArtifactId?: string;
  approvedVersionId?: string;
  lastUpdatedAt: string;
  errorMessage?: string;
}

export interface ProjectSettings {
  defaultLanguage: string;
  defaultGenre: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  targetDurationMin: number;
}

export interface ProjectRecord {
  id: string;
  title: string;
  description: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string;
  settings: ProjectSettings;
  stages: Record<ModuleId, ModuleStageState>;
}

export interface ModuleContractDefinition {
  moduleId: ModuleId;
  name: string;
  version: string;
  order: number;
  optional: boolean;
  dependencies: ModuleId[];
  inputArtifacts: ArtifactType[];
  outputArtifact: ArtifactType;
  supportedCapabilities: string[];
  implementationState: ModuleImplementationState;
  limitationNote?: string;
}

export interface MediaFileRecord {
  id: string;
  projectId: string;
  kind: 'audio' | 'image' | 'video' | 'subtitle' | 'thumbnail' | 'other';
  filename: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  durationSec?: number;
  width?: number;
  height?: number;
  createdAt: string;
  sha256?: string;
  audioAttribution?: AudioSourceAttribution;
  modelUsed?: string;
}

export type JobStatus =
  | 'queued'
  | 'processing'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'recoverable'
  | 'cancelled';

export interface JobCheckpoint {
  step: string;
  completedAt: string;
  note?: string;
}

export interface JobRecord {
  id: string;
  projectId: string;
  moduleId: ModuleId;
  operation: string;
  operationKey?: string;
  idempotencyKey?: string;
  status: JobStatus;
  progress: number;
  attempts: number;
  retryCount?: number;
  maxRetries?: number;
  lastAttemptAt?: string;
  nextRetryAt?: string;
  resumable?: boolean;
  lastCompletedSceneIndex?: number;
  checkpoints?: JobCheckpoint[];
  intermediateArtifacts?: string[];
  providerId?: string;
  modelId?: string;
  inputPayload?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  errorCategory?: ErrorCategory;
  errorMessage?: string;
  failureReason?: string;
  resultSummary?: string;
  outputMediaFileId?: string;
  outputMediaUrl?: string;
  outputDurationSec?: number;
  outputSizeBytes?: number;
}

export interface EventRecord {
  id: string;
  timestamp: string;
  type: string;
  projectId?: string;
  moduleId?: ModuleId;
  summary: string;
  payload?: Record<string, unknown>;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  moduleId: string;
  component: string;
  taskId?: string;
  category?: ErrorCategory;
  message: string;
  recoverable: boolean;
  affectedModules: string[];
}

export interface ProviderCapabilityProfile {
  supportsStructuredJson: boolean;
  supportsIntelligibleSpeech: boolean;
  supportsSceneVisualDiffusion: boolean;
  supportsCharacterReference: boolean;
  supportsSeedLock: boolean;
  supportsWordTimestamps: boolean;
  supportsVideoComposition: boolean;
  supportedFormats: string[];
  knownLimitations: string[];
}

export interface ProviderModelInfo {
  id: string;
  name: string;
  exactVersion: string;
  providerId: string;
  operations: TaskOperationType[];
  interfaces: ProviderInterfaceName[];
  execution: 'local' | 'hosted_optional' | 'excluded_paid';
  downloadableWeights: boolean;
  weightsSource?: string;
  licence: string;
  commercialUseNote: string;
  languages: string[];
  verifiedLanguages: string[];
  languageNotes: string;
  hardwareRequirements: string;
  memoryStorageRequirements: string;
  minRamGb: number;
  recommendedRamGb?: number;
  minVramGb: number;
  recommendedVramGb?: number;
  minStorageGb: number;
  quantizedAlternative?: string;
  cpuAlternativeId?: string;
  qualitySpeedNotes: string;
  tier: 'free' | 'local' | 'paid';
  estimatedCostLabel: string;
  limits: string;
  hostedQuotaWarning?: string;
  connectionRequirement: string;
  available: boolean;
  configured?: boolean;
  reachable?: boolean;
  authenticated?: boolean;
  modelAvailable?: boolean;
  capable?: boolean;
  quotaStatus?: 'ok' | 'limited' | 'cooldown' | 'exhausted' | 'unknown' | 'unapplicable';
  endpoint?: string;
  lastCheckedAt?: string;
  lastSuccessfulTestAt?: string;
  lastError?: string;
  cooldownUntil?: string;
  healthStatus: 'ready' | 'unconfigured' | 'offline' | 'excluded' | 'cooldown' | 'incompatible';
  capabilities?: ProviderCapabilityProfile;
}

export interface ProviderRecord {
  id: string;
  name: string;
  serviceType: 'cloud_ai_optional' | 'local_engine' | 'local_endpoint' | 'external_platform';
  execution: 'local' | 'hosted_optional' | 'external';
  connected: boolean;
  available: boolean;
  limitations: string;
  costPolicy: string;
  models: ProviderModelInfo[];
}

export interface HardwareProfile {
  os: 'linux' | 'windows' | 'macos' | 'android' | 'ios';
  deviceClass: 'desktop_gpu' | 'desktop_cpu' | 'laptop' | 'cloud_ide' | 'mobile';
  cpuCores: number;
  ramGb: number;
  gpuName: string;
  vramGb: number;
  freeStorageGb: number;
}

export interface LocalEndpointsConfig {
  llmBackend: 'ollama' | 'openai_compat';
  llmBaseUrl: string;
  llmModelName: string;
  ttsBackend: 'piper_http' | 'kokoro_http' | 'qwen3_tts_http' | 'local_wav';
  ttsBaseUrl: string;
  ttsVoiceId: string;
  imageBackend: 'comfyui' | 'automatic1111' | 'diffusers_http' | 'local_procedural';
  imageBaseUrl: string;
  sttBackend: 'faster_whisper_http' | 'whisper_cpp_http' | 'script_sync';
  sttBaseUrl: string;
  audioBackend: 'ace_step_http' | 'local_synth';
  audioBaseUrl: string;
}

export interface RoutingPreferences {
  mode: 'automatic' | 'manual';
  failoverEnabled: boolean;
  allowHostedFreeTier: boolean;
  paidApiOptIn: boolean;
  manualSelections: Partial<Record<TaskOperationType, string>>;
  backupSelections?: Partial<Record<TaskOperationType, string[]>>;
  disabledProviderIds?: string[];
  disabledModelIds?: string[];
  localEndpoints: LocalEndpointsConfig;
  targetHardware: HardwareProfile;
}

export type UiTheme = 'light' | 'dark';

export interface GlobalSettings {
  uiLanguage: 'uk' | 'en';
  theme: UiTheme;
  defaultResolution: '1280x720' | '1920x1080' | '1080x1920';
  routing: RoutingPreferences;
}

// ---- FULL CREATOROS SYSTEM AUDIT TYPES ----
export type SystemAuditRunStatus = 'idle' | 'running' | 'completed' | 'partial' | 'failed';

export type SystemAuditSeverity = 'critical' | 'high' | 'medium' | 'low';

export type SystemAuditClassification =
  | 'confirmed_error'
  | 'potential_issue'
  | 'incomplete_functionality'
  | 'architecture_weakness'
  | 'recommended_improvement';

export type SystemAuditArea =
  | 'architecture'
  | 'module_exchange'
  | 'frontend'
  | 'backend'
  | 'api_integrations'
  | 'ai_providers'
  | 'storage'
  | 'artifact_transfer'
  | 'ai_workflows'
  | 'stability_performance'
  | 'missing_functionality';

export interface SystemAuditRecommendation {
  what: string;
  why: string;
  how: string;
  affectedModules: string[];
  risks: string;
  priorityOrder: number;
}

export interface SystemAuditIssue {
  id: string;
  signature: string;
  title: string;
  affectedComponent: string;
  area: SystemAuditArea;
  classification: SystemAuditClassification;
  severity: SystemAuditSeverity;
  description: string;
  exactLocation: string;
  rootCause: string;
  evidence: string;
  recommendation: SystemAuditRecommendation;
}

export type AuditTestLevel =
  | 'STATIC_CHECK'
  | 'CONFIG_CHECK'
  | 'HEALTH_CHECK'
  | 'UNIT_TEST'
  | 'INTEGRATION_TEST'
  | 'RUNTIME_TEST'
  | 'REAL_PROJECT_TEST'
  | 'END_TO_END_TEST';

export type AuditCheckCategory =
  | 'architecture'
  | 'runtime_api'
  | 'static_check'
  | 'config_check'
  | 'endpoint_health'
  | 'storage_integrity'
  | 'live_probe'
  | 'functional_test'
  | 'unit_test'
  | 'integration_test'
  | 'e2e_test';

export type AuditFunctionalTestStatus = 'Passed' | 'Failed' | 'Warning' | 'Not Tested' | 'Blocked';

export interface SystemAuditFunctionalTest {
  id: string;
  name: string;
  level?: AuditTestLevel;
  category: AuditCheckCategory;
  status: AuditFunctionalTestStatus;
  durationMs: number;
  details: string;
  realInputsType?: string;
  expectedResult?: string;
  actualResult?: string;
  limitations?: string;
  evidence?: string;
  testedBehavior?: string;
  endpointOrTarget?: string;
}

export interface SystemAuditCheckedComponent {
  id: string;
  name: string;
  area: SystemAuditArea;
  category?: AuditCheckCategory;
  status: 'checked' | 'warning' | 'error';
  details: string;
  durationMs: number;
}

export interface SystemAuditUncheckedComponent {
  id: string;
  name: string;
  area: SystemAuditArea;
  reason: string;
}

export interface SystemAuditSummaryCounts {
  totalIssues: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  confirmedErrors: number;
  potentialIssues: number;
  incompleteFunctionality: number;
  architectureWeaknesses: number;
  recommendedImprovements: number;
}

export interface SystemAuditReport {
  id: string;
  appName: string;
  appVersion: string;
  packageName: string;
  status: SystemAuditRunStatus;
  startedAt: string;
  completedAt?: string;
  progress: number;
  currentStep: string;
  completedSteps: string[];
  scope: SystemAuditArea[];
  checkedComponents: SystemAuditCheckedComponent[];
  uncheckedComponents: SystemAuditUncheckedComponent[];
  functionalTests?: SystemAuditFunctionalTest[];
  previousAuditId?: string;
  previousAuditDiffSummary?: string;
  issues: SystemAuditIssue[];
  summary: SystemAuditSummaryCounts;
  conclusion: string;
  failureReason?: string;
  reportText: string;
}

export interface SystemAuditListItem {
  id: string;
  status: SystemAuditRunStatus;
  startedAt: string;
  completedAt?: string;
  progress: number;
  currentStep: string;
  summary: SystemAuditSummaryCounts;
  checkedCount: number;
  uncheckedCount: number;
}

export interface SystemAuditFunctionalTestDelta {
  id: string;
  name: string;
  level?: AuditTestLevel;
  baseStatus: AuditFunctionalTestStatus | 'missing';
  targetStatus: AuditFunctionalTestStatus | 'missing';
}

export interface SystemAuditComparison {
  baseAuditId: string;
  targetAuditId: string;
  baseDate: string;
  targetDate: string;
  addedIssues: SystemAuditIssue[];
  resolvedIssues: SystemAuditIssue[];
  unchangedCount: number;
  regressionCount?: number;
  severityRegressions?: SystemAuditIssue[];
  functionalTestChanges?: SystemAuditFunctionalTestDelta[];
  severityDelta: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    total: number;
  };
}

export type StorageRecoveryClassification =
  | 'ok'
  | 'recoverable'
  | 'missing_regeneratable'
  | 'missing_unrecoverable'
  | 'invalid_reference'
  | 'path_config_error'
  | 'corrupted_file';

export interface MediaHealthInfo {
  mediaFileId: string;
  filename: string;
  kind: MediaFileRecord['kind'];
  projectId: string;
  existsOnDisk: boolean;
  readable: boolean;
  integrityOk: boolean;
  integrityError?: string;
  sizeBytesInDb: number;
  sizeBytesOnDisk?: number;
  sha256Expected?: string;
  sha256Actual?: string;
  hashMatched?: boolean;
  classification: StorageRecoveryClassification;
  linkedModules: ModuleId[];
  linkedArtifactIds: string[];
  linkedVersionIds: string[];
  sceneIndices: number[];
  recoverySourcePath?: string;
  recommendedAction: string;
}

export interface StorageBackupInfo {
  id: string;
  createdAt: string;
  path: string;
  dbSizeBytes: number;
  mediaFilesSnapshotted: number;
  projectCount: number;
}

export interface StorageRecoveryScanReport {
  scannedAt: string;
  configuredMediaDir: string;
  resolvedMediaDir: string;
  dbPath: string;
  pathConfigOk: boolean;
  pathConfigIssue?: string;
  totalDbMediaRecords: number;
  validFilesOnDisk: number;
  corruptedFilesOnDisk: number;
  missingFilesCount: number;
  recoverableCount: number;
  missingRegeneratableCount: number;
  missingUnrecoverableCount: number;
  invalidReferenceCount: number;
  unreferencedPhysicalFilesCount: number;
  records: MediaHealthInfo[];
  backups: StorageBackupInfo[];
}


