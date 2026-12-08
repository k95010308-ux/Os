import fs from 'node:fs';
import { SystemAuditListItem, SystemAuditReport } from '../../src/shared/contracts';
import { getAuditsPath, getDataRoot } from './storage';

const MAX_STORED_REPORTS = 30;

interface AuditStoreFile {
  reports: SystemAuditReport[];
}

function ensureDataDir(): void {
  getDataRoot();
}

let cachedReports: SystemAuditReport[] | null = null;

export function resetAuditStoreCache(): void {
  cachedReports = null;
}

export function loadAuditReports(): SystemAuditReport[] {
  ensureDataDir();
  if (cachedReports) return cachedReports;

  const auditsPath = getAuditsPath();
  if (!fs.existsSync(auditsPath)) {
    cachedReports = [];
    return cachedReports;
  }

  try {
    const raw = fs.readFileSync(auditsPath, 'utf-8');
    const parsed = JSON.parse(raw) as AuditStoreFile;
    const list = Array.isArray(parsed?.reports) ? parsed.reports : [];
    let reconciled = false;
    const now = new Date().toISOString();

    cachedReports = list.map((rep) => {
      if (rep.status === 'running') {
        reconciled = true;
        return {
          ...rep,
          status: 'failed' as const,
          completedAt: now,
          currentStep: 'Перервано перезапуском сервера',
          failureReason: 'Виконання системного аудиту перервано перезапуском сервера.',
        };
      }
      return rep;
    });

    if (reconciled) {
      persistAuditReports(cachedReports);
    }
    return cachedReports;
  } catch {
    const auditsPath = getAuditsPath();
    const backupPath = `${auditsPath}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(auditsPath, backupPath);
    } catch {
      // Ignore backup error on unreadable file
    }
    cachedReports = [];
    return cachedReports;
  }
}

export function persistAuditReports(reports: SystemAuditReport[]): void {
  ensureDataDir();
  const auditsPath = getAuditsPath();
  const trimmed = reports.slice(0, MAX_STORED_REPORTS);
  cachedReports = trimmed;
  const tmpPath = `${auditsPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify({ reports: trimmed }, null, 2), 'utf-8');
  fs.renameSync(tmpPath, auditsPath);
}

export function saveOrUpdateAuditReport(report: SystemAuditReport): void {
  const reports = loadAuditReports();
  const idx = reports.findIndex((r) => r.id === report.id);
  if (idx === -1) {
    persistAuditReports([report, ...reports]);
  } else {
    const next = [...reports];
    next[idx] = report;
    persistAuditReports(next);
  }
}

export function getAuditReportById(id: string): SystemAuditReport | undefined {
  return loadAuditReports().find((r) => r.id === id);
}

export function listAuditReportSummaries(): SystemAuditListItem[] {
  return loadAuditReports().map((r) => ({
    id: r.id,
    status: r.status,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    progress: r.progress,
    currentStep: r.currentStep,
    summary: r.summary,
    checkedCount: r.checkedComponents.length,
    uncheckedCount: r.uncheckedComponents.length,
  }));
}
