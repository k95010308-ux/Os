import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ErrorCategory, JobRecord, ModuleId } from '../../src/shared/contracts';
import { getTasksSnapshotPath, isProjectDeleted, loadDb, saveDb } from './storage';
import { logPlatformEvent, redactSecrets, sanitizePayloadForStorage } from './logger';

/**
 * Persistent single-node task manager backed by creator-os-db.json + dedicated tasks snapshot.
 * Note: Long-running child processes (e.g., FFmpeg) terminate if the container restarts,
 * so interrupted jobs are transitioned to 'interrupted' (non-resumable if legacy/payload-less)
 * or 'recoverable' when full redacted inputPayload is persisted, without duplicating active tasks.
 */
const cancelledJobIds = new Set<string>();
const pausedJobIds = new Set<string>();

export function persistTasksSnapshot(jobs: JobRecord[]): void {
  try {
    const snapshotPath = getTasksSnapshotPath();
    const dir = path.dirname(snapshotPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${snapshotPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), jobs }, null, 2), 'utf-8');
    fs.renameSync(tmp, snapshotPath);
  } catch {
    // Non-fatal mirror write
  }
}

export function findActiveJob(
  projectId: string,
  moduleId: ModuleId,
  operationKey?: string
): JobRecord | null {
  const db = loadDb();
  return (
    db.jobs.find(
      (j) =>
        j.projectId === projectId &&
        j.moduleId === moduleId &&
        (j.status === 'queued' || j.status === 'running' || j.status === 'processing') &&
        (!operationKey || j.operationKey === operationKey)
    ) || null
  );
}

export function createJob(params: {
  projectId: string;
  moduleId: ModuleId;
  operation: string;
  operationKey?: string;
  idempotencyKey?: string;
  providerId?: string;
  modelId?: string;
  resumable?: boolean;
  maxRetries?: number;
  inputPayload?: Record<string, unknown>;
}): JobRecord {
  const db = loadDb();
  if (isProjectDeleted(db, params.projectId)) {
    throw new Error(`Проєкт "${params.projectId}" видалено; створення фонового завдання заблоковано.`);
  }

  if (params.idempotencyKey) {
    const existingActive = db.jobs.find(
      (j) =>
        j.idempotencyKey === params.idempotencyKey &&
        (j.status === 'queued' || j.status === 'running' || j.status === 'processing')
    );
    if (existingActive) {
      return existingActive;
    }
  }

  const sanitizedPayload = params.inputPayload
    ? sanitizePayloadForStorage(params.inputPayload)
    : undefined;
  const hasValidPayload = Boolean(sanitizedPayload && Object.keys(sanitizedPayload).length > 0);
  const now = new Date().toISOString();
  const job: JobRecord = {
    id: `job_${crypto.randomUUID().slice(0, 10)}`,
    projectId: params.projectId,
    moduleId: params.moduleId,
    operation: params.operation,
    operationKey: params.operationKey,
    idempotencyKey: params.idempotencyKey,
    status: 'queued',
    progress: 0,
    attempts: 1,
    retryCount: 0,
    maxRetries: params.maxRetries ?? 3,
    lastAttemptAt: now,
    resumable: hasValidPayload ? (params.resumable ?? true) : false,
    checkpoints: [],
    intermediateArtifacts: [],
    providerId: params.providerId,
    modelId: params.modelId,
    inputPayload: sanitizedPayload,
    createdAt: now,
    updatedAt: now,
  };
  db.jobs.unshift(job);
  if (db.jobs.length > 150) db.jobs = db.jobs.slice(0, 150);
  saveDb(db);
  persistTasksSnapshot(db.jobs);
  return job;
}

export function updateJob(
  jobId: string,
  patch: Partial<
    Pick<
      JobRecord,
      | 'status'
      | 'progress'
      | 'errorCategory'
      | 'errorMessage'
      | 'failureReason'
      | 'resultSummary'
      | 'attempts'
      | 'retryCount'
      | 'maxRetries'
      | 'lastAttemptAt'
      | 'nextRetryAt'
      | 'resumable'
      | 'lastCompletedSceneIndex'
      | 'checkpoints'
      | 'intermediateArtifacts'
      | 'providerId'
      | 'modelId'
      | 'inputPayload'
      | 'idempotencyKey'
      | 'outputMediaFileId'
      | 'outputMediaUrl'
      | 'outputDurationSec'
      | 'outputSizeBytes'
    >
  >
): JobRecord | null {
  const db = loadDb();
  const idx = db.jobs.findIndex((j) => j.id === jobId);
  if (idx === -1) return null;
  if (isProjectDeleted(db, db.jobs[idx].projectId)) {
    cancelledJobIds.add(jobId);
    pausedJobIds.delete(jobId);
    return null;
  }

  const cleanPatch = { ...patch };
  if (cleanPatch.inputPayload) {
    cleanPatch.inputPayload = sanitizePayloadForStorage(cleanPatch.inputPayload);
  }
  if (typeof cleanPatch.errorMessage === 'string') {
    cleanPatch.errorMessage = redactSecrets(cleanPatch.errorMessage);
  }
  if (typeof cleanPatch.failureReason === 'string') {
    cleanPatch.failureReason = redactSecrets(cleanPatch.failureReason);
  }
  if (typeof cleanPatch.resultSummary === 'string') {
    cleanPatch.resultSummary = redactSecrets(cleanPatch.resultSummary);
  }

  const updated: JobRecord = {
    ...db.jobs[idx],
    ...cleanPatch,
    updatedAt: new Date().toISOString(),
  };
  db.jobs[idx] = updated;
  saveDb(db);
  persistTasksSnapshot(db.jobs);

  if (cleanPatch.status === 'failed' && (cleanPatch.errorMessage || cleanPatch.failureReason)) {
    logPlatformEvent({
      level: 'error',
      moduleId: updated.moduleId,
      component: 'TaskManager',
      taskId: jobId,
      category: cleanPatch.errorCategory ?? 'internal',
      message: `${updated.operation}: ${cleanPatch.errorMessage || cleanPatch.failureReason}`,
      recoverable: true,
      affectedModules: [updated.moduleId],
    });
  }
  return updated;
}

export function recordJobCheckpoint(jobId: string, step: string, note?: string): JobRecord | null {
  const existing = getJobById(jobId);
  if (!existing) return null;
  const checkpoints = [...(existing.checkpoints || [])];
  checkpoints.push({
    step,
    completedAt: new Date().toISOString(),
    note,
  });
  return updateJob(jobId, { checkpoints });
}

export function addJobIntermediateArtifact(jobId: string, filenameOrId: string): JobRecord | null {
  const existing = getJobById(jobId);
  if (!existing || !filenameOrId) return null;
  const set = new Set(existing.intermediateArtifacts || []);
  set.add(filenameOrId);
  return updateJob(jobId, { intermediateArtifacts: Array.from(set) });
}

export function getJobById(jobId: string): JobRecord | null {
  const db = loadDb();
  return db.jobs.find((j) => j.id === jobId) || null;
}

export function cancelJob(jobId: string): JobRecord | null {
  cancelledJobIds.add(jobId);
  pausedJobIds.delete(jobId);
  return updateJob(jobId, {
    status: 'cancelled',
    resumable: false,
    errorMessage: 'Скасовано користувачем.',
  });
}

export function removeJobsForProject(projectId: string): number {
  const db = loadDb();
  let removedCount = 0;
  const remaining: JobRecord[] = [];
  for (const job of db.jobs) {
    if (job.projectId === projectId) {
      cancelledJobIds.add(job.id);
      pausedJobIds.delete(job.id);
      removedCount += 1;
    } else {
      remaining.push(job);
    }
  }
  if (removedCount > 0) {
    db.jobs = remaining;
    saveDb(db);
  }
  persistTasksSnapshot(db.jobs);
  return removedCount;
}

export function pauseJob(jobId: string): JobRecord | null {
  pausedJobIds.add(jobId);
  return updateJob(jobId, {
    status: 'paused',
    resumable: true,
    errorMessage: 'Призупинено користувачем або через квоту; готове до відновлення.',
  });
}

export function markJobResumed(jobId: string): JobRecord | null {
  cancelledJobIds.delete(jobId);
  pausedJobIds.delete(jobId);
  const existing = getJobById(jobId);
  if (!existing) return null;
  if (existing.status === 'completed' || existing.status === 'cancelled') {
    throw new Error(`Завдання ${jobId} вже у фінальному стані (${existing.status}) і не може бути перезапущене.`);
  }
  if (existing.status === 'processing' || existing.status === 'running') {
    throw new Error(`Завдання ${jobId} вже виконується (дублювання заблоковано).`);
  }
  return updateJob(jobId, {
    status: 'processing',
    attempts: (existing.attempts || 1) + 1,
    lastAttemptAt: new Date().toISOString(),
    errorMessage: undefined,
    failureReason: undefined,
    errorCategory: undefined,
  });
}

export function isJobCancelled(jobId: string): boolean {
  return cancelledJobIds.has(jobId);
}

export function isJobPausedOrCancelled(jobId: string): boolean {
  return cancelledJobIds.has(jobId) || pausedJobIds.has(jobId);
}

export type DetailedErrorCategory =
  | 'network'
  | 'dns_tls'
  | 'authentication'
  | 'provider_unavailable'
  | 'model_unavailable'
  | 'unsupported_capability'
  | 'quota_rate_limit'
  | 'invalid_request'
  | 'unexpected_content_type'
  | 'malformed_response'
  | 'decoding_error'
  | 'storage_error'
  | 'timeout'
  | 'internal';

export function classifyDetailedErrorCategory(err: unknown): DetailedErrorCategory {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (msg.includes('unexpected_content_type') || msg.includes('не-json') || msg.includes('html')) {
    return 'unexpected_content_type';
  }
  if (
    msg.includes('некоректний json') ||
    msg.includes('некоректна json') ||
    msg.includes('malformed') ||
    msg.includes('порожню відповідь') ||
    msg.includes('did not match the expected pattern')
  ) {
    return 'malformed_response';
  }
  if (msg.includes('decoding_error') || msg.includes('empty_buffer') || msg.includes('ffprobe') || msg.includes('wav') || msg.includes('png')) {
    return 'decoding_error';
  }
  if (msg.includes('429') || msg.includes('quota') || msg.includes('rate limit') || msg.includes('resource_exhausted') || msg.includes('cooldown')) {
    return 'quota_rate_limit';
  }
  if (msg.includes('401') || msg.includes('403') || msg.includes('api_key') || msg.includes('api key') || msg.includes('oauth') || msg.includes('unauthorized') || msg.includes('forbidden')) {
    return 'authentication';
  }
  if (msg.includes('404') || msg.includes('model') && (msg.includes('not found') || msg.includes('не знайдено') || msg.includes('заборонена'))) {
    return 'model_unavailable';
  }
  if (msg.includes('несумісна мова') || msg.includes('unsupported') || msg.includes('не підтримує')) {
    return 'unsupported_capability';
  }
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('aborterror') || msg.includes('таймаут')) {
    return 'timeout';
  }
  if (msg.includes('enotfound') || msg.includes('dns') || msg.includes('cert') || msg.includes('tls') || msg.includes('ssl')) {
    return 'dns_tls';
  }
  if (msg.includes('econnrefused') || msg.includes('econnreset') || msg.includes('fetch failed') || msg.includes('network')) {
    return 'network';
  }
  if (msg.includes('offline') || msg.includes('офлайн') || msg.includes('недоступ') || msg.includes('unavailable') || msg.includes('blocked')) {
    return 'provider_unavailable';
  }
  if (msg.includes('enoent') || msg.includes('eacces') || msg.includes('disk') || msg.includes('storage')) {
    return 'storage_error';
  }
  if (msg.includes('400') || msg.includes('422') || msg.includes('invalid') || msg.includes('required') || msg.includes('порожнім') || msg.includes('empty')) {
    return 'invalid_request';
  }
  return 'internal';
}

export function classifyErrorCategory(err: unknown): ErrorCategory {
  const detailed = classifyDetailedErrorCategory(err);
  if (detailed === 'decoding_error') return 'media';
  if (detailed === 'storage_error') return 'storage';
  if (detailed === 'invalid_request') return 'user';
  if (
    detailed === 'quota_rate_limit' ||
    detailed === 'provider_unavailable' ||
    detailed === 'model_unavailable' ||
    detailed === 'unsupported_capability' ||
    detailed === 'network' ||
    detailed === 'dns_tls' ||
    detailed === 'timeout' ||
    detailed === 'unexpected_content_type' ||
    detailed === 'malformed_response'
  ) {
    return 'provider';
  }
  if (detailed === 'authentication') return 'api';

  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (msg.includes('ffmpeg') || msg.includes('video')) return 'media';
  if (msg.includes('dependency') || msg.includes('workflow') || msg.includes('skip')) return 'workflow';
  return 'internal';
}
