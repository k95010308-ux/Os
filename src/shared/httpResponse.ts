export type HttpParseErrorCategory = 'unexpected_content_type' | 'empty_response' | 'malformed_json';

export interface SafeJsonResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  contentType: string;
  data: T | null;
  rawText: string;
  errorCategory?: HttpParseErrorCategory;
  parseError?: string;
}

/**
 * Safely reads a Fetch Response body as text first, validates Content-Type,
 * and parses JSON when present. Prevents silent HTML-instead-of-JSON crashes
 * when a proxy or SPA fallback returns HTML/empty bodies.
 */
export async function readJsonResponseSafely<T = Record<string, unknown>>(
  res: Response
): Promise<SafeJsonResult<T>> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  const trimmed = rawText.trim();

  if (!trimmed) {
    return {
      ok: res.ok,
      status: res.status,
      contentType,
      data: null,
      rawText,
      errorCategory: 'empty_response',
      parseError: `Сервер повернув порожню відповідь (HTTP ${res.status}).`,
    };
  }

  const looksHtml = contentType.includes('text/html') || /^<!doctype|^<html/i.test(trimmed);
  if (looksHtml) {
    return {
      ok: false,
      status: res.status,
      contentType,
      data: null,
      rawText,
      errorCategory: 'unexpected_content_type',
      parseError: `Сервер або проксі повернув HTML замість JSON (HTTP ${res.status}). Спробуйте ще раз або перевірте статус сервера.`,
    };
  }

  try {
    const data = JSON.parse(trimmed) as T;
    return {
      ok: res.ok,
      status: res.status,
      contentType,
      data,
      rawText,
    };
  } catch (err) {
    const nonJsonHeader =
      Boolean(contentType) && !contentType.includes('application/json') && !contentType.includes('+json');
    const errorCategory: HttpParseErrorCategory = nonJsonHeader ? 'unexpected_content_type' : 'malformed_json';
    const parseError = nonJsonHeader
      ? `Очікувався JSON, але отримано "${contentType}" (HTTP ${res.status}).`
      : `Некоректна JSON-відповідь сервера (HTTP ${res.status}): ${err instanceof Error ? err.message : String(err)}`;
    return {
      ok: false,
      status: res.status,
      contentType,
      data: null,
      rawText,
      errorCategory,
      parseError,
    };
  }
}

export function extractErrorMessageFromSafeJson(
  parsed: SafeJsonResult<{ error?: string; retryAfterSec?: number }>,
  fallbackMessage: string
): string {
  const baseMsg = parsed.data?.error || parsed.parseError || fallbackMessage;
  if (parsed.status === 429 && parsed.data?.retryAfterSec) {
    return `${baseMsg} (${parsed.data.retryAfterSec}s)`;
  }
  return baseMsg;
}
