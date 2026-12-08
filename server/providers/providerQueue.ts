import {
  computeControlledBackoffMs,
  isProviderInCooldown,
  parseProviderQuotaError,
} from '../../src/shared/quotaRetry';

export interface ProviderRuntimeState {
  providerId: string;
  modelId?: string;
  cooldownUntil?: string;
  lastError?: string;
  lastCheckedAt?: string;
  lastSuccessfulTestAt?: string;
  lastHttpStatus?: number;
  consecutive429s: number;
  activeCount: number;
  queuedCount: number;
}

const providerQueues = new Map<string, Promise<unknown>>();
const providerStates = new Map<string, ProviderRuntimeState>();

export function getModelRuntimeKey(providerId: string, modelId?: string): string {
  return modelId ? `${providerId}:${modelId}` : providerId;
}

function getOrCreateState(key: string, providerId = key, modelId?: string): ProviderRuntimeState {
  const existing = providerStates.get(key);
  if (existing) return existing;
  const fresh: ProviderRuntimeState = {
    providerId,
    modelId,
    consecutive429s: 0,
    activeCount: 0,
    queuedCount: 0,
  };
  providerStates.set(key, fresh);
  return fresh;
}

export function resetProviderRuntimeStatesForTests(): void {
  providerQueues.clear();
  providerStates.clear();
}

export function getProviderRuntimeStates(): Record<string, ProviderRuntimeState> {
  const out: Record<string, ProviderRuntimeState> = {};
  for (const [key, state] of providerStates.entries()) {
    out[key] = { ...state };
  }
  return out;
}

export function recordProviderTestOutcome(params: {
  providerId: string;
  modelId?: string;
  ok: boolean;
  error?: string;
  httpStatus?: number;
  cooldownUntil?: string;
}): void {
  const now = new Date().toISOString();
  const providerState = getOrCreateState(params.providerId, params.providerId);
  providerState.lastCheckedAt = now;
  providerState.lastHttpStatus = params.httpStatus;

  if (params.modelId) {
    const modelKey = getModelRuntimeKey(params.providerId, params.modelId);
    const modelState = getOrCreateState(modelKey, params.providerId, params.modelId);
    modelState.lastCheckedAt = now;
    modelState.lastHttpStatus = params.httpStatus;
    if (params.ok) {
      modelState.lastSuccessfulTestAt = now;
      modelState.lastError = undefined;
      modelState.cooldownUntil = undefined;
      modelState.consecutive429s = 0;
    } else {
      modelState.lastError = params.error;
      if (params.cooldownUntil) {
        modelState.cooldownUntil = params.cooldownUntil;
      }
      if (params.httpStatus === 429) {
        modelState.consecutive429s += 1;
      }
    }
  }

  if (params.ok) {
    providerState.lastSuccessfulTestAt = now;
    providerState.lastError = undefined;
    providerState.cooldownUntil = undefined;
    providerState.consecutive429s = 0;
  } else {
    providerState.lastError = params.error;
    // Only propagate provider-wide cooldown if no specific modelId was isolated
    if (!params.modelId && params.cooldownUntil) {
      providerState.cooldownUntil = params.cooldownUntil;
    }
  }
}

export function clearProviderCooldown(providerId: string, modelId?: string): void {
  const keys = modelId ? [getModelRuntimeKey(providerId, modelId)] : [providerId];
  for (const key of keys) {
    const state = getOrCreateState(key, providerId, modelId);
    state.cooldownUntil = undefined;
    state.consecutive429s = 0;
    state.lastError = undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface QuotaExecutionResult<T> {
  value: T;
  retryCount: number;
}

/**
 * Serializes calls per provider/model (FIFO queue), prevents concurrent rate-limit storms,
 * respects HTTP 429 / RetryInfo cooldowns per model, and runs bounded retries without flooding.
 */
export async function runWithProviderQuotaRetry<T>(params: {
  providerId: string;
  modelId?: string;
  maxRetries?: number;
  maxWaitInsideRequestMs?: number;
  fn: () => Promise<T>;
}): Promise<QuotaExecutionResult<T>> {
  const {
    providerId,
    modelId,
    maxRetries = 1,
    maxWaitInsideRequestMs = 8_000,
    fn,
  } = params;

  const queueKey = getModelRuntimeKey(providerId, modelId);
  const state = getOrCreateState(queueKey, providerId, modelId);
  const providerAggregate = modelId ? getOrCreateState(providerId, providerId) : null;

  if (isProviderInCooldown(state.cooldownUntil)) {
    const untilMs = Date.parse(state.cooldownUntil!);
    const remainSec = Math.max(1, Math.ceil((untilMs - Date.now()) / 1000));
    throw new Error(
      `HTTP 429 RESOURCE_EXHAUSTED: Модель/провайдер "${modelId || providerId}" перебуває у cooldown після ліміту квоти. Повторіть через ${remainSec} сек. (${state.cooldownUntil}).`
    );
  }

  state.queuedCount += 1;
  const priorTail = providerQueues.get(queueKey) || Promise.resolve();

  let releaseCurrent!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = priorTail.catch(() => undefined).then(() => currentGate);
  providerQueues.set(queueKey, chained);

  try {
    await priorTail.catch(() => undefined);
    state.queuedCount = Math.max(0, state.queuedCount - 1);
    state.activeCount += 1;

    if (isProviderInCooldown(state.cooldownUntil)) {
      const remainSec = Math.max(1, Math.ceil((Date.parse(state.cooldownUntil!) - Date.now()) / 1000));
      throw new Error(
        `HTTP 429 RESOURCE_EXHAUSTED: Модель/провайдер "${modelId || providerId}" у cooldown ще ${remainSec} сек.`
      );
    }

    let retryCount = 0;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const value = await fn();
        const now = new Date().toISOString();
        state.consecutive429s = 0;
        state.cooldownUntil = undefined;
        state.lastError = undefined;
        state.lastCheckedAt = now;
        state.lastSuccessfulTestAt = now;
        state.lastHttpStatus = 200;
        if (providerAggregate) {
          providerAggregate.lastCheckedAt = now;
          providerAggregate.lastHttpStatus = 200;
          providerAggregate.lastError = undefined;
        }
        return { value, retryCount };
      } catch (err) {
        const parsed = parseProviderQuotaError(err);
        const now = new Date().toISOString();
        state.lastCheckedAt = now;
        state.lastError = parsed.humanMessage;
        if (providerAggregate) {
          providerAggregate.lastCheckedAt = now;
          providerAggregate.lastError = parsed.humanMessage;
        }

        if (parsed.isRateLimit) {
          state.consecutive429s += 1;
          state.lastHttpStatus = 429;
          const cooldownMs = computeControlledBackoffMs({
            attempt: state.consecutive429s,
            baseDelayMs: 15_000,
            maxDelayMs: 120_000,
            serverSuggestedDelayMs: parsed.retryAfterMs,
          });
          state.cooldownUntil = new Date(Date.now() + cooldownMs).toISOString();
          if (providerAggregate) {
            providerAggregate.lastHttpStatus = 429;
          }
          const enriched = new Error(
            `HTTP 429 RESOURCE_EXHAUSTED: ${parsed.humanMessage} (cooldown: ${Math.ceil(cooldownMs / 1000)}s)`
          );

          if (attempt >= maxRetries || cooldownMs > maxWaitInsideRequestMs) {
            throw enriched;
          }
          retryCount += 1;
          await sleep(cooldownMs);
          continue;
        }

        if (parsed.isNonRetryableConfigOrAuth) {
          state.lastHttpStatus = 401;
          if (providerAggregate) {
            providerAggregate.lastHttpStatus = 401;
          }
        }

        if (parsed.isTransientUnavailable && attempt < maxRetries && !parsed.isNonRetryableConfigOrAuth) {
          const waitMs = computeControlledBackoffMs({
            attempt: attempt + 1,
            baseDelayMs: 1200,
            maxDelayMs: maxWaitInsideRequestMs,
            serverSuggestedDelayMs: parsed.retryAfterMs,
          });
          retryCount += 1;
          await sleep(waitMs);
          continue;
        }

        throw err;
      }
    }

    throw new Error(`Провайдер "${modelId || providerId}" не відповів після повторних спроб.`);
  } finally {
    state.activeCount = Math.max(0, state.activeCount - 1);
    releaseCurrent();
  }
}
