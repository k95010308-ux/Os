export interface ParsedQuotaError {
  statusCode?: number;
  isRateLimit: boolean;
  isTransientUnavailable: boolean;
  isNonRetryableConfigOrAuth: boolean;
  retryAfterMs: number;
  retryAfterSec: number;
  humanMessage: string;
  rawMessage: string;
}

export interface BackoffOptions {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  serverSuggestedDelayMs?: number;
}

export function extractRetryDelayMsFromMessage(message: string): number | undefined {
  if (!message) return undefined;

  // Google Gemini RetryInfo JSON / text pattern: "retryDelay": "34s" or retryDelay: "28s"
  const retryDelayJson = message.match(/"?retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s"?/i);
  if (retryDelayJson) {
    return Math.ceil(Number(retryDelayJson[1]) * 1000);
  }

  // Natural text pattern: "Please retry in 34.482099015s" or "retry in 18s"
  const retryInSec = message.match(/retry\s+in\s+(\d+(?:\.\d+)?)\s*s/i);
  if (retryInSec) {
    return Math.ceil(Number(retryInSec[1]) * 1000);
  }

  // HTTP header / text pattern: "Retry-After: 45"
  const retryAfterHdr = message.match(/retry-after\s*[:=]\s*(\d+)/i);
  if (retryAfterHdr) {
    return Math.ceil(Number(retryAfterHdr[1]) * 1000);
  }

  return undefined;
}

export function parseProviderQuotaError(error: unknown, explicitRetryAfterHeader?: string | null): ParsedQuotaError {
  const rawMessage = error instanceof Error ? error.message : String(error || 'Unknown provider error');
  const lower = rawMessage.toLowerCase();

  let statusCode: number | undefined;
  const statusMatch =
    rawMessage.match(/\b(400|401|403|404|408|409|422|429|500|502|503|504)\b/) ||
    rawMessage.match(/"code"\s*:\s*(\d{3})/);
  if (statusMatch) {
    statusCode = Number(statusMatch[1]);
  }

  const isRateLimit =
    statusCode === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('exceeded your current quota') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota');

  const isTransientUnavailable =
    !isRateLimit &&
    (statusCode === 503 ||
      statusCode === 502 ||
      statusCode === 504 ||
      statusCode === 408 ||
      lower.includes('high demand') ||
      lower.includes('service unavailable') ||
      lower.includes('econnreset') ||
      lower.includes('etimedout') ||
      lower.includes('temporarily unavailable'));

  const isNonRetryableConfigOrAuth =
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403 ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated') ||
    lower.includes('invalid_argument') ||
    lower.includes('paid_tier_blocked');

  let suggestedMs = explicitRetryAfterHeader ? Number(explicitRetryAfterHeader) * 1000 : undefined;
  if (!suggestedMs || !Number.isFinite(suggestedMs) || suggestedMs <= 0) {
    suggestedMs = extractRetryDelayMsFromMessage(rawMessage);
  }

  const retryAfterMs =
    suggestedMs && suggestedMs > 0
      ? Math.min(Math.max(suggestedMs, 1000), 120_000)
      : isRateLimit
        ? 15_000
        : isTransientUnavailable
          ? 3_000
          : 0;
  const retryAfterSec = Math.ceil(retryAfterMs / 1000);

  let humanMessage = rawMessage;
  if (isRateLimit) {
    humanMessage = `Вичерпано квоту провайдера (HTTP 429 / RESOURCE_EXHAUSTED). Повторити спробу безпечно через ${retryAfterSec} сек.`;
  } else if (isTransientUnavailable) {
    humanMessage = `Тимчасова недоступність сервісу провайдера (HTTP ${statusCode || 503}). Можливий контрольований повтор через ${retryAfterSec} сек.`;
  } else if (isNonRetryableConfigOrAuth) {
    humanMessage = `Помилка авторизації або конфігурації провайдера (HTTP ${statusCode || 400}): повтор без зміни налаштувань не допоможе.`;
  }

  return {
    statusCode,
    isRateLimit,
    isTransientUnavailable,
    isNonRetryableConfigOrAuth,
    retryAfterMs,
    retryAfterSec,
    humanMessage,
    rawMessage,
  };
}

export function computeControlledBackoffMs(options: BackoffOptions): number {
  const {
    attempt,
    baseDelayMs = 1500,
    maxDelayMs = 60_000,
    jitterRatio = 0.15,
    serverSuggestedDelayMs,
  } = options;

  const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)));
  const baseline = serverSuggestedDelayMs && serverSuggestedDelayMs > 0 ? Math.max(expDelay, serverSuggestedDelayMs) : expDelay;
  const clamped = Math.min(maxDelayMs, baseline);
  const jitter = Math.round(clamped * jitterRatio * 0.5);
  return clamped + jitter;
}

export function isProviderInCooldown(cooldownUntilIso?: string, nowMs: number = Date.now()): boolean {
  if (!cooldownUntilIso) return false;
  const until = Date.parse(cooldownUntilIso);
  return Number.isFinite(until) && until > nowMs;
}
