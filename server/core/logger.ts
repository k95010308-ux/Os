import crypto from 'node:crypto';
import { ErrorCategory, LogEntry } from '../../src/shared/contracts';
import { loadDb, saveDb } from './storage';

const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._\-+/=]{12,}/gi,
  /ya29\.[0-9A-Za-z_-]{16,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
];

const SENSITIVE_KEY_RE = /^(api[-_]?key|gemini[-_]?api[-_]?key|access[-_]?token|refresh[-_]?token|oauth[-_]?token|authorization|secret|password|client[-_]?secret|private[-_]?key)$/i;

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) =>
      match.toLowerCase().startsWith('bearer ') ? 'Bearer [REDACTED]' : '[REDACTED_SECRET]'
    );
  }
  out = out.replace(
    /((?:GEMINI_API_KEY|API_KEY|ACCESS_TOKEN|AUTHORIZATION|CLIENT_SECRET)\s*[:=]\s*)([^\s,;'"`]+)/gi,
    '$1[REDACTED]'
  );
  return out;
}

export function sanitizePayloadForStorage<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactSecrets(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayloadForStorage(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizePayloadForStorage(v);
      }
    }
    return out as T;
  }
  return value;
}

export function logPlatformEvent(params: {
  level: 'info' | 'warn' | 'error';
  moduleId: string;
  component: string;
  message: string;
  taskId?: string;
  category?: ErrorCategory;
  recoverable?: boolean;
  affectedModules?: string[];
}): LogEntry {
  const entry: LogEntry = {
    id: `log_${crypto.randomUUID().slice(0, 10)}`,
    timestamp: new Date().toISOString(),
    level: params.level,
    moduleId: params.moduleId,
    component: params.component,
    taskId: params.taskId,
    category: params.category,
    message: redactSecrets(params.message),
    recoverable: params.recoverable ?? true,
    affectedModules: params.affectedModules ?? [],
  };

  const db = loadDb();
  db.logs.unshift(entry);
  if (db.logs.length > 300) {
    db.logs = db.logs.slice(0, 300);
  }
  saveDb(db);
  return entry;
}
