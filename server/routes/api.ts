import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import express, { Router } from 'express';
import {
  ArtifactRecord,
  ArtifactType,
  ArtifactVersion,
  AudioMixSettings,
  AudioSourceAttribution,
  ModuleId,
  ModuleMode,
  ProducerArtifactPayload,
  RenderConfig,
  ScriptArtifactPayload,
  ScriptScene,
  TimelineClip,
} from '../../src/shared/contracts';
import {
  approveStageAndAdvance,
  createInitialStages,
  markStageStatus,
  MODULE_CONTRACTS,
  PIPELINE_ORDER,
  setModuleMode,
  skipOptionalStage,
} from '../../src/shared/workflowLogic';
import { evaluateModelFeasibility } from '../../src/shared/hardwareFeasibility';
import { analyzeMetadata } from '../../src/shared/metadataAnalyzer';
import { cuesToSrt, cuesToVtt, generateSubtitleCuesFromScenes } from '../../src/shared/subtitleUtils';
import { parseProviderQuotaError } from '../../src/shared/quotaRetry';
import { evaluateVoiceBatchCompleteness } from '../../src/shared/voiceBatchManager';
import { validateAiProducerRenderInputs } from '../../src/shared/artifactValidation';
import { compareAuditReports } from '../../src/shared/systemAuditUtils';
import {
  buildSharedProjectContext,
  deterministicSeedForProject,
} from '../../src/shared/projectContext';
import { validateGlobalStoryConsistency } from '../../src/shared/globalConsistencyValidator';
import {
  describeVisualConsistencySupport,
  evaluateProviderCapabilities,
} from '../../src/shared/providerCapabilities';
import { checkMediaFileDiskStatus, validateModuleApprovalServerSide } from '../core/artifactValidator';
import { listAuditReportSummaries } from '../core/auditStore';
import { emitPlatformEvent } from '../core/eventBus';
import { logPlatformEvent, sanitizePayloadForStorage } from '../core/logger';
import { executeSafeMediaCleanup, scanMediaStorageCleanup } from '../core/storageCleanup';
import {
  buildMediaHealthLookupSync,
  createStorageBackup,
  listStorageBackups,
  restoreStorageBackup,
  scanStorageIntegrityAndRecovery,
} from '../core/storageRecovery';
import {
  getActiveAuditRun,
  getLiveOrStoredAuditReport,
  startSystemAuditRun,
} from '../core/systemAuditor';
import {
  detectServerHardwareDefaults,
  getLastStartupIntegrityCheck,
  getMediaStorageStats,
  getStorageConfigDiagnostic,
  isProjectDeleted,
  loadDb,
  normalizeRoutingPreferences,
  resolveSafeMediaPath,
  resolveTempMediaPath,
  saveDb,
  saveMediaBuffer,
} from '../core/storage';
import { deleteProjectPersistently } from '../core/projectLifecycle';
import { executeClearLibrary, previewClearLibrary } from '../core/libraryCleanup';
import {
  cancelJob,
  classifyDetailedErrorCategory,
  classifyErrorCategory,
  createJob,
  findActiveJob,
  getJobById,
  markJobResumed,
  pauseJob,
  recordJobCheckpoint,
  updateJob,
} from '../core/taskManager';
import { getProviderCatalog, routeTask } from '../providers/providerRegistry';
import { getProviderRuntimeStates, recordProviderTestOutcome } from '../providers/providerQueue';
import {
  buildProviderDiagnosticReport,
  recordProviderDiagnosticEvent,
} from '../providers/providerDiagnosticReport';
import { normalizeTtsAudioBuffer } from '../media/audioNormalizer';
import { providerGateway } from '../providers/providerAbstraction';
import {
  generateAmbientAudioWav,
  generateProceduralScenePng,
  mergeAudioFiles,
  probeMediaFile,
  processAudioClip,
  renderProjectVideo,
} from '../media/mediaProcessor';
import { runRealYouTubeAudit } from '../media/realAuditor';

const execFileAsync = promisify(execFile);

export function createApiRouter(): Router {
  const router = Router();

  function getManualModeBlockReason(projectId: unknown, moduleId: ModuleId): string | null {
    if (!projectId) return null;
    const pid = String(projectId);
    const db = loadDb();
    const project = db.projects.find((p) => p.id === pid);
    if (!project) return null;
    if (project.stages[moduleId]?.mode === 'manual') {
      return `Модуль ${MODULE_CONTRACTS[moduleId].name} перебуває у Manual Mode — автоматичні AI-запити заблоковані. Перемкніть режим на AI або Hybrid.`;
    }
    return null;
  }

  function upsertArtifactVersion<T>(params: {
    projectId: string;
    moduleId: ModuleId;
    type: ArtifactType;
    label: string;
    mode: ModuleMode;
    payload: T;
    notes?: string;
    approve?: boolean;
    replaceLatestCandidate?: boolean;
    providerId?: string;
    modelId?: string;
    modelUsed?: string;
    modelVersion?: string;
    operation?: string;
    generationParams?: Record<string, unknown>;
    taskId?: string;
    retryCount?: number;
    errorDetails?: string;
    fallbackUsed?: boolean;
    fallbackReason?: string;
  }): { artifact: ArtifactRecord<T>; version: ArtifactVersion<T>; nextModule?: ModuleId | null } {
    const db = loadDb();
    if (isProjectDeleted(db, params.projectId) || !db.projects.some((p) => p.id === params.projectId)) {
      throw new Error(`Проєкт "${params.projectId}" не існує або був видалений.`);
    }
    const now = new Date().toISOString();
    const resolvedModelUsed =
      params.modelUsed || (params.mode === 'manual' ? 'Manual User Authoring' : 'Unknown');
    const resolvedModelVersion =
      params.modelVersion || (params.mode === 'manual' ? 'manual' : 'unknown');
    const sanitizedGenerationParams = params.generationParams
      ? sanitizePayloadForStorage(params.generationParams)
      : undefined;
    const resolvedAttributionStatus: ArtifactVersion<T>['attributionStatus'] =
      params.mode === 'manual'
        ? 'manual'
        : params.providerId || params.modelId || (params.modelUsed && params.modelUsed !== 'Unknown')
          ? 'verified'
          : 'unknown';

    let artifact = db.artifacts.find(
      (a) => a.projectId === params.projectId && a.moduleId === params.moduleId
    ) as ArtifactRecord<T> | undefined;

    const latestIsCandidate = artifact && artifact.versions[0]?.status === 'candidate';
    if (artifact && params.replaceLatestCandidate && !params.approve && latestIsCandidate) {
      const updatedVersion: ArtifactVersion<T> = {
        ...artifact.versions[0],
        label: params.label || artifact.versions[0].label,
        createdAt: now,
        generatedAt: now,
        payload: params.payload,
        notes: params.notes ?? artifact.versions[0].notes,
        providerId: params.providerId ?? artifact.versions[0].providerId,
        modelId: params.modelId ?? artifact.versions[0].modelId,
        modelUsed: params.modelUsed ?? artifact.versions[0].modelUsed ?? resolvedModelUsed,
        modelVersion: params.modelVersion ?? artifact.versions[0].modelVersion ?? resolvedModelVersion,
        operation: params.operation ?? artifact.versions[0].operation,
        generationParams: sanitizedGenerationParams ?? artifact.versions[0].generationParams,
        attributionStatus:
          resolvedAttributionStatus !== 'unknown'
            ? resolvedAttributionStatus
            : artifact.versions[0].attributionStatus ?? 'unknown',
        taskId: params.taskId ?? artifact.versions[0].taskId,
        retryCount: params.retryCount ?? artifact.versions[0].retryCount,
        errorDetails: params.errorDetails ?? artifact.versions[0].errorDetails,
        fallbackUsed: params.fallbackUsed ?? artifact.versions[0].fallbackUsed,
        fallbackReason: params.fallbackReason ?? artifact.versions[0].fallbackReason,
      };
      artifact.versions = [updatedVersion, ...artifact.versions.slice(1)];
      artifact.activeVersionId = updatedVersion.versionId;
      artifact.updatedAt = now;
      const projIdx = db.projects.findIndex((p) => p.id === params.projectId);
      if (projIdx !== -1) {
        db.projects[projIdx].stages = markStageStatus(
          db.projects[projIdx].stages,
          params.moduleId,
          'In Progress',
          now
        );
        db.projects[projIdx].updatedAt = now;
      }
      saveDb(db);
      return { artifact, version: updatedVersion, nextModule: null };
    }

    const versionNumber = artifact ? artifact.versions.length + 1 : 1;
    const version: ArtifactVersion<T> = {
      versionId: `ver_${crypto.randomUUID().slice(0, 8)}`,
      versionNumber,
      label: params.label || `Версія ${versionNumber}`,
      createdAt: now,
      generatedAt: now,
      createdByMode: params.mode,
      status: params.approve ? 'approved' : 'candidate',
      payload: params.payload,
      notes: params.notes,
      providerId: params.providerId,
      modelId: params.modelId,
      modelUsed: resolvedModelUsed,
      modelVersion: resolvedModelVersion,
      operation: params.operation,
      generationParams: sanitizedGenerationParams,
      attributionStatus: resolvedAttributionStatus,
      taskId: params.taskId,
      retryCount: params.retryCount ?? 0,
      errorDetails: params.errorDetails,
      fallbackUsed: params.fallbackUsed,
      fallbackReason: params.fallbackReason,
    };

    if (!artifact) {
      artifact = {
        artifactId: `art_${crypto.randomUUID().slice(0, 8)}`,
        projectId: params.projectId,
        moduleId: params.moduleId,
        type: params.type,
        activeVersionId: version.versionId,
        approvedVersionId: params.approve ? version.versionId : undefined,
        versions: [version],
        updatedAt: now,
      };
      db.artifacts.unshift(artifact);
    } else {
      if (params.approve) {
        artifact.versions = artifact.versions.map((v) =>
          v.status === 'approved' ? { ...v, status: 'archived' } : v
        );
        artifact.approvedVersionId = version.versionId;
      }
      artifact.versions = [version, ...artifact.versions];
      artifact.activeVersionId = version.versionId;
      artifact.updatedAt = now;
    }

    const projIdx = db.projects.findIndex((p) => p.id === params.projectId);
    let nextModule: ModuleId | null = null;
    if (projIdx !== -1) {
      const proj = db.projects[projIdx];
      if (params.approve) {
        const res = approveStageAndAdvance(
          proj.stages,
          params.moduleId,
          artifact.artifactId,
          version.versionId,
          now
        );
        proj.stages = res.stages;
        nextModule = res.nextModule;
        emitPlatformEvent({
          type: 'stage.approved',
          projectId: params.projectId,
          moduleId: params.moduleId,
          summary: `Затверджено артефакт "${MODULE_CONTRACTS[params.moduleId].name}" (${version.label}). Автопередача до ${nextModule ? MODULE_CONTRACTS[nextModule].name : 'наступних модулів'}.`,
        });
      } else {
        proj.stages = markStageStatus(proj.stages, params.moduleId, 'Needs Review', now);
        emitPlatformEvent({
          type: 'artifact.candidate_saved',
          projectId: params.projectId,
          moduleId: params.moduleId,
          summary: `Збережено кандидата "${version.label}" у модулі ${MODULE_CONTRACTS[params.moduleId].name}.`,
        });
      }
      proj.updatedAt = now;
      db.projects[projIdx] = proj;
    }

    saveDb(db);
    return { artifact, version, nextModule };
  }

  // Zero-cost AI task execution is encapsulated in providerGateway (dependency inversion)

  // ---- SYSTEM OVERVIEW & STATE ----
  router.get('/bootstrap', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const db = loadDb();
    const probeResults = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
    const { providers, models } = getProviderCatalog(probeResults);
    const storageStats = getMediaStorageStats();
    const mediaHealthMap = buildMediaHealthLookupSync();
    res.json({
      projects: db.projects.filter((p) => !isProjectDeleted(db, p.id)),
      artifacts: db.artifacts,
      mediaFiles: db.mediaFiles,
      mediaHealthMap,
      jobs: db.jobs,
      events: db.events.slice(0, 60),
      logs: db.logs.slice(0, 80),
      settings: db.settings,
      contracts: MODULE_CONTRACTS,
      pipelineOrder: PIPELINE_ORDER,
      providers,
      models,
      providerRuntimeStates: getProviderRuntimeStates(),
      storageStats,
      storageDiagnostic: getStorageConfigDiagnostic(),
      startupIntegrityCheck: getLastStartupIntegrityCheck(),
    });
  });

  router.get('/providers/status', async (_req, res) => {
    const db = loadDb();
    const probeResults = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
    const { providers, models } = getProviderCatalog(probeResults);
    res.json({
      probeResults,
      providers,
      models,
      runtimeStates: getProviderRuntimeStates(),
    });
  });

  // ---- PROVIDER PROBE, LIVE TEST, DIAGNOSTIC REPORT & HARDWARE FEASIBILITY ----
  router.get('/providers/diagnostic-report', async (_req, res) => {
    const db = loadDb();
    const probeResults = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
    let ffmpegOk = false;
    let ffmpegDetail = 'FFmpeg unavailable';
    try {
      const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 2500 });
      ffmpegOk = stdout.toLowerCase().includes('ffmpeg version');
      ffmpegDetail = stdout.split('\n')[0] || 'FFmpeg active';
    } catch (err) {
      ffmpegDetail = err instanceof Error ? err.message : 'FFmpeg error';
    }
    const report = buildProviderDiagnosticReport({
      probeResults,
      ffmpegAvailable: ffmpegOk,
      ffmpegDetail,
    });
    res.json({ report });
  });

  router.get('/providers/diagnostic-report/download', async (_req, res) => {
    const db = loadDb();
    const probeResults = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
    let ffmpegOk = false;
    let ffmpegDetail = 'FFmpeg unavailable';
    try {
      const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 2500 });
      ffmpegOk = stdout.toLowerCase().includes('ffmpeg version');
      ffmpegDetail = stdout.split('\n')[0] || 'FFmpeg active';
    } catch (err) {
      ffmpegDetail = err instanceof Error ? err.message : 'FFmpeg error';
    }
    const report = buildProviderDiagnosticReport({
      probeResults,
      ffmpegAvailable: ffmpegOk,
      ffmpegDetail,
    });
    const safeName = `creatoros-ai-providers-diagnostic-${Date.now()}.txt`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.send(report.reportText);
  });

  router.post('/providers/probe', async (req, res) => {
    const db = loadDb();
    const overrideConfig = req.body?.localEndpoints
      ? { ...db.settings.routing.localEndpoints, ...req.body.localEndpoints }
      : db.settings.routing.localEndpoints;
    const t0 = Date.now();
    const probeResults = await providerGateway.probeLocalEndpoints(overrideConfig);
    const latencyMs = Date.now() - t0;
    for (const p of probeResults) {
      recordProviderDiagnosticEvent({
        timestamp: p.checkedAt,
        providerId: `local_${p.key}_runtime`,
        modelId: p.backend,
        operation: 'health_probe',
        ok: p.online && p.capable,
        liveTest: false,
        httpStatus: p.online ? 200 : 503,
        latencyMs,
        parsingStatus: 'not_applicable',
        decodingStatus: 'not_applicable',
        errorCategory: p.online ? undefined : classifyDetailedErrorCategory(p.lastError || p.statusText),
        summary: p.statusText,
      });
    }
    const { providers, models } = getProviderCatalog(probeResults);
    res.json({ probeResults, providers, models, runtimeStates: getProviderRuntimeStates() });
  });

  router.post('/providers/test', async (req, res) => {
    const target = String(req.body?.target || '').trim();
    const db = loadDb();
    if (
      target === 'google_gemini_optional' ||
      target.startsWith('google_gemini_optional:') ||
      target === 'gemini-4-hydrogen' ||
      target === 'gemini-3.8-flash-lite-tts' ||
      target === 'gemini-3.5-transcribe'
    ) {
      const t0 = Date.now();
      const testResult = await providerGateway.testHostedFreeConnection(target);
      const latencyMs = Date.now() - t0;
      recordProviderDiagnosticEvent({
        timestamp: new Date().toISOString(),
        providerId: 'google_gemini_optional',
        modelId: testResult.modelId,
        operation:
          testResult.modelId === 'gemini-3.8-flash-lite-tts'
            ? 'voice_tts'
            : testResult.modelId === 'gemini-3.5-transcribe'
              ? 'speech_transcription'
              : 'story_generation',
        ok: testResult.ok,
        liveTest: db.settings.routing.allowHostedFreeTier && testResult.configured,
        httpStatus: testResult.ok ? 200 : testResult.quotaStatus === 'cooldown' ? 429 : testResult.authenticated ? 500 : 401,
        latencyMs,
        contentType: testResult.modelId === 'gemini-3.8-flash-lite-tts' ? 'audio/wav (normalized)' : 'application/json',
        parsingStatus: testResult.ok ? 'ok' : 'not_applicable',
        decodingStatus: testResult.modelId === 'gemini-3.8-flash-lite-tts' ? (testResult.ok ? 'ok' : 'failed') : 'not_applicable',
        errorCategory: testResult.ok ? undefined : classifyDetailedErrorCategory(testResult.message),
        summary: testResult.message,
      });
      const probeResults = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
      const { providers, models } = getProviderCatalog(probeResults);
      res.json({
        target,
        testResult,
        providers,
        models,
        runtimeStates: getProviderRuntimeStates(),
      });
      return;
    }

    if (target === 'local-ffmpeg-engine' || target === 'local_media') {
      let ffmpegOk = false;
      let detail = '';
      try {
        const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 3000 });
        ffmpegOk = stdout.toLowerCase().includes('ffmpeg version');
        detail = stdout.split('\n')[0] || 'FFmpeg active';
      } catch (err) {
        detail = err instanceof Error ? err.message : 'FFmpeg недоступний';
      }
      recordProviderTestOutcome({
        providerId: 'local_media',
        modelId: 'local-ffmpeg-engine',
        ok: ffmpegOk,
        error: ffmpegOk ? undefined : detail,
        httpStatus: ffmpegOk ? 200 : 500,
      });
      const probeResults = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
      const { providers, models } = getProviderCatalog(probeResults);
      res.json({
        target,
        testResult: {
          ok: ffmpegOk,
          configured: true,
          reachable: ffmpegOk,
          authenticated: true,
          modelAvailable: ffmpegOk,
          quotaStatus: 'unapplicable',
          message: ffmpegOk ? `Вбудований FFmpeg підтверджено: ${detail}` : `FFmpeg помилка: ${detail}`,
        },
        probeResults,
        providers,
        models,
        runtimeStates: getProviderRuntimeStates(),
      });
      return;
    }

    const overrideConfig = req.body?.localEndpoints
      ? { ...db.settings.routing.localEndpoints, ...req.body.localEndpoints }
      : db.settings.routing.localEndpoints;
    const probeResults = await providerGateway.probeLocalEndpoints(overrideConfig);
    for (const p of probeResults) {
      recordProviderTestOutcome({
        providerId: `local_${p.key}_runtime`,
        ok: p.online && p.capable,
        error: p.lastError || (p.online ? undefined : p.statusText),
        httpStatus: p.online ? 200 : 503,
      });
    }
    const { providers, models } = getProviderCatalog(probeResults);
    const keyTarget =
      target === 'local-qwen-instruct' || target === 'local-deepseek-distill' || target === 'local-llama-open'
        ? 'llm'
        : target === 'local-piper-tts' || target === 'local-kokoro-tts' || target === 'local-qwen3-tts'
          ? 'tts'
          : target === 'local-comfyui-flux' || target === 'local-sdxl-checkpoint'
            ? 'image'
            : target === 'local-faster-whisper'
              ? 'stt'
              : target === 'local-ace-step'
                ? 'audio'
                : target;
    const matched = keyTarget ? probeResults.find((p) => p.key === keyTarget) : undefined;
    res.json({
      target: target || 'all_local',
      testResult: matched
        ? {
            ok: matched.online && matched.capable,
            configured: matched.configured,
            reachable: matched.online,
            authenticated: matched.online,
            modelAvailable: matched.capable,
            quotaStatus: 'unapplicable',
            message: matched.statusText,
          }
        : {
            ok: probeResults.some((p) => p.online && p.capable),
            message: 'Перевірку локальних endpoint-ів завершено.',
          },
      probeResults,
      providers,
      models,
      runtimeStates: getProviderRuntimeStates(),
    });
  });

  router.get('/system/hardware-check', async (_req, res) => {
    const db = loadDb();
    const serverHardware = detectServerHardwareDefaults();
    try {
      const { stdout } = await execFileAsync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], {
        timeout: 1200,
      });
      const firstLine = stdout.trim().split('\n')[0];
      if (firstLine) {
        const [gpuName, vramMb] = firstLine.split(',').map((s) => s.trim());
        if (gpuName) serverHardware.gpuName = gpuName;
        if (vramMb && !Number.isNaN(Number(vramMb))) {
          serverHardware.vramGb = Math.round((Number(vramMb) / 1024) * 10) / 10;
          serverHardware.deviceClass = 'desktop_gpu';
        }
      }
    } catch {
      // No NVIDIA GPU available in server environment
    }

    const { models } = getProviderCatalog();
    const targetHardware = db.settings.routing.targetHardware;
    const evaluations = models.map((m) => evaluateModelFeasibility(m, targetHardware));

    res.json({
      serverHardware,
      targetHardware,
      environmentSeparationNote:
        'Середовище розробки / Cloud IDE не гарантує постійного безкоштовного GPU-інференсу або фонового рендерингу. Для важких локальних моделей (FLUX, SDXL, Qwen 7B–14B, ACE-Step) підключайте локальний ПК або окремий сервер з відповідною RAM/VRAM.',
      evaluations,
    });
  });

  // ---- PROJECTS ----
  router.post('/projects', (req, res) => {
    const { title, description, defaultLanguage, defaultGenre, aspectRatio, targetDurationMin } = req.body ?? {};
    if (!title || typeof title !== 'string' || !title.trim()) {
      res.status(400).json({ error: 'Назва проєкту є обов’язковою.' });
      return;
    }
    const db = loadDb();
    const now = new Date().toISOString();
    const project = {
      id: `proj_${crypto.randomUUID().slice(0, 8)}`,
      title: title.trim(),
      description: String(description || '').trim(),
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
      settings: {
        defaultLanguage: defaultLanguage || 'Українська',
        defaultGenre: defaultGenre || 'Містика',
        aspectRatio: aspectRatio || '16:9',
        targetDurationMin: Number(targetDurationMin) || 3,
      },
      stages: createInitialStages(now),
    };
    db.projects.unshift(project);
    saveDb(db);
    emitPlatformEvent({
      type: 'project.created',
      projectId: project.id,
      summary: `Створено новий проєкт «${project.title}» (${project.settings.defaultGenre}).`,
    });
    res.status(201).json({ project });
  });

  router.patch('/projects/:id', (req, res) => {
    const db = loadDb();
    const idx = db.projects.findIndex((p) => p.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }
    const now = new Date().toISOString();
    const current = db.projects[idx];
    const { title, description, archived, touchOpened, settings } = req.body ?? {};
    const updated = {
      ...current,
      title: typeof title === 'string' && title.trim() ? title.trim() : current.title,
      description: typeof description === 'string' ? description : current.description,
      archived: typeof archived === 'boolean' ? archived : current.archived,
      lastOpenedAt: touchOpened ? now : current.lastOpenedAt,
      updatedAt: touchOpened && !title && archived === undefined ? current.updatedAt : now,
      settings: settings ? { ...current.settings, ...settings } : current.settings,
    };
    db.projects[idx] = updated;
    saveDb(db);
    res.json({ project: updated });
  });

  router.delete('/projects/:id', (req, res) => {
    try {
      const result = deleteProjectPersistently(req.params.id);
      if (!result) {
        res.status(404).json({ error: 'Проєкт не знайдено або вже видалено.' });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Не вдалося остаточно видалити проєкт.',
      });
    }
  });

  router.get('/projects/:id/context', async (req, res) => {
    const db = loadDb();
    const project = db.projects.find((p) => p.id === req.params.id);
    if (!project || isProjectDeleted(db, project.id)) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }
    const probes = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
    const { models } = getProviderCatalog(probes);
    const context = buildSharedProjectContext({
      project,
      artifacts: db.artifacts,
      mediaFiles: db.mediaFiles,
    });
    const consistency = validateGlobalStoryConsistency({
      project,
      artifacts: db.artifacts,
      mediaFiles: db.mediaFiles,
      mediaFileExistsOnDisk: (id) => checkMediaFileDiskStatus(db.mediaFiles, id),
      context,
    });
    const lang = context.story.language || project.settings.defaultLanguage;
    const capabilities = {
      story_generation: evaluateProviderCapabilities(models, {
        operation: 'story_generation',
        language: lang,
        requireStructuredJson: true,
      }),
      voice_tts: evaluateProviderCapabilities(models, {
        operation: 'voice_tts',
        language: lang,
        requireIntelligibleSpeech: true,
      }),
      image_generation: evaluateProviderCapabilities(models, {
        operation: 'image_generation',
        requireSceneDiffusion: true,
      }),
      speech_transcription: evaluateProviderCapabilities(models, {
        operation: 'speech_transcription',
        language: lang,
      }),
      video_rendering: evaluateProviderCapabilities(models, {
        operation: 'video_rendering',
        requireVideoComposition: true,
      }),
    };
    res.json({ context, consistency, capabilities });
  });

  router.get('/projects/:id/consistency-check', (req, res) => {
    const db = loadDb();
    const project = db.projects.find((p) => p.id === req.params.id);
    if (!project || isProjectDeleted(db, project.id)) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }
    const report = validateGlobalStoryConsistency({
      project,
      artifacts: db.artifacts,
      mediaFiles: db.mediaFiles,
      mediaFileExistsOnDisk: (id) => checkMediaFileDiskStatus(db.mediaFiles, id),
    });
    res.json({ report });
  });

  // ---- WORKFLOW, MODES, CANDIDATES & VERSIONS ----
  router.post('/projects/:id/modules/:moduleId/mode', (req, res) => {
    const { mode } = req.body ?? {};
    if (!['ai', 'hybrid', 'manual'].includes(mode)) {
      res.status(400).json({ error: 'Некоректний режим модуля.' });
      return;
    }
    const db = loadDb();
    const idx = db.projects.findIndex((p) => p.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }
    const moduleId = req.params.moduleId as ModuleId;
    if (!MODULE_CONTRACTS[moduleId]) {
      res.status(400).json({ error: 'Невідомий модуль.' });
      return;
    }
    const now = new Date().toISOString();
    db.projects[idx].stages = setModuleMode(db.projects[idx].stages, moduleId, mode, now);
    db.projects[idx].updatedAt = now;
    saveDb(db);
    res.json({ project: db.projects[idx] });
  });

  router.post('/projects/:id/modules/:moduleId/skip', (req, res) => {
    const db = loadDb();
    const idx = db.projects.findIndex((p) => p.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }
    const moduleId = req.params.moduleId as ModuleId;
    try {
      const now = new Date().toISOString();
      const result = skipOptionalStage(db.projects[idx].stages, moduleId, now);
      db.projects[idx].stages = result.stages;
      db.projects[idx].updatedAt = now;
      saveDb(db);
      emitPlatformEvent({
        type: 'stage.skipped',
        projectId: req.params.id,
        moduleId,
        summary: `Необов’язковий етап ${MODULE_CONTRACTS[moduleId].name} пропущено без блокування Workflow.`,
      });
      res.json({ project: db.projects[idx], nextModule: result.nextModule });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Помилка пропуску етапу.' });
    }
  });

  router.post('/projects/:id/modules/:moduleId/versions', async (req, res) => {
    const {
      type,
      label,
      payload,
      notes,
      approve,
      replaceLatestCandidate,
      providerId,
      modelId,
      modelUsed,
      modelVersion,
      operation,
      generationParams,
      taskId,
      retryCount,
      errorDetails,
      fallbackUsed,
      fallbackReason,
    } = req.body ?? {};
    const db = loadDb();
    const proj = db.projects.find((p) => p.id === req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }
    const moduleId = req.params.moduleId as ModuleId;
    if (!MODULE_CONTRACTS[moduleId]) {
      res.status(400).json({ error: 'Невідомий модуль.' });
      return;
    }

    const mode = proj.stages[moduleId]?.mode ?? 'manual';
    if (approve) {
      const validation = await validateModuleApprovalServerSide({
        db,
        project: proj,
        moduleId,
        payload,
        versionMeta: {
          createdByMode: mode,
          providerId,
          modelId,
          modelUsed,
        },
      });
      if (!validation.valid) {
        res.status(422).json({
          error: validation.errors[0] || 'Артефакт не пройшов перевірку цілісності перед затвердженням.',
          validation,
        });
        return;
      }
    }

    const result = upsertArtifactVersion({
      projectId: proj.id,
      moduleId,
      type: (type as ArtifactType) || MODULE_CONTRACTS[moduleId].outputArtifact,
      label: label || `Варіант ${new Date().toLocaleTimeString('uk-UA')}`,
      mode,
      payload,
      notes,
      approve: Boolean(approve),
      replaceLatestCandidate: Boolean(replaceLatestCandidate),
      providerId,
      modelId,
      modelUsed,
      modelVersion,
      operation,
      generationParams,
      taskId,
      retryCount,
      errorDetails,
      fallbackUsed,
      fallbackReason,
    });

    const refreshed = loadDb().projects.find((p) => p.id === proj.id);
    res.json({
      artifact: result.artifact,
      version: result.version,
      nextModule: result.nextModule ?? null,
      project: refreshed,
    });
  });

  router.post('/projects/:id/modules/:moduleId/versions/:versionId/select', async (req, res) => {
    const { approve } = req.body ?? {};
    const db = loadDb();
    const artifact = db.artifacts.find(
      (a) => a.projectId === req.params.id && a.moduleId === req.params.moduleId
    );
    if (!artifact) {
      res.status(404).json({ error: 'Артефакт не знайдено.' });
      return;
    }
    const version = artifact.versions.find((v) => v.versionId === req.params.versionId);
    if (!version) {
      res.status(404).json({ error: 'Версію не знайдено.' });
      return;
    }

    const projIdx = db.projects.findIndex((p) => p.id === req.params.id);
    if (projIdx === -1 || isProjectDeleted(db, req.params.id)) {
      res.status(404).json({ error: 'Проєкт не знайдено або був видалений.' });
      return;
    }
    const moduleId = req.params.moduleId as ModuleId;
    if (approve && projIdx !== -1) {
      const validation = await validateModuleApprovalServerSide({
        db,
        project: db.projects[projIdx],
        moduleId,
        payload: version.payload,
        versionMeta: {
          createdByMode: version.createdByMode,
          providerId: version.providerId,
          modelId: version.modelId,
          modelUsed: version.modelUsed,
          attributionStatus: version.attributionStatus,
        },
      });
      if (!validation.valid) {
        res.status(422).json({
          error: validation.errors[0] || 'Версія не може бути затверджена: перевірка цілісності не пройдена.',
          validation,
        });
        return;
      }
    }

    const now = new Date().toISOString();
    artifact.activeVersionId = version.versionId;
    artifact.updatedAt = now;

    let nextModule: ModuleId | null = null;
    if (approve && projIdx !== -1) {
      artifact.versions = artifact.versions.map((v) =>
        v.versionId === version.versionId
          ? { ...v, status: 'approved' }
          : v.status === 'approved'
            ? { ...v, status: 'archived' }
            : v
      );
      artifact.approvedVersionId = version.versionId;
      const resAdvance = approveStageAndAdvance(
        db.projects[projIdx].stages,
        moduleId,
        artifact.artifactId,
        version.versionId,
        now
      );
      db.projects[projIdx].stages = resAdvance.stages;
      db.projects[projIdx].updatedAt = now;
      nextModule = resAdvance.nextModule;
      emitPlatformEvent({
        type: 'stage.approved',
        projectId: req.params.id,
        moduleId,
        summary: `Відновлено та затверджено версію "${version.label}" (${MODULE_CONTRACTS[moduleId].name}).`,
      });
    }
    saveDb(db);
    res.json({
      artifact,
      project: projIdx !== -1 ? db.projects[projIdx] : null,
      nextModule,
    });
  });

  // ---- MEDIA FILE UPLOAD & SERVING ----
  router.post(
    '/media/upload',
    express.raw({ type: '*/*', limit: '100mb' }),
    async (req, res) => {
      try {
        const projectId = String(req.headers['x-project-id'] || '');
        const kind = (String(req.headers['x-media-kind'] || 'other') as 'audio' | 'image' | 'video' | 'subtitle' | 'thumbnail' | 'other');
        const originalName = decodeURIComponent(String(req.headers['x-file-name'] || `upload_${Date.now()}.bin`));
        const mimeType = String(req.headers['content-type'] || 'application/octet-stream');
        const sourceLicence = req.headers['x-audio-licence'] ? decodeURIComponent(String(req.headers['x-audio-licence'])) : undefined;
        const sourceName = req.headers['x-audio-source'] ? decodeURIComponent(String(req.headers['x-audio-source'])) : undefined;

        const allowedPrefixes = ['audio/', 'image/', 'video/', 'text/', 'application/octet-stream'];
        if (!allowedPrefixes.some((p) => mimeType.startsWith(p))) {
          res.status(400).json({ error: 'Непідтримуваний тип файлу.' });
          return;
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'Порожній файл.' });
          return;
        }

        const attribution: AudioSourceAttribution | undefined =
          kind === 'audio'
            ? {
                source: sourceName || originalName,
                licence: sourceLicence || 'Власний / Завантажений користувачем файл (перевірте ліцензію перед публікацією)',
                commercialUseAllowed: true,
                originType: sourceName ? 'free_library' : 'user_uploaded',
              }
            : undefined;

        const record = saveMediaBuffer({
          projectId: projectId || 'global',
          kind,
          originalName,
          mimeType,
          buffer: req.body,
          audioAttribution: attribution,
        });

        if (kind === 'audio' || kind === 'video') {
          try {
            const probe = await probeMediaFile(resolveSafeMediaPath(record.filename));
            const db = loadDb();
            const idx = db.mediaFiles.findIndex((m) => m.id === record.id);
            if (idx !== -1) {
              db.mediaFiles[idx].durationSec = probe.durationSec;
              db.mediaFiles[idx].width = probe.width;
              db.mediaFiles[idx].height = probe.height;
              saveDb(db);
              record.durationSec = probe.durationSec;
              record.width = probe.width;
              record.height = probe.height;
            }
          } catch {
            // Keep upload even if probe fails
          }
        }

        emitPlatformEvent({
          type: 'media.uploaded',
          projectId,
          summary: `Завантажено медіафайл ${originalName} (${Math.round(req.body.length / 1024)} КБ).`,
        });
        res.status(201).json({ mediaFile: record });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка завантаження файлу.' });
      }
    }
  );

  router.get('/media/:filename', (req, res) => {
    try {
      const fullPath = resolveSafeMediaPath(req.params.filename);
      if (!fs.existsSync(fullPath)) {
        res.status(404).json({ error: 'Файл не знайдено.' });
        return;
      }
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size === 0) {
        res.status(404).json({ error: 'Медіафайл відсутній або порожній (0 байтів).' });
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(fullPath);
    } catch {
      res.status(400).json({ error: 'Некоректний шлях до файлу.' });
    }
  });

  // ---- STORY LAB ROUTES ----
  router.post('/modules/story-lab/generate', async (req, res) => {
    const { projectId, idea, genre, audience, language, narrativeStyle, targetDurationMin } = req.body ?? {};
    const cleanIdea = String(idea || '').trim();
    if (!cleanIdea) {
      res.status(400).json({ error: 'Введіть ідею або тему відео.' });
      return;
    }
    if (projectId && isProjectDeleted(loadDb(), String(projectId))) {
      res.status(404).json({ error: 'Проєкт був видалений; генерація сценарію скасована.' });
      return;
    }
    const manualBlock = getManualModeBlockReason(projectId, 'story_lab');
    if (manualBlock) {
      res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
      return;
    }
    const clampedDurationMin = Math.max(1, Math.min(30, Math.round(Number(targetDurationMin) || 3)));

    const job = createJob({
      projectId,
      moduleId: 'story_lab',
      operation: 'Генерація сценарію (Zero-Cost AI)',
      operationKey: 'story_generate',
      idempotencyKey: projectId ? `story_generate:${projectId}` : undefined,
      resumable: true,
      inputPayload: {
        idea: cleanIdea,
        genre,
        audience,
        language,
        narrativeStyle,
        targetDurationMin: clampedDurationMin,
      },
    });
    updateJob(job.id, { status: 'running', progress: 30 });

    try {
      const { payload, providerId, modelId, modelName, modelVersion, fallbackUsed, fallbackReason } =
        await providerGateway.generateStory({
          idea: cleanIdea,
          genre: String(genre || 'Містика'),
          audience: String(audience || 'Широка аудиторія YouTube'),
          language: String(language || 'Українська'),
          narrativeStyle: String(narrativeStyle || 'Атмосферний оповідач'),
          targetDurationMin: clampedDurationMin,
        });

      updateJob(job.id, {
        status: 'completed',
        progress: 100,
        providerId,
        modelId,
        resultSummary: `Згенеровано ${payload.scenes.length} сцен (${modelName} · ${modelVersion})`,
      });
      recordProviderDiagnosticEvent({
        timestamp: new Date().toISOString(),
        providerId,
        modelId,
        operation: 'story_generation',
        ok: true,
        liveTest: true,
        httpStatus: 200,
        contentType: 'application/json',
        parsingStatus: 'ok',
        decodingStatus: 'not_applicable',
        storageVerified: true,
        summary: `Story Lab згенерував ${payload.scenes.length} сцен (${modelId}).`,
      });
      res.json({
        payload,
        providerId,
        modelId,
        modelUsed: modelName,
        modelVersion,
        fallbackUsed,
        fallbackReason,
        jobId: job.id,
      });
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      const msg =
        parsed.isRateLimit || parsed.isTransientUnavailable
          ? parsed.humanMessage
          : err instanceof Error
            ? err.message
            : 'Помилка генерації сценарію.';
      const category = classifyErrorCategory(err);
      const detailedCategory = classifyDetailedErrorCategory(err);
      const httpStatus = parsed.isRateLimit
        ? 429
        : detailedCategory === 'authentication'
          ? 401
          : detailedCategory === 'unexpected_content_type' || detailedCategory === 'malformed_response'
            ? 502
            : category === 'provider' || category === 'api'
              ? 503
              : 500;
      recordProviderDiagnosticEvent({
        timestamp: new Date().toISOString(),
        providerId: 'story_router',
        modelId: 'story_generation',
        operation: 'story_generation',
        ok: false,
        liveTest: true,
        httpStatus,
        parsingStatus:
          detailedCategory === 'unexpected_content_type'
            ? 'unexpected_content_type'
            : detailedCategory === 'malformed_response'
              ? 'malformed_response'
              : 'not_applicable',
        errorCategory: detailedCategory,
        summary: msg,
      });
      updateJob(job.id, {
        status: 'failed',
        errorCategory: category,
        errorMessage: msg,
        nextRetryAt: parsed.isRateLimit ? new Date(Date.now() + parsed.retryAfterMs).toISOString() : undefined,
      });
      res.status(httpStatus).json({
        error: msg,
        category,
        detailedCategory,
        isRateLimit: parsed.isRateLimit,
        retryAfterSec: parsed.retryAfterSec,
      });
    }
  });

  router.post('/modules/story-lab/rewrite-scene', async (req, res) => {
    const { projectId, scene, genre, language, instruction } = req.body ?? {};
    const manualBlock = getManualModeBlockReason(projectId, 'story_lab');
    if (manualBlock) {
      res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
      return;
    }
    if (!scene || !String(instruction || '').trim()) {
      res.status(400).json({ error: 'Вкажіть сцену та інструкцію для переписування.' });
      return;
    }
    try {
      const { scene: result, providerId, modelId, modelName, modelVersion, fallbackUsed, fallbackReason } =
        await providerGateway.rewriteScene({
          scene: scene as ScriptScene,
          genre: String(genre || 'Містика'),
          language: String(language || 'Українська'),
          instruction: String(instruction).trim(),
        });
      res.json({ scene: result, providerId, modelId, modelUsed: modelName, modelVersion, fallbackUsed, fallbackReason });
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      const category = classifyErrorCategory(err);
      const httpStatus = parsed.isRateLimit ? 429 : category === 'provider' || category === 'api' ? 503 : 500;
      res.status(httpStatus).json({
        error: parsed.isRateLimit ? parsed.humanMessage : err instanceof Error ? err.message : 'Помилка переписування сцени.',
        category,
        isRateLimit: parsed.isRateLimit,
        retryAfterSec: parsed.retryAfterSec,
      });
    }
  });

  router.post('/modules/story-lab/analyze', async (req, res) => {
    const { projectId, scenes, genre, language } = req.body ?? {};
    const manualBlock = getManualModeBlockReason(projectId, 'story_lab');
    if (manualBlock) {
      res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
      return;
    }
    if (!Array.isArray(scenes) || scenes.length === 0) {
      res.status(400).json({ error: 'Для аналізу потрібна принаймні одна сцена сценарію.' });
      return;
    }
    try {
      const { analysis, providerId, modelId, modelName, modelVersion, fallbackUsed, fallbackReason } =
        await providerGateway.analyzeScript({
          scenes: scenes as ScriptScene[],
          genre: String(genre || 'Містика'),
          language: String(language || 'Українська'),
        });
      res.json({ analysis, providerId, modelId, modelUsed: modelName, modelVersion, fallbackUsed, fallbackReason });
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      const category = classifyErrorCategory(err);
      const httpStatus = parsed.isRateLimit ? 429 : category === 'provider' || category === 'api' ? 503 : 500;
      res.status(httpStatus).json({
        error: parsed.isRateLimit ? parsed.humanMessage : err instanceof Error ? err.message : 'Помилка аналізу тексту.',
        category,
        isRateLimit: parsed.isRateLimit,
        retryAfterSec: parsed.retryAfterSec,
      });
    }
  });

  // ---- VOICE STUDIO ROUTES ----
  router.post('/modules/voice-studio/synthesize', async (req, res) => {
    const { projectId, text, voiceName, style, speed, label, useLocalFallback, sceneIndex, language } = req.body ?? {};
    if (!text || !String(text).trim()) {
      res.status(400).json({ error: 'Текст для озвучення не може бути порожнім.' });
      return;
    }
    if (projectId && isProjectDeleted(loadDb(), String(projectId))) {
      res.status(404).json({ error: 'Проєкт був видалений; синтез голосу скасовано.' });
      return;
    }
    if (!useLocalFallback) {
      const manualBlock = getManualModeBlockReason(projectId, 'voice_studio');
      if (manualBlock) {
        res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
        return;
      }
    }

    const opKey = `voice_scene_${sceneIndex || label || 'frag'}`;
    const existingVoiceJob = findActiveJob(projectId, 'voice_studio', opKey);
    if (existingVoiceJob) {
      res.status(409).json({
        error: `Озвучення для цієї сцени вже виконується (завдання ${existingVoiceJob.id}).`,
        jobId: existingVoiceJob.id,
      });
      return;
    }

    const job = createJob({
      projectId,
      moduleId: 'voice_studio',
      operation: `Озвучення: ${label || 'фрагмент'}`,
      operationKey: opKey,
      idempotencyKey: projectId ? `voice:${projectId}:${opKey}` : undefined,
      resumable: true,
      inputPayload: { projectId, text, voiceName, style, speed, label, useLocalFallback, sceneIndex, language },
    });
    updateJob(job.id, { status: 'running', progress: 25 });

    try {
      if (useLocalFallback) {
        const estDur = Math.max(2, Math.min(45, Math.round(String(text).split(/\s+/).length / 2.4)));
        const mediaFile = await generateAmbientAudioWav({
          projectId,
          preset: 'voice_tone',
          durationSec: estDur,
          label: label || 'local_voice_track',
        });
        updateJob(job.id, {
          status: 'completed',
          progress: 100,
          providerId: 'local_media',
          modelId: 'local-wav-synth',
          outputMediaFileId: mediaFile.id,
          outputMediaUrl: mediaFile.url,
          outputDurationSec: mediaFile.durationSec,
          outputSizeBytes: mediaFile.sizeBytes,
          resultSummary: `Локальний WAV плейсхолдер (${estDur}с)`,
        });
        res.json({
          mediaFile,
          providerId: 'local_media',
          modelId: 'local-wav-synth',
          providerUsed: 'Local FFmpeg WAV Synth (Timing Placeholder)',
          modelVersion: 'ffmpeg-lavfi-synth-1.0',
          fallbackUsed: true,
          fallbackType: 'local_placeholder',
          fallbackReason: 'Обрано локальний тоновий плейсхолдер для перевірки таймінгу (без синтезу мовлення).',
          jobId: job.id,
        });
        return;
      }

      const synthRes = await providerGateway.synthesizeSpeechWithFailover({
        text: String(text),
        voiceName: voiceName ? String(voiceName) : undefined,
        style: String(style || 'Atmospheric narrator'),
        speed: Number(speed) || 1.0,
        language: language ? String(language) : undefined,
        allowPlaceholderFallback: false,
      });

      const selected = synthRes.model;
      const normalized = synthRes.normalized;
      const providerLabel = synthRes.providerLabel;
      const modelVersion = synthRes.modelVersion;
      const latencyMs = synthRes.latencyMs;

      if (selected.id === 'local-wav-synth') {
        const estDur = Math.max(2, Math.min(45, Math.round(String(text).split(/\s+/).length / 2.4)));
        const mediaFile = await generateAmbientAudioWav({
          projectId,
          preset: 'voice_tone',
          durationSec: estDur,
          label: label || 'local_voice_track',
        });
        updateJob(job.id, {
          status: 'completed',
          progress: 100,
          providerId: selected.providerId,
          modelId: selected.id,
          outputMediaFileId: mediaFile.id,
          outputMediaUrl: mediaFile.url,
          outputDurationSec: mediaFile.durationSec,
          outputSizeBytes: mediaFile.sizeBytes,
          lastCompletedSceneIndex: typeof sceneIndex === 'number' ? sceneIndex : undefined,
        });
        res.json({
          mediaFile,
          providerId: selected.providerId,
          modelId: selected.id,
          providerUsed: selected.name,
          modelVersion: selected.exactVersion,
          fallbackUsed: true,
          fallbackType: 'local_placeholder',
          fallbackReason: synthRes.fallbackReason || 'Локальний WAV таймінг-синтез (без вимови слів).',
          attempts: synthRes.attempts,
          ffprobeVerified: true,
          jobId: job.id,
        });
        return;
      }

      const mediaFile = saveMediaBuffer({
        projectId,
        kind: 'audio',
        originalName: `${String(label || 'voice').replace(/\s+/g, '_')}.wav`,
        mimeType: 'audio/wav',
        buffer: normalized.wavBuffer,
        durationSec: normalized.probe.durationSec,
        modelUsed: selected.id,
      });

      recordProviderDiagnosticEvent({
        timestamp: new Date().toISOString(),
        providerId: selected.providerId,
        modelId: selected.id,
        operation: 'voice_tts',
        ok: true,
        liveTest: true,
        httpStatus: 200,
        latencyMs,
        contentType: synthRes.rawMimeType,
        parsingStatus: 'ok',
        decodingStatus: normalized.wasWrappedFromPcm
          ? 'wrapped_pcm'
          : normalized.wasTranscodedOrResampled
            ? 'transcoded'
            : 'ok',
        storageVerified: true,
        summary: `TTS ${selected.id} -> WAV ${normalized.probe.durationSec.toFixed(2)}s, ${normalized.headerInfo.sampleRate}Hz, ${normalized.headerInfo.channels}ch (${mediaFile.filename}).`,
      });

      updateJob(job.id, {
        status: 'completed',
        progress: 100,
        providerId: selected.providerId,
        modelId: selected.id,
        outputMediaFileId: mediaFile.id,
        outputMediaUrl: mediaFile.url,
        outputDurationSec: mediaFile.durationSec,
        outputSizeBytes: mediaFile.sizeBytes,
        lastCompletedSceneIndex: typeof sceneIndex === 'number' ? sceneIndex : undefined,
        resultSummary: `WAV ${normalized.probe.durationSec.toFixed(1)}с (${providerLabel})`,
      });
      res.json({
        mediaFile,
        providerId: selected.providerId,
        modelId: selected.id,
        providerUsed: providerLabel,
        modelVersion,
        fallbackUsed: synthRes.fallbackUsed,
        fallbackType: synthRes.fallbackType,
        fallbackReason: synthRes.fallbackReason,
        attempts: synthRes.attempts,
        ffprobeVerified: true,
        audioMetadata: {
          inputMimeType: normalized.inputMimeType,
          wasWrappedFromPcm: normalized.wasWrappedFromPcm,
          wasTranscodedOrResampled: normalized.wasTranscodedOrResampled,
          sampleRate: normalized.headerInfo.sampleRate,
          channels: normalized.headerInfo.channels,
          bitsPerSample: normalized.headerInfo.bitsPerSample,
          durationSec: normalized.probe.durationSec,
          meanVolumeDb: normalized.probe.meanVolumeDb,
          maxVolumeDb: normalized.probe.maxVolumeDb,
        },
        jobId: job.id,
      });
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      const rawMsg = err instanceof Error ? err.message : 'Помилка синтезу голосу.';
      const msg = parsed.isRateLimit ? parsed.humanMessage : rawMsg;
      const category = classifyErrorCategory(err);
      const detailedCategory = classifyDetailedErrorCategory(err);
      const isBlockedOffline =
        parsed.isRateLimit ||
        parsed.statusCode === 503 ||
        rawMsg.includes('BLOCKED') ||
        rawMsg.includes('OFFLINE') ||
        rawMsg.includes('недоступ');
      const httpStatus = parsed.isRateLimit
        ? 429
        : detailedCategory === 'unexpected_content_type' || detailedCategory === 'decoding_error'
          ? 502
          : isBlockedOffline
            ? 503
            : 500;
      recordProviderDiagnosticEvent({
        timestamp: new Date().toISOString(),
        providerId: 'voice_router',
        modelId: 'voice_tts',
        operation: 'voice_tts',
        ok: false,
        liveTest: true,
        httpStatus,
        parsingStatus: detailedCategory === 'unexpected_content_type' ? 'unexpected_content_type' : 'not_applicable',
        decodingStatus: detailedCategory === 'decoding_error' ? 'failed' : 'not_applicable',
        errorCategory: detailedCategory,
        summary: msg,
      });
      updateJob(job.id, {
        status: 'failed',
        errorCategory: category,
        errorMessage: msg,
        nextRetryAt: parsed.isRateLimit ? new Date(Date.now() + parsed.retryAfterMs).toISOString() : undefined,
      });
      res.status(httpStatus).json({
        error: msg,
        blocked: isBlockedOffline,
        category,
        detailedCategory,
        isRateLimit: parsed.isRateLimit,
        retryAfterSec: parsed.isRateLimit ? parsed.retryAfterSec : undefined,
        jobId: job.id,
      });
    }
  });

  router.post('/modules/voice-studio/edit-audio', async (req, res) => {
    const { projectId, filename, startSec, durationSec, volume, outputLabel } = req.body ?? {};
    try {
      const mediaFile = await processAudioClip({
        projectId,
        inputFilename: String(filename),
        startSec: startSec !== undefined ? Number(startSec) : undefined,
        durationSec: durationSec !== undefined ? Number(durationSec) : undefined,
        volume: volume !== undefined ? Number(volume) : undefined,
        outputLabel: String(outputLabel || 'edited_voice'),
      });
      res.json({ mediaFile });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка обробки аудіо.' });
    }
  });

  router.post('/modules/voice-studio/merge', async (req, res) => {
    const { projectId, filenames, outputLabel } = req.body ?? {};
    try {
      const mediaFile = await mergeAudioFiles({
        projectId,
        filenames: Array.isArray(filenames) ? filenames : [],
        outputLabel: String(outputLabel || 'full_voiceover'),
      });
      res.json({ mediaFile });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка об’єднання аудіо.' });
    }
  });

  // ---- VISUAL STUDIO ROUTES (VISUAL DIRECTOR + ZERO-COST IMAGE GENERATION) ----
  router.post('/modules/visual-studio/director-prompts', async (req, res) => {
    const { projectId, script, styleBible } = req.body ?? {};
    const manualBlock = getManualModeBlockReason(projectId, 'visual_studio');
    if (manualBlock) {
      res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
      return;
    }
    if (!script || !Array.isArray(script.scenes)) {
      res.status(400).json({ error: 'Для Visual Director потрібен затверджений сценарій зі сценами.' });
      return;
    }

    try {
      const db = loadDb();
      const project = projectId ? db.projects.find((p) => p.id === String(projectId)) : undefined;
      const overlayArtifacts = project
        ? [
            ...db.artifacts.filter((a) => !(a.projectId === project.id && a.moduleId === 'story_lab')),
            {
              artifactId: 'art_live_script',
              projectId: project.id,
              moduleId: 'story_lab' as const,
              type: 'script' as const,
              activeVersionId: 'ver_live_script',
              approvedVersionId: 'ver_live_script',
              updatedAt: new Date().toISOString(),
              versions: [
                {
                  versionId: 'ver_live_script',
                  versionNumber: 1,
                  label: 'Live Script',
                  createdAt: new Date().toISOString(),
                  createdByMode: project.stages.story_lab.mode,
                  status: 'approved' as const,
                  payload: script as ScriptArtifactPayload,
                },
              ],
            },
          ]
        : db.artifacts;
      const sharedContext = project
        ? buildSharedProjectContext({
            project,
            artifacts: overlayArtifacts,
            mediaFiles: db.mediaFiles,
          })
        : undefined;
      const contextSummary = sharedContext
        ? {
            characters: sharedContext.characters,
            locations: sharedContext.locations,
            visualStyleBible: sharedContext.visualStyleBible,
          }
        : undefined;

      const out = await providerGateway.generateVisualDirectorPrompts({
        script: script as ScriptArtifactPayload,
        styleBible: String(styleBible || ''),
        sharedContext,
      });
      res.json({ ...out, contextSummary });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка Visual Director.' });
    }
  });

  router.post('/modules/visual-studio/generate', async (req, res) => {
    const {
      projectId,
      sceneIndex,
      sceneId,
      title,
      prompt,
      directorPrompt,
      charactersNote,
      locationNote,
      timeAndLightingNote,
      atmosphereNote,
      styleBible,
      genre,
      aspectRatio,
      mode,
      seed,
      referenceCharacterIds,
      referenceLocationId,
      referenceImageFileId,
    } = req.body ?? {};
    try {
      if (mode !== 'procedural_preview') {
        const manualBlock = getManualModeBlockReason(projectId, 'visual_studio');
        if (manualBlock) {
          res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
          return;
        }
      }
      if (mode === 'paid_ai') {
        res.status(403).json({
          error:
            'Платні API генерації зображень виключено політикою CreatorOS Only Zero-Cost AI. Підключіть локальний ComfyUI/Diffusers або запустіть явний процедурний прев’ю-рендер.',
          blocked: true,
        });
        return;
      }

      const db = loadDb();
      const { localEndpoints } = db.settings.routing;
      const probes = await providerGateway.getCachedOrFreshProbes(localEndpoints);
      const wantsProceduralPreview =
        mode === 'procedural_preview' || localEndpoints.imageBackend === 'local_procedural';
      const decision = routeTask('image_generation', [], probes, wantsProceduralPreview);

      const project = projectId ? db.projects.find((p) => p.id === String(projectId)) : undefined;
      const sharedContext = project
        ? buildSharedProjectContext({
            project,
            artifacts: db.artifacts,
            mediaFiles: db.mediaFiles,
          })
        : undefined;
      const sceneUnit = sharedContext?.scenes.find(
        (s) => s.sceneId === sceneId || s.sceneIndex === Number(sceneIndex || 1)
      );

      const effectiveCharsNote =
        (typeof charactersNote === 'string' && charactersNote.trim()) ||
        sceneUnit?.whoAppears.map((c) => `${c.name}: ${c.clothingAndFeatures}`).join('; ') ||
        undefined;
      const effectiveLocationNote =
        (typeof locationNote === 'string' && locationNote.trim()) ||
        (sceneUnit?.whereItHappens ? `${sceneUnit.whereItHappens.name}: ${sceneUnit.whereItHappens.visualCharacteristics}` : undefined);
      const effectiveLightingNote =
        (typeof timeAndLightingNote === 'string' && timeAndLightingNote.trim()) ||
        sceneUnit?.timeAndLighting ||
        sharedContext?.visualStyleBible.lightingPalette;
      const effectiveStyleBible =
        (typeof styleBible === 'string' && styleBible.trim()) ||
        sharedContext?.visualStyleBible.stylePrompt ||
        '';
      const resolvedSeed =
        typeof seed === 'number' && seed > 0
          ? Math.floor(seed)
          : projectId
            ? deterministicSeedForProject(String(projectId), Number(sceneIndex || 1))
            : undefined;
      const resolvedRefImageId =
        (typeof referenceImageFileId === 'string' && referenceImageFileId.trim()) ||
        sceneUnit?.whoAppears.find((c) => c.referenceImageFileId)?.referenceImageFileId ||
        sceneUnit?.whereItHappens?.referenceImageFileId;

      let referenceImageBase64: string | undefined;
      if (resolvedRefImageId) {
        const refRecord = db.mediaFiles.find((m) => m.id === resolvedRefImageId);
        if (refRecord && refRecord.mimeType.startsWith('image/') && refRecord.sizeBytes < 15 * 1024 * 1024) {
          try {
            const refPath = resolveSafeMediaPath(refRecord.filename);
            if (fs.existsSync(refPath)) {
              referenceImageBase64 = fs.readFileSync(refPath).toString('base64');
            }
          } catch {
            // Non-blocking if reference image path cannot be read
          }
        }
      }

      const composedPrompt = [
        directorPrompt || prompt || sceneUnit?.whatViewerSees || title,
        effectiveCharsNote,
        effectiveLocationNote,
        effectiveLightingNote,
        atmosphereNote,
      ]
        .filter((s) => typeof s === 'string' && s.trim().length > 0)
        .join('. ');

      if (!wantsProceduralPreview) {
        try {
          const img = await providerGateway.generateDiffusionImageWithFailover({
            prompt: composedPrompt || String(title || 'Scene'),
            styleBible: effectiveStyleBible,
            aspectRatio: aspectRatio || '16:9',
            seed: resolvedSeed,
            referenceImageBase64,
          });
          const mediaFile = saveMediaBuffer({
            projectId,
            kind: 'image',
            originalName: `local_ai_scene_${sceneIndex}.png`,
            mimeType: img.mimeType,
            buffer: img.buffer,
            modelUsed: img.modelUsed,
          });
          const support = describeVisualConsistencySupport(img.model.id);
          res.json({
            mediaFile,
            sceneId,
            sceneIndex: Number(sceneIndex || 1),
            sourceType: 'generated_ai',
            providerId: img.model.providerId,
            modelId: img.model.id,
            modelUsed: img.modelUsed,
            modelVersion: img.modelVersion,
            fallbackUsed: img.fallbackUsed,
            fallbackReason: img.fallbackReason,
            attempts: img.attempts,
            operation: 'image_generation',
            consistencySeed: img.seedUsed,
            consistencySupportLevel: support.level,
            consistencyLimitation: support.limitation,
            referenceCharacterIds:
              Array.isArray(referenceCharacterIds) ? referenceCharacterIds : sceneUnit?.whoAppears.map((c) => c.id),
            referenceLocationId: referenceLocationId || sceneUnit?.whereItHappens?.id,
            referenceImageFileId: resolvedRefImageId,
          });
          return;
        } catch (diffusionErr) {
          const imageProbe = probes.find((p) => p.key === 'image');
          const reason =
            diffusionErr instanceof Error
              ? diffusionErr.message
              : decision.blockedReason ||
                (imageProbe && !imageProbe.online
                  ? `Локальний AI-генератор зображень (${localEndpoints.imageBackend}: ${localEndpoints.imageBaseUrl}) недоступний (${imageProbe.statusText}).`
                  : 'Жоден AI-провайдер генерації зображень не доступний.');
          res.status(503).json({
            error: `BLOCKED/OFFLINE: ${reason} Використайте кнопку «Процедурний прев’ю-кадр» або завантажте зображення вручну.`,
            blocked: true,
            sceneId,
            sceneIndex: Number(sceneIndex || 1),
            offlineReason: reason,
          });
          return;
        }
      }
      const imageProbe = probes.find((p) => p.key === 'image');

      const fallbackReason =
        mode === 'procedural_preview'
          ? 'Явний процедурний прев’ю-кадр користувача (FFmpeg).'
          : localEndpoints.imageBackend !== 'local_procedural' && imageProbe && !imageProbe.online
            ? `Локальний дифузійний сервер (${localEndpoints.imageBackend}) недоступний (${imageProbe.statusText}). Використано процедурний рендер сцен.`
            : decision.fallbackReason || 'Використано вбудований процедурний рендер сцен (без дифузії).';

      const mediaFile = await generateProceduralScenePng({
        projectId,
        sceneIndex: Number(sceneIndex || 1),
        title: String(sceneUnit?.title || title || directorPrompt || 'Сцена'),
        genre: String(genre || sharedContext?.story.genre || 'Містика'),
        aspectRatio: aspectRatio || '16:9',
        locationNote: effectiveLocationNote,
        charactersNote: effectiveCharsNote,
        timeAndLightingNote: effectiveLightingNote,
      });
      const procSupport = describeVisualConsistencySupport('local-procedural-visual');
      res.json({
        mediaFile,
        sceneId,
        sceneIndex: Number(sceneIndex || 1),
        sourceType: 'generated_local',
        providerId: 'local_media',
        modelId: 'local-procedural-visual',
        modelUsed: 'Local Atmospheric Visual Renderer (PNG)',
        modelVersion: 'ffmpeg-procedural-1.1',
        fallbackUsed: mode !== 'procedural_preview',
        fallbackReason,
        operation: 'image_generation_procedural_preview',
        consistencySeed: resolvedSeed,
        consistencySupportLevel: procSupport.level,
        consistencyLimitation: procSupport.limitation,
        referenceCharacterIds:
          Array.isArray(referenceCharacterIds) ? referenceCharacterIds : sceneUnit?.whoAppears.map((c) => c.id),
        referenceLocationId: referenceLocationId || sceneUnit?.whereItHappens?.id,
        referenceImageFileId: resolvedRefImageId,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка створення зображення.' });
    }
  });

  // ---- SUBTITLE STUDIO ROUTES ----
  router.post('/modules/subtitle-studio/auto-generate', async (req, res) => {
    const { projectId, audioFilename, language, scenes, sceneDurationsSec } = req.body ?? {};
    if (audioFilename) {
      const manualBlock = getManualModeBlockReason(projectId, 'subtitle_studio');
      if (manualBlock) {
        res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
        return;
      }
    }
    try {
      let sttFallbackReason: string | undefined;
      if (audioFilename) {
        const db = loadDb();
        const media = db.mediaFiles.find((m) => m.filename === audioFilename);
        if (!media) {
          res.status(404).json({ error: 'Аудіофайл не знайдено.' });
          return;
        }
        const probes = await providerGateway.getCachedOrFreshProbes(db.settings.routing.localEndpoints);
        const decision = routeTask('speech_transcription', [], probes, true);

        if (
          decision.allowed &&
          decision.selectedModel &&
          decision.selectedModel.id !== 'local-script-sync'
        ) {
          const audioPath = resolveSafeMediaPath(media.filename);
          const buf = fs.readFileSync(audioPath);
          try {
            const out = await providerGateway.transcribeAudioWithFailover({
              buffer: buf,
              filename: media.filename,
              mimeType: media.mimeType || 'audio/wav',
              language: String(language || 'Українська'),
            });
            const cues = generateSubtitleCuesFromScenes([
              {
                id: 'transcribed_1',
                index: 1,
                title: 'Озвучення',
                narration: out.text,
                visualPrompt: '',
                audioCue: '',
                estimatedDurationSec: media.durationSec || 12,
              },
            ]);
            res.json({
              cues,
              srtContent: cuesToSrt(cues),
              vttContent: cuesToVtt(cues),
              transcript: out.text,
              providerId: out.model.providerId,
              modelId: out.model.id,
              modelUsed: out.modelUsed,
              modelVersion: out.modelVersion,
              fallbackUsed: out.fallbackUsed,
              fallbackReason: out.fallbackReason,
              attempts: out.attempts,
            });
            return;
          } catch (sttErr) {
            const parsedSttErr = parseProviderQuotaError(sttErr);
            if (!Array.isArray(scenes) || scenes.length === 0 || parsedSttErr.isNonRetryableConfigOrAuth) {
              throw sttErr;
            }
            sttFallbackReason = `STT провайдери завершилися помилкою (${sttErr instanceof Error ? sttErr.message : 'STT failed'}); виконано fallback на синхронізацію зі сценарієм.`;
          }
        }

        if (!sttFallbackReason) {
          const sttProbe = probes.find((p) => p.key === 'stt');
          sttFallbackReason =
            db.settings.routing.localEndpoints.sttBackend !== 'script_sync' && sttProbe && !sttProbe.online
              ? `Локальний STT (${db.settings.routing.localEndpoints.sttBackend}) офлайн; використано синхронізацію зі сценарієм.`
              : decision.fallbackReason;
        }
      }

      const durationsMap =
        sceneDurationsSec && typeof sceneDurationsSec === 'object'
          ? (sceneDurationsSec as Record<number, number>)
          : undefined;
      const cues = generateSubtitleCuesFromScenes(Array.isArray(scenes) ? scenes : [], durationsMap);
      res.json({
        cues,
        srtContent: cuesToSrt(cues),
        vttContent: cuesToVtt(cues),
        providerId: 'local_media',
        modelId: 'local-script-sync',
        modelUsed: 'Deterministic Script-to-Subtitle Aligner',
        modelVersion: 'creatoros-subtitle-sync-1.0',
        fallbackUsed: Boolean(audioFilename),
        fallbackReason: sttFallbackReason,
      });
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      res.status(parsed.isRateLimit ? 429 : 500).json({
        error: parsed.isRateLimit ? parsed.humanMessage : err instanceof Error ? err.message : 'Помилка генерації субтитрів.',
        isRateLimit: parsed.isRateLimit,
        retryAfterSec: parsed.retryAfterSec,
      });
    }
  });

  // ---- AI PRODUCER: EDIT PLAN, AMBIENCE SYNTH & PERSISTENT BACKGROUND VIDEO RENDER ----
  router.post('/modules/ai-producer/edit-plan', async (req, res) => {
    const { projectId, script, clips, subtitlesEnabled, genre } = req.body ?? {};
    const manualBlock = getManualModeBlockReason(projectId, 'ai_producer');
    if (manualBlock) {
      res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
      return;
    }
    try {
      const db = loadDb();
      const project = projectId ? db.projects.find((p) => p.id === String(projectId)) : undefined;
      const sharedContext = project
        ? buildSharedProjectContext({
            project,
            artifacts: db.artifacts,
            mediaFiles: db.mediaFiles,
          })
        : undefined;
      const plan = await providerGateway.generateProducerEditPlan({
        script,
        clips: Array.isArray(clips) ? clips : [],
        subtitlesEnabled: Boolean(subtitlesEnabled),
        genre,
        sharedContext,
      });
      res.json({ editPlan: plan });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка побудови Edit Plan.' });
    }
  });

  router.post('/modules/ai-producer/generate-audio-bed', async (req, res) => {
    const { projectId, preset, durationSec, label } = req.body ?? {};
    try {
      const mediaFile = await generateAmbientAudioWav({
        projectId,
        preset: preset || 'dark_drone',
        durationSec: Number(durationSec) || 12,
        label: String(label || 'ambient_bed'),
      });
      res.json({ mediaFile });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка генерації фонової доріжки.' });
    }
  });

  function runProducerRenderAsync(
    jobId: string,
    params: {
      projectId: string;
      clips: TimelineClip[];
      mix: AudioMixSettings;
      renderConfig: RenderConfig;
      subtitlesSrtContent?: string;
      editPlan?: ProducerArtifactPayload['editPlan'];
      aiSuggestions?: string[];
    }
  ) {
    void (async () => {
      try {
        const result = await renderProjectVideo({
          projectId: params.projectId,
          clips: params.clips,
          mix: params.mix,
          renderConfig: params.renderConfig,
          subtitlesSrtContent: params.subtitlesSrtContent,
          onProgress: (pct) => {
            updateJob(jobId, { progress: pct });
          },
        });

        // Abort finalizing if the project was deleted while FFmpeg was rendering
        const latestDb = loadDb();
        if (
          isProjectDeleted(latestDb, params.projectId) ||
          !latestDb.projects.some((p) => p.id === params.projectId)
        ) {
          return;
        }

        // Verify output exists & probe validity before finalizing
        const outPath = resolveSafeMediaPath(result.mediaFile.filename);
        if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0 || !result.probe.hasVideo) {
          throw new Error('Фінальний рендер-файл відсутній або не пройшов FFprobe верифікацію.');
        }

        recordJobCheckpoint(jobId, 'ffprobe_output_verified', `${result.mediaFile.filename} (${result.probe.durationSec.toFixed(1)}s)`);

        updateJob(jobId, {
          status: 'completed',
          progress: 100,
          resumable: false,
          providerId: 'local_media',
          modelId: 'local-ffmpeg-engine',
          outputMediaFileId: result.mediaFile.id,
          outputMediaUrl: result.mediaFile.url,
          outputDurationSec: result.probe.durationSec,
          outputSizeBytes: result.mediaFile.sizeBytes,
          resultSummary: `Відрендерено ${result.mediaFile.filename} (${result.probe.durationSec.toFixed(1)}с, ${Math.round(result.mediaFile.sizeBytes / 1024)} КБ)`,
        });

        const payload: ProducerArtifactPayload = {
          clips: params.clips,
          mix: params.mix,
          renderConfig: params.renderConfig,
          editPlan: params.editPlan,
          aiSuggestions: params.aiSuggestions,
          renderJobId: jobId,
          renderedVideoFileId: result.mediaFile.id,
          renderedVideoUrl: result.mediaFile.url,
          renderedDurationSec: result.probe.durationSec,
          renderedFileSizeBytes: result.mediaFile.sizeBytes,
          renderedAt: new Date().toISOString(),
        };

        upsertArtifactVersion({
          projectId: params.projectId,
          moduleId: 'ai_producer',
          type: 'final_video',
          label: `Рендер (${params.renderConfig.resolution})`,
          mode: 'ai',
          payload,
          approve: false,
          replaceLatestCandidate: true,
          providerId: 'local_media',
          modelId: 'local-ffmpeg-engine',
          modelUsed: 'Local FFmpeg Media & Render Engine',
          modelVersion: 'ffmpeg-4.4+',
          taskId: jobId,
        });

        emitPlatformEvent({
          type: 'render.completed',
          projectId: params.projectId,
          moduleId: 'ai_producer',
          summary: `Створено фінальний відеофайл (${result.probe.width}x${result.probe.height}, ${result.probe.durationSec.toFixed(1)}с).`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Помилка рендерингу відео.';
        updateJob(jobId, {
          status: 'failed',
          resumable: true,
          errorCategory: classifyErrorCategory(err),
          errorMessage: msg,
          failureReason: msg,
        });
      }
    })();
  }

  router.post('/modules/ai-producer/render', (req, res) => {
    const { projectId, clips, mix, renderConfig, subtitlesSrtContent, editPlan, aiSuggestions } = req.body ?? {};
    const db = loadDb();
    if (projectId && isProjectDeleted(db, String(projectId))) {
      res.status(404).json({ error: 'Проєкт був видалений; рендеринг неможливий.' });
      return;
    }

    // Prevent duplicate concurrent active render jobs
    const activeJob = findActiveJob(projectId, 'ai_producer', 'video_render');
    if (activeJob) {
      res.status(409).json({
        error: `Рендеринг для цього проєкту вже виконується (завдання ${activeJob.id}, ${activeJob.progress}%).`,
        jobId: activeJob.id,
      });
      return;
    }

    // Strict Pre-Render Gate: validate ALL voice segments, visual assets, timeline clips, and Global Story Consistency BEFORE launching FFmpeg
    const project = db.projects.find((p) => p.id === projectId);
    const projectArtifacts = db.artifacts.filter((a) => a.projectId === projectId);
    const preflight = validateAiProducerRenderInputs({
      project,
      clips: Array.isArray(clips) ? (clips as TimelineClip[]) : [],
      existingMediaFiles: db.mediaFiles,
      mediaFileExistsOnDisk: (id) => checkMediaFileDiskStatus(db.mediaFiles, id),
      projectArtifacts,
    });

    const consistency = project
      ? validateGlobalStoryConsistency({
          project,
          artifacts: [
            ...projectArtifacts.filter((a) => a.moduleId !== 'ai_producer'),
            {
              artifactId: 'art_live_render_check',
              projectId: project.id,
              moduleId: 'ai_producer',
              type: 'final_video',
              activeVersionId: 'ver_live_render',
              updatedAt: new Date().toISOString(),
              versions: [
                {
                  versionId: 'ver_live_render',
                  versionNumber: 1,
                  label: 'Pre-render check',
                  createdAt: new Date().toISOString(),
                  createdByMode: project.stages.ai_producer.mode,
                  status: 'candidate',
                  payload: {
                    clips: Array.isArray(clips) ? (clips as TimelineClip[]) : [],
                    mix: mix as AudioMixSettings,
                    renderConfig: renderConfig as RenderConfig,
                  },
                },
              ],
            },
          ],
          mediaFiles: db.mediaFiles,
          mediaFileExistsOnDisk: (id) => checkMediaFileDiskStatus(db.mediaFiles, id),
        })
      : undefined;

    if (!preflight.valid || consistency?.hasBlockingErrors) {
      const combinedErrors = Array.from(
        new Set([...preflight.errors, ...(consistency?.blockingErrors || [])])
      );
      res.status(422).json({
        error: `AI Producer заблоковано перед рендером: ${combinedErrors[0]}`,
        errors: combinedErrors,
        missingItems: preflight.missingItems,
        consistency,
      });
      return;
    }

    const inputPayload = { projectId, clips, mix, renderConfig, subtitlesSrtContent, editPlan, aiSuggestions };
    const job = createJob({
      projectId,
      moduleId: 'ai_producer',
      operation: 'Фоновий рендеринг відео (Local FFmpeg Engine)',
      operationKey: 'video_render',
      idempotencyKey: projectId ? `video_render:${projectId}` : undefined,
      providerId: 'local_media',
      modelId: 'local-ffmpeg-engine',
      resumable: true,
      inputPayload,
    });
    recordJobCheckpoint(job.id, 'preflight_media_validated', `Перевірено ${Array.isArray(clips) ? clips.length : 0} кліпів на диску та глобальну узгодженість історії.`);
    updateJob(job.id, { status: 'running', progress: 5 });
    runProducerRenderAsync(job.id, {
      projectId,
      clips: clips as TimelineClip[],
      mix: mix as AudioMixSettings,
      renderConfig: renderConfig as RenderConfig,
      subtitlesSrtContent,
      editPlan,
      aiSuggestions,
    });

    res.status(202).json({
      jobId: job.id,
      status: 'running',
      message: 'Рендеринг запущено у фоновому серверному процесі.',
      consistencyWarnings: consistency?.warnings || [],
    });
  });

  router.get('/jobs/:id', (req, res) => {
    const job = getJobById(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Завдання не знайдено.' });
      return;
    }
    res.json({ job });
  });

  router.post('/jobs/:id/pause', (req, res) => {
    const job = pauseJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Завдання не знайдено.' });
      return;
    }
    res.json({ job });
  });

  router.post('/jobs/:id/resume', (req, res) => {
    const existing = getJobById(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Завдання не знайдено.' });
      return;
    }
    if (!['interrupted', 'recoverable', 'paused', 'failed'].includes(existing.status)) {
      res.status(400).json({ error: `Завдання у статусі "${existing.status}" не потребує відновлення.` });
      return;
    }
    if (existing.resumable === false || !existing.inputPayload || Object.keys(existing.inputPayload).length === 0) {
      res.status(422).json({
        error:
          'Це історичне завдання не має збереженого inputPayload або позначене як non-resumable і не може бути автоматично відновлене. Запустіть операцію повторно у модулі.',
      });
      return;
    }
    const db = loadDb();
    const targetProjectId = (existing.inputPayload as { projectId?: string }).projectId || existing.projectId;
    const project = targetProjectId ? db.projects.find((p) => p.id === targetProjectId) : undefined;
    if (targetProjectId && !project) {
      res.status(404).json({ error: 'Проєкт для цього завдання більше не існує.' });
      return;
    }

    if (existing.operationKey === 'video_render') {
      const duplicate = findActiveJob(existing.projectId, 'ai_producer', 'video_render');
      if (duplicate && duplicate.id !== existing.id) {
        res.status(409).json({ error: 'Інший процес рендерингу вже активний для цього проєкту.' });
        return;
      }
      const p = existing.inputPayload as any;
      const projectArtifacts = db.artifacts.filter((a) => a.projectId === targetProjectId);
      const preflight = validateAiProducerRenderInputs({
        project,
        clips: Array.isArray(p.clips) ? (p.clips as TimelineClip[]) : [],
        existingMediaFiles: db.mediaFiles,
        mediaFileExistsOnDisk: (id) => checkMediaFileDiskStatus(db.mediaFiles, id),
        projectArtifacts,
      });
      if (!preflight.valid) {
        res.status(422).json({
          error: `Неможливо відновити рендер: ${preflight.errors[0]}`,
          errors: preflight.errors,
          missingItems: preflight.missingItems,
        });
        return;
      }
      const resumed = markJobResumed(existing.id);
      runProducerRenderAsync(existing.id, {
        projectId: targetProjectId,
        clips: p.clips || [],
        mix: p.mix,
        renderConfig: p.renderConfig,
        subtitlesSrtContent: p.subtitlesSrtContent,
        editPlan: p.editPlan,
        aiSuggestions: p.aiSuggestions,
      });
      res.json({
        job: resumed,
        resumedExecution: true,
        strategy: 'controlled_full_restart_preserving_versions',
        note: 'FFmpeg не підтримує побайтне дорендерення після падіння контейнера — виконано контрольований перезапуск рендеру зі збереженням попередніх версій.',
      });
      return;
    }

    const resumed = markJobResumed(existing.id);
    res.json({
      job: resumed,
      resumedExecution: false,
      note: 'Статус відновлено; завершені сцени буде збережено, відкрийте відповідний модуль для продовження з незавершеної сцени.',
    });
  });

  // ---- METADATA STUDIO ROUTES ----
  router.post('/modules/metadata-studio/generate', async (req, res) => {
    const { projectId, script, language } = req.body ?? {};
    const manualBlock = getManualModeBlockReason(projectId, 'metadata_studio');
    if (manualBlock) {
      res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
      return;
    }
    if (!script) {
      res.status(400).json({ error: 'Для AI-генерації метаданих потрібен сценарій.' });
      return;
    }
    try {
      const { result: generated, providerId, modelId, modelName, modelVersion, fallbackUsed, fallbackReason } =
        await providerGateway.generateMetadata({
          script,
          language: String(language || 'Українська'),
        });
      res.json({ ...generated, providerId, modelId, modelUsed: modelName, modelVersion, fallbackUsed, fallbackReason });
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      const category = classifyErrorCategory(err);
      const httpStatus = parsed.isRateLimit ? 429 : category === 'provider' || category === 'api' ? 503 : 500;
      res.status(httpStatus).json({
        error: parsed.isRateLimit ? parsed.humanMessage : err instanceof Error ? err.message : 'Помилка генерації метаданих.',
        category,
        isRateLimit: parsed.isRateLimit,
        retryAfterSec: parsed.retryAfterSec,
      });
    }
  });

  router.post('/modules/metadata-studio/analyze', (req, res) => {
    const { title, description, keywords, chapters, script } = req.body ?? {};
    const analysis = analyzeMetadata({
      title: String(title || ''),
      description: String(description || ''),
      keywords: Array.isArray(keywords) ? keywords : [],
      chapters: Array.isArray(chapters) ? chapters : [],
      script,
    });
    res.json({ analysis });
  });

  // ---- YOUTUBE AUDITOR ROUTE ----
  router.post('/modules/youtube-auditor/run', async (req, res) => {
    const { projectId } = req.body ?? {};
    const db = loadDb();
    const project = db.projects.find((p) => p.id === projectId);
    if (!project) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }

    const job = createJob({
      projectId,
      moduleId: 'youtube_auditor',
      operation: 'Технічний аудит відео (FFprobe)',
      operationKey: 'youtube_audit',
      idempotencyKey: `youtube_audit:${projectId}`,
      providerId: 'local_media',
      modelId: 'local-ffmpeg-engine',
      resumable: true,
      inputPayload: { projectId },
    });
    updateJob(job.id, { status: 'running', progress: 40 });
    try {
      const report = await runRealYouTubeAudit(project);
      updateJob(job.id, {
        status: 'completed',
        progress: 100,
        resultSummary: `Статус: ${report.overallStatus} (Passed: ${report.summary.passed}, Warning: ${report.summary.warning}, Failed: ${report.summary.failed})`,
      });
      emitPlatformEvent({
        type: 'audit.completed',
        projectId,
        moduleId: 'youtube_auditor',
        summary: `Аудит завершено: ${report.overallStatus} (${report.summary.passed} пройдено, ${report.summary.failed} критичних).`,
      });
      res.json({ report, jobId: job.id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Помилка аудиту.';
      updateJob(job.id, { status: 'failed', errorCategory: classifyErrorCategory(err), errorMessage: msg });
      res.status(500).json({ error: msg });
    }
  });

  // ---- YOUTUBE PUBLISHER & ANALYTICS ----
  router.get('/youtube/status', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.json({
        state: 'unconfigured',
        requiredScopes: [
          'https://www.googleapis.com/auth/youtube.upload',
          'https://www.googleapis.com/auth/youtube.readonly',
        ],
      });
      return;
    }
    try {
      const ytRes = await fetch(
        'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
        { headers: { Authorization: authHeader } }
      );
      if (ytRes.status === 401 || ytRes.status === 403) {
        res.json({
          state: 'expired',
          statusCode: ytRes.status,
          expired: ytRes.status === 401,
          permissionDenied: ytRes.status === 403,
          error:
            ytRes.status === 401
              ? 'Google OAuth токен прострочено або відкликано (HTTP 401). Виконайте повторну авторизацію.'
              : 'Недостатньо прав або квоти Google OAuth (HTTP 403). Перевірте scope youtube.upload / youtube.readonly.',
        });
        return;
      }
      const data = await ytRes.json();
      if (!ytRes.ok) {
        res.json({
          state: 'error',
          error: data?.error?.message || `YouTube API HTTP ${ytRes.status}`,
        });
        return;
      }
      res.json({
        state: 'connected',
        channels: data.items ?? [],
      });
    } catch (err) {
      res.json({
        state: 'error',
        error: err instanceof Error ? err.message : 'Помилка перевірки YouTube OAuth.',
      });
    }
  });

  router.get('/youtube/channels', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Потрібен дійсний Google OAuth Access Token для доступу до YouTube Data API v3.' });
      return;
    }
    try {
      const ytRes = await fetch(
        'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
        { headers: { Authorization: authHeader } }
      );
      const data = await ytRes.json();
      if (!ytRes.ok) {
        res.status(ytRes.status).json({ error: data?.error?.message || 'Помилка YouTube API.' });
        return;
      }
      res.json({ channels: data.items ?? [] });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : 'Не вдалося з’єднатися з YouTube API.' });
    }
  });

  router.post('/youtube/publish', async (req, res) => {
    const authHeader = req.headers.authorization;
    const { projectId, confirmedByUser, privacyStatus, scheduledAt } = req.body ?? {};
    if (!confirmedByUser) {
      res.status(400).json({ error: 'Публікація заборонена без явного підтвердження користувача.' });
      return;
    }
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error:
          'YouTube Data API вимагає дійсний Google OAuth токен із правом youtube.upload. Авторизуйтеся або завантажте готовий реліз-пакет.',
      });
      return;
    }

    const db = loadDb();
    const producerArt = db.artifacts.find((a) => a.projectId === projectId && a.moduleId === 'ai_producer');
    const metadataArt = db.artifacts.find((a) => a.projectId === projectId && a.moduleId === 'metadata_studio');
    const producerVer = producerArt?.versions.find((v) => v.versionId === (producerArt.approvedVersionId || producerArt.activeVersionId));
    const metadataVer = metadataArt?.versions.find((v) => v.versionId === (metadataArt.approvedVersionId || metadataArt.activeVersionId));
    const producerPayload = producerVer?.payload as ProducerArtifactPayload | undefined;
    const metadataPayload = metadataVer?.payload as any;

    const videoRecord = producerPayload?.renderedVideoFileId
      ? db.mediaFiles.find((m) => m.id === producerPayload.renderedVideoFileId)
      : undefined;

    if (!videoRecord) {
      res.status(400).json({ error: 'Відсутній фінальний відеофайл для публікації.' });
      return;
    }

    try {
      const videoPath = resolveSafeMediaPath(videoRecord.filename);
      const videoBytes = fs.readFileSync(videoPath);
      const activeVar = metadataPayload?.variants?.find((v: any) => v.id === metadataPayload.activeVariantId) || metadataPayload?.variants?.[0];

      const snippet = {
        title: activeVar?.title || 'Creator OS Video',
        description: activeVar?.description || '',
        tags: metadataPayload?.tags || [],
      };
      const statusObj: Record<string, string> = {
        privacyStatus: privacyStatus || 'private',
      };
      if (scheduledAt && privacyStatus === 'private') {
        statusObj.publishAt = new Date(scheduledAt).toISOString();
      }

      const initRes = await fetch(
        'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
        {
          method: 'POST',
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Length': String(videoBytes.length),
            'X-Upload-Content-Type': videoRecord.mimeType,
          },
          body: JSON.stringify({ snippet, status: statusObj }),
        }
      );

      if (!initRes.ok) {
        const errData = await initRes.json().catch(() => ({}));
        res.status(initRes.status).json({ error: errData?.error?.message || 'YouTube API відхилив ініціалізацію завантаження.' });
        return;
      }

      const uploadUrl = initRes.headers.get('location');
      if (!uploadUrl) {
        res.status(503).json({ error: 'YouTube API не повернув URL сесії завантаження.' });
        return;
      }

      const uploadRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': videoRecord.mimeType,
          'Content-Length': String(videoBytes.length),
        },
        body: videoBytes,
      });

      const uploadedData = await uploadRes.json().catch(() => ({}));
      if (!uploadRes.ok || !uploadedData.id) {
        const upStatus = uploadRes.status && uploadRes.status !== 502 ? uploadRes.status : 503;
        res.status(upStatus).json({ error: uploadedData?.error?.message || 'Не вдалося завантажити відео на YouTube.' });
        return;
      }

      res.json({
        youtubeVideoId: uploadedData.id,
        youtubeUrl: `https://www.youtube.com/watch?v=${uploadedData.id}`,
        publishedAt: new Date().toISOString(),
      });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : 'Помилка під час завантаження на YouTube.' });
    }
  });

  router.get('/projects/:id/release-manifest', (req, res) => {
    const db = loadDb();
    const project = db.projects.find((p) => p.id === req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Проєкт не знайдено.' });
      return;
    }
    const artifacts = db.artifacts.filter((a) => a.projectId === project.id);
    const mediaFiles = db.mediaFiles.filter((m) => m.projectId === project.id);
    res.setHeader('Content-Disposition', `attachment; filename="creator-os-release-${project.id}.json"`);
    res.json({ exportedAt: new Date().toISOString(), project, artifacts, mediaFiles });
  });

  router.post('/youtube/analytics-insights', async (req, res) => {
    const { projectId, channelStatsSummary, language } = req.body ?? {};
    const manualBlock = getManualModeBlockReason(projectId, 'channel_analytics');
    if (manualBlock) {
      res.status(403).json({ error: manualBlock, blocked: true, blockedByMode: 'manual' });
      return;
    }
    if (!channelStatsSummary) {
      res.status(400).json({ error: 'Немає реальних статистичних даних для аналізу.' });
      return;
    }
    try {
      const { result, providerId, modelId, modelName, modelVersion, fallbackUsed, fallbackReason } =
        await providerGateway.generateAnalyticsInsights({
          channelStatsSummary: String(channelStatsSummary),
          language: String(language || 'Українська'),
        });
      res.json({ ...result, providerId, modelId, modelUsed: modelName, modelVersion, fallbackUsed, fallbackReason });
    } catch (err) {
      const parsed = parseProviderQuotaError(err);
      const category = classifyErrorCategory(err);
      const httpStatus = parsed.isRateLimit ? 429 : category === 'provider' || category === 'api' ? 503 : 500;
      res.status(httpStatus).json({
        error: parsed.isRateLimit ? parsed.humanMessage : err instanceof Error ? err.message : 'Помилка AI-аналізу статистики.',
        category,
        isRateLimit: parsed.isRateLimit,
        retryAfterSec: parsed.retryAfterSec,
      });
    }
  });

  // ---- PROVIDERS, SETTINGS, JOBS & SYSTEM AUDIT ----
  router.patch('/settings', (req, res) => {
    const db = loadDb();
    const { uiLanguage, theme, defaultResolution, routing } = req.body ?? {};
    db.settings = {
      uiLanguage: uiLanguage === 'en' || uiLanguage === 'uk' ? uiLanguage : db.settings.uiLanguage,
      theme: theme === 'dark' || theme === 'light' ? theme : db.settings.theme || 'light',
      defaultResolution: defaultResolution || db.settings.defaultResolution,
      routing: routing
        ? normalizeRoutingPreferences({ ...db.settings.routing, ...routing })
        : db.settings.routing,
    };
    saveDb(db);
    emitPlatformEvent({
      type: 'settings.updated',
      summary: 'Оновлено глобальні налаштування та політику Only Zero-Cost AI.',
    });
    res.json({ settings: db.settings });
  });

  router.post('/jobs/:id/cancel', (req, res) => {
    const job = cancelJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Завдання не знайдено.' });
      return;
    }
    res.json({ job });
  });

  router.get('/storage/cleanup-scan', (_req, res) => {
    const report = scanMediaStorageCleanup();
    res.json(report);
  });

  router.get('/storage/startup-check', (_req, res) => {
    res.json({
      diagnostic: getStorageConfigDiagnostic(),
      integrity: getLastStartupIntegrityCheck(),
    });
  });

  router.get('/storage/recovery-scan', async (req, res) => {
    const fast = req.query.fast === 'true';
    const report = await scanStorageIntegrityAndRecovery({ fast });
    res.json(report);
  });

  router.get('/storage/backups', (_req, res) => {
    res.json({ backups: listStorageBackups() });
  });

  router.post('/storage/backup', (req, res) => {
    try {
      const reason = String(req.body?.reason || 'manual');
      const backup = createStorageBackup(reason);
      emitPlatformEvent({
        type: 'storage.backup_created',
        summary: `Створено резервну копію сховища (${backup.id}, ${backup.mediaFilesSnapshotted} медіафайлів).`,
      });
      res.json({ backup, backups: listStorageBackups() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Помилка створення резервної копії.' });
    }
  });

  router.post('/storage/restore', (req, res) => {
    try {
      const backupId = String(req.body?.backupId || '').trim();
      if (!backupId) {
        res.status(400).json({ error: 'Вкажіть backupId для відновлення.' });
        return;
      }
      const result = restoreStorageBackup(backupId);
      emitPlatformEvent({
        type: 'storage.backup_restored',
        summary: `Відновлено базу даних з копії ${result.restoredBackupId} (перед цим збережено ${result.preRestoreBackup.id}).`,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Помилка відновлення з резервної копії.' });
    }
  });

  router.post('/storage/cleanup-execute', (req, res) => {
    const { confirmed, filenames } = req.body ?? {};
    if (!confirmed || !Array.isArray(filenames) || filenames.length === 0) {
      res.status(400).json({ error: 'Для видалення потрібне явне підтвердження користувача та список файлів.' });
      return;
    }
    const result = executeSafeMediaCleanup(filenames.map(String));
    emitPlatformEvent({
      type: 'storage.cleanup_executed',
      summary: `Користувач очистив ${result.deleted.length} неактивних файлів (${Math.round(result.freedBytes / 1024)} КБ звільнено).`,
    });
    res.json(result);
  });

  router.get('/library/clear-preview', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const includeProjectLinked = String(req.query.includeProjectLinked || '').toLowerCase() === 'true';
    try {
      const preview = previewClearLibrary({ includeProjectLinked });
      res.json(preview);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Не вдалося просканувати бібліотеку для очищення.',
      });
    }
  });

  router.post('/library/clear', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { confirmationPhrase, includeProjectLinked } = req.body ?? {};
    if (String(confirmationPhrase || '').trim() !== 'CLEAR LIBRARY') {
      res.status(400).json({
        error: 'Для підтвердження очищення бібліотеки введіть точну фразу: CLEAR LIBRARY',
      });
      return;
    }
    try {
      const result = executeClearLibrary({
        confirmationPhrase: String(confirmationPhrase),
        includeProjectLinked: Boolean(includeProjectLinked),
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Помилка очищення бібліотеки.',
      });
    }
  });

  router.get('/backup/export', (_req, res) => {
    const db = loadDb();
    res.setHeader('Content-Disposition', `attachment; filename="creator-os-backup-${Date.now()}.json"`);
    res.json(db);
  });

  router.post('/backup/restore', (req, res) => {
    const incoming = req.body;
    if (!incoming || !Array.isArray(incoming.projects) || !incoming.settings) {
      res.status(400).json({ error: 'Некоректний формат резервної копії Creator OS.' });
      return;
    }
    saveDb(incoming);
    logPlatformEvent({
      level: 'info',
      moduleId: 'core',
      component: 'BackupRestore',
      message: 'Відновлено резервну копію бази даних Creator OS.',
      recoverable: true,
      affectedModules: [],
    });
    res.json({ restored: true });
  });

  router.get('/system/global-audit', (_req, res) => {
    const db = loadDb();
    const { providers, models } = getProviderCatalog();
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);
    const storageStats = getMediaStorageStats();

    res.json({
      generatedAt: new Date().toISOString(),
      platformState: 'Operational (Only Zero-Cost AI Architecture)',
      environment: {
        nodeVersion: process.version,
        ffmpegAvailable: true,
        geminiApiConfigured: hasGeminiKey,
        hostedFreeTierEnabled: db.settings.routing.allowHostedFreeTier,
        youtubeOAuthConfigured: false,
        storageFiles: storageStats.fileCount,
        storageBytes: storageStats.totalBytes,
      },
      modules: PIPELINE_ORDER.map((id) => MODULE_CONTRACTS[id]),
      providersCount: providers.length,
      modelsCount: models.length,
      paidOptInActive: false,
      projectsCount: db.projects.length,
      artifactsCount: db.artifacts.length,
      recentErrors: db.logs.filter((l) => l.level === 'error').slice(0, 10),
    });
  });

  // ---- FULL SYSTEM AUDIT & DIAGNOSTIC REPORTS ----
  router.post('/system/audits/start', (_req, res) => {
    const audit = startSystemAuditRun();
    emitPlatformEvent({
      type: 'system.audit_started',
      summary: `Запущено повний системний аудит Creator OS (${audit.id}).`,
    });
    res.status(202).json({ audit });
  });

  router.get('/system/audits', (_req, res) => {
    const audits = listAuditReportSummaries();
    const active = getActiveAuditRun();
    res.json({
      audits,
      activeAuditId: active?.id ?? null,
    });
  });

  router.get('/system/audits/compare', (req, res) => {
    const baseId = String(req.query.baseId || '');
    const targetId = String(req.query.targetId || '');
    if (!baseId || !targetId) {
      res.status(400).json({ error: 'Вкажіть baseId та targetId для порівняння аудитів.' });
      return;
    }
    const base = getLiveOrStoredAuditReport(baseId);
    const target = getLiveOrStoredAuditReport(targetId);
    if (!base || !target) {
      res.status(404).json({ error: 'Один або обидва звіти аудиту не знайдено.' });
      return;
    }
    const comparison = compareAuditReports(base, target);
    res.json({ comparison, base, target });
  });

  router.get('/system/audits/:id', (req, res) => {
    const audit = getLiveOrStoredAuditReport(req.params.id);
    if (!audit) {
      res.status(404).json({ error: 'Звіт системного аудиту не знайдено.' });
      return;
    }
    res.json({ audit });
  });

  router.get('/system/audits/:id/download', (req, res) => {
    const audit = getLiveOrStoredAuditReport(req.params.id);
    if (!audit) {
      res.status(404).json({ error: 'Звіт системного аудиту не знайдено.' });
      return;
    }
    const safeFilename = `creator-os-audit-${audit.id.replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.send(audit.reportText || 'Звіт ще формується...');
  });

  return router;
}
