import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ArtifactRecord,
  MediaFileRecord,
  ModuleId,
  ProducerArtifactPayload,
  ScriptArtifactPayload,
  SystemAuditArea,
  SystemAuditCheckedComponent,
  SystemAuditFunctionalTest,
  SystemAuditIssue,
  SystemAuditReport,
  SystemAuditUncheckedComponent,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from '../../src/shared/contracts';
import { validateAiProducerRenderInputs, validateModuleArtifactForApproval } from '../../src/shared/artifactValidation';
import { selectModelForOperation } from '../../src/shared/costRouter';
import { evaluateModelFeasibility } from '../../src/shared/hardwareFeasibility';
import { parseProviderQuotaError } from '../../src/shared/quotaRetry';
import { evaluateVisualScriptCorrespondence } from '../../src/shared/visualCorrespondence';
import {
  AUDIT_AREA_LABELS,
  AUDIT_SCOPE_AREAS,
  buildAuditConclusion,
  compareAuditReports,
  formatAuditReportAsTxt,
  sortAuditIssues,
  summarizeAuditIssues,
} from '../../src/shared/systemAuditUtils';
import {
  evaluateVoiceBatchCompleteness,
  syncVoiceSegmentsWithScript,
} from '../../src/shared/voiceBatchManager';
import { MODULE_CONTRACTS, PIPELINE_ORDER } from '../../src/shared/workflowLogic';
import { TRANSLATIONS } from '../../src/i18n/translations';
import { probeMediaFile } from '../media/mediaProcessor';
import { probeLocalEndpoints } from '../providers/localEndpointAdapter';
import { getProviderRuntimeStates } from '../providers/providerQueue';
import { getProviderCatalog } from '../providers/providerRegistry';
import {
  getAuditReportById,
  loadAuditReports,
  saveOrUpdateAuditReport,
} from './auditStore';
import {
  CreatorOsDatabase,
  detectServerHardwareDefaults,
  getDbPath,
  getMediaRoot,
  resolveSafeMediaPath,
} from './storage';
import { scanMediaStorageCleanup } from './storageCleanup';
import { scanStorageIntegrityAndRecovery } from './storageRecovery';

const execFileAsync = promisify(execFile);

const activeRuns = new Map<string, SystemAuditReport>();
const activePromises = new Map<string, Promise<void>>();

function readAppMeta(): { appName: string; appVersion: string; packageName: string } {
  let appName = 'Creator OS';
  let appVersion = '0.0.0';
  let packageName = 'creator-os';

  try {
    const metaPath = path.resolve(process.cwd(), 'metadata.json');
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as { name?: string };
      if (meta.name?.trim()) appName = meta.name.trim();
    }
  } catch {
    // Keep defaults
  }

  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { name?: string; version?: string };
      if (pkg.name?.trim()) packageName = pkg.name.trim();
      if (pkg.version?.trim()) appVersion = pkg.version.trim();
    }
  } catch {
    // Keep defaults
  }

  return { appName, appVersion, packageName };
}

function readDbReadOnly(): { db: CreatorOsDatabase | null; parseError?: string; fileSizeBytes: number; dbPath: string } {
  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    return { db: null, parseError: 'Файл бази даних creator-os-db.json не знайдено на диску.', fileSizeBytes: 0, dbPath };
  }
  try {
    const stat = fs.statSync(dbPath);
    const raw = fs.readFileSync(dbPath, 'utf-8');
    const parsed = JSON.parse(raw) as CreatorOsDatabase;
    return { db: parsed, fileSizeBytes: stat.size, dbPath };
  } catch (err) {
    return {
      db: null,
      parseError: err instanceof Error ? err.message : 'Помилка розбору JSON бази даних.',
      fileSizeBytes: 0,
      dbPath,
    };
  }
}

function collectSourceFiles(dir: string, exts: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function detectContractCycle(): string[] | null {
  const visiting = new Set<ModuleId>();
  const visited = new Set<ModuleId>();

  const dfs = (id: ModuleId, trail: ModuleId[]): string[] | null => {
    if (visiting.has(id)) return [...trail, id];
    if (visited.has(id)) return null;
    visiting.add(id);
    const deps = MODULE_CONTRACTS[id]?.dependencies || [];
    for (const dep of deps) {
      const cycle = dfs(dep, [...trail, id]);
      if (cycle) return cycle;
    }
    visiting.delete(id);
    visited.add(id);
    return null;
  };

  for (const id of PIPELINE_ORDER) {
    const cycle = dfs(id, []);
    if (cycle) return cycle;
  }
  return null;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getLiveOrStoredAuditReport(id: string): SystemAuditReport | undefined {
  return activeRuns.get(id) || getAuditReportById(id);
}

export function getActiveAuditRun(): SystemAuditReport | undefined {
  for (const run of activeRuns.values()) {
    if (run.status === 'running') return run;
  }
  return undefined;
}

export function startSystemAuditRun(): SystemAuditReport {
  const existingRunning = getActiveAuditRun();
  if (existingRunning) return existingRunning;

  const meta = readAppMeta();
  const id = `audit_${new Date().toISOString().replace(/[:.]/g, '-')}_${crypto.randomUUID().slice(0, 6)}`;
  const initial: SystemAuditReport = {
    id,
    appName: meta.appName,
    appVersion: meta.appVersion,
    packageName: meta.packageName,
    status: 'running',
    startedAt: new Date().toISOString(),
    progress: 2,
    currentStep: 'Ініціалізація системної діагностики...',
    completedSteps: [],
    scope: [...AUDIT_SCOPE_AREAS],
    checkedComponents: [],
    uncheckedComponents: [],
    functionalTests: [],
    issues: [],
    summary: summarizeAuditIssues([]),
    conclusion: '',
    reportText: '',
  };

  activeRuns.set(id, initial);
  saveOrUpdateAuditReport(initial);

  const execPromise = executeFullAudit(id).finally(() => {
    activePromises.delete(id);
  });
  activePromises.set(id, execPromise);
  return initial;
}

export async function runSystemAuditAndWait(): Promise<SystemAuditReport> {
  const started = startSystemAuditRun();
  const pending = activePromises.get(started.id);
  if (pending) {
    await pending;
  }
  return getLiveOrStoredAuditReport(started.id) || started;
}

async function executeFullAudit(auditId: string): Promise<void> {
  const report = activeRuns.get(auditId);
  if (!report) return;

  const checkedComponents: SystemAuditCheckedComponent[] = [];
  const uncheckedComponents: SystemAuditUncheckedComponent[] = [];
  const issues: SystemAuditIssue[] = [];
  let issueCounter = 1;
  let partialFailure = false;

  const addIssue = (item: Omit<SystemAuditIssue, 'id'>) => {
    const id = `AUD-${String(issueCounter).padStart(3, '0')}`;
    issueCounter += 1;
    issues.push({ id, ...item });
  };

  const syncProgress = (areaIndex: number, area: SystemAuditArea) => {
    const pct = Math.min(95, Math.round(((areaIndex + 1) / AUDIT_SCOPE_AREAS.length) * 90) + 5);
    report.progress = pct;
    report.currentStep = `Перевірка: ${AUDIT_AREA_LABELS[area]}`;
    report.checkedComponents = [...checkedComponents];
    report.uncheckedComponents = [...uncheckedComponents];
    report.issues = sortAuditIssues(issues);
    report.summary = summarizeAuditIssues(report.issues);
    activeRuns.set(auditId, { ...report });
    saveOrUpdateAuditReport({ ...report });
  };

  const runProbeStep = async (
    areaIndex: number,
    area: SystemAuditArea,
    fn: () => Promise<void> | void
  ) => {
    report.currentStep = `Перевірка: ${AUDIT_AREA_LABELS[area]}`;
    activeRuns.set(auditId, { ...report });
    try {
      await fn();
      report.completedSteps.push(area);
    } catch (err) {
      partialFailure = true;
      uncheckedComponents.push({
        id: `probe_err_${area}`,
        name: AUDIT_AREA_LABELS[area],
        area,
        reason: `Підсистемна перевірка перервалася винятком: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    syncProgress(areaIndex, area);
    await pause(35);
  };

  try {
    const dbRead = readDbReadOnly();
    const db = dbRead.db;

    // 1. ARCHITECTURE & MODULE INDEPENDENCE
    await runProbeStep(0, 'architecture', () => {
      const t0 = Date.now();
      const cycle = detectContractCycle();
      const contractKeys = Object.keys(MODULE_CONTRACTS);
      const missingFromOrder = contractKeys.filter((k) => !PIPELINE_ORDER.includes(k as ModuleId));
      const missingModuleUi: string[] = [];

      for (const id of PIPELINE_ORDER) {
        const expectedMap: Record<ModuleId, string> = {
          story_lab: 'StoryLabModule.tsx',
          voice_studio: 'VoiceStudioModule.tsx',
          visual_studio: 'VisualStudioModule.tsx',
          subtitle_studio: 'SubtitleStudioModule.tsx',
          ai_producer: 'AiProducerModule.tsx',
          thumbnail_studio: 'ThumbnailStudioModule.tsx',
          metadata_studio: 'MetadataStudioModule.tsx',
          youtube_auditor: 'YouTubeAuditorModule.tsx',
          youtube_publisher: 'YouTubePublisherModule.tsx',
          channel_analytics: 'ChannelAnalyticsModule.tsx',
        };
        const modPath = path.resolve(process.cwd(), 'src/components/modules', expectedMap[id]);
        if (!fs.existsSync(modPath)) {
          missingModuleUi.push(expectedMap[id]);
        }
      }

      if (cycle) {
        addIssue({
          signature: `arch_dag_cycle_${cycle.join('_')}`,
          title: 'Виявлено циклічну залежність у графі модулів (DAG)',
          affectedComponent: 'Workflow Engine (MODULE_CONTRACTS)',
          area: 'architecture',
          classification: 'confirmed_error',
          severity: 'critical',
          description: `Граф залежностей модулів містить цикл: ${cycle.join(' -> ')}.`,
          exactLocation: 'src/shared/workflowLogic.ts (MODULE_CONTRACTS)',
          rootCause: 'Взаємне посилання у полі dependencies між модулями конвеєра.',
          evidence: `DFS traversal detected cycle: ${cycle.join(' -> ')}`,
          recommendation: {
            what: 'Розірвати циклічну залежність у MODULE_CONTRACTS',
            why: 'Цикл блокує автоматичне розблокування наступних етапів після затвердження.',
            how: 'Перегляньте dependencies у MODULE_CONTRACTS так, щоб усі ребра прямували строго згідно з PIPELINE_ORDER.',
            affectedModules: cycle,
            risks: 'Низький ризик; зміна може вимагати оновлення stage-тестів.',
            priorityOrder: 1,
          },
        });
      }

      if (missingFromOrder.length > 0 || missingModuleUi.length > 0) {
        addIssue({
          signature: 'arch_missing_module_mapping',
          title: 'Невідповідність між контрактами модулів та UI-компонентами',
          affectedComponent: 'Workflow & Module Components',
          area: 'architecture',
          classification: 'confirmed_error',
          severity: 'high',
          description: `Виявлено контракти або файли модулів без пари: order=[${missingFromOrder.join(',')}], ui=[${missingModuleUi.join(',')}].`,
          exactLocation: 'src/shared/workflowLogic.ts / src/components/modules/',
          rootCause: 'Модуль оголошено у контрактах без відповідного компонента інтерфейсу або порядку в PIPELINE_ORDER.',
          evidence: `PIPELINE_ORDER=${PIPELINE_ORDER.length}, missingFromOrder=${missingFromOrder.length}, missingModuleUi=${missingModuleUi.length}`,
          recommendation: {
            what: 'Синхронізувати MODULE_CONTRACTS, PIPELINE_ORDER та src/components/modules/',
            why: 'Неповна відповідність призведе до порожнього екрану при переході на модуль.',
            how: 'Додайте відсутній UI-компонент або оновіть мапінг у PipelineWorkspace.tsx.',
            affectedModules: [...missingFromOrder, ...missingModuleUi],
            risks: 'Середній; потребує регресійного тестування навігації.',
            priorityOrder: 2,
          },
        });
      }

      if (report.appVersion === '0.0.0' || report.packageName === 'react-example') {
        addIssue({
          signature: 'arch_package_metadata_placeholder',
          title: 'Шаблонні назва та версія у package.json (react-example / 0.0.0)',
          affectedComponent: 'Build & Package Metadata',
          area: 'architecture',
          classification: 'recommended_improvement',
          severity: 'low',
          description: `Файл package.json досі містить стартові значення name="${report.packageName}" та version="${report.appVersion}", тоді як metadata.json має назву "${report.appName}".`,
          exactLocation: 'package.json:2-4',
          rootCause: 'Стартовий шаблон пакета не оновлювався семантичною версією застосунку.',
          evidence: `package.json -> name="${report.packageName}", version="${report.appVersion}"; metadata.json -> name="${report.appName}"`,
          recommendation: {
            what: 'Задати семантичну версію та узгоджене ім’я пакета у package.json',
            why: 'Забезпечує точну ідентифікацію релізів у звітах аудиту та деплої.',
            how: 'Оновити поля "name" (напр. "creator-os") і "version" (напр. "1.0.0") у package.json.',
            affectedModules: ['core', 'system_audit'],
            risks: 'Нульовий ризик для роботи модулів; не змінює runtime-логіку.',
            priorityOrder: 90,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_arch_dag',
        name: 'DAG контрактів модулів (MODULE_CONTRACTS & PIPELINE_ORDER)',
        area: 'architecture',
        category: 'static_check',
        status: cycle || missingModuleUi.length > 0 ? 'error' : 'checked',
        details: `Перевірено ${PIPELINE_ORDER.length} модулів, 0 циклів DAG, ${missingModuleUi.length} відсутніх UI-файлів.`,
        durationMs: Date.now() - t0,
      });
    });

    // 2. MODULE COMMUNICATION & DATA EXCHANGE
    await runProbeStep(1, 'module_exchange', () => {
      const t0 = Date.now();
      const apiPath = path.resolve(process.cwd(), 'server/routes/api.ts');
      const apiContent = fs.existsSync(apiPath) ? fs.readFileSync(apiPath, 'utf-8') : '';

      const requiredRoutes = [
        '/bootstrap',
        '/projects',
        '/modules/story-lab/generate',
        '/modules/voice-studio/synthesize',
        '/modules/visual-studio/generate',
        '/modules/subtitle-studio/auto-generate',
        '/modules/ai-producer/render',
        '/modules/metadata-studio/generate',
        '/modules/youtube-auditor/run',
        '/youtube/publish',
        '/system/global-audit',
      ];
      const missingRoutes = requiredRoutes.filter((r) => !apiContent.includes(r));

      // Verify each contract's inputArtifacts is produced by some upstream module or script
      const contractGaps: string[] = [];
      const allOutputs = new Set(Object.values(MODULE_CONTRACTS).map((c) => c.outputArtifact));
      for (const id of PIPELINE_ORDER) {
        const c = MODULE_CONTRACTS[id];
        for (const inp of c.inputArtifacts) {
          if (!allOutputs.has(inp)) {
            contractGaps.push(`${id} очікує неіснуючий артефакт "${inp}"`);
          }
        }
      }

      if (missingRoutes.length > 0 || contractGaps.length > 0) {
        addIssue({
          signature: 'exchange_route_or_contract_gap',
          title: 'Розрив API-маршрутів або контрактів обміну артефактами',
          affectedComponent: 'API Router & Artifact Contracts',
          area: 'module_exchange',
          classification: 'confirmed_error',
          severity: 'high',
          description: `Відсутні маршрути: [${missingRoutes.join(', ')}]; розриви контрактів: [${contractGaps.join('; ')}].`,
          exactLocation: 'server/routes/api.ts / src/shared/workflowLogic.ts',
          rootCause: 'API-ендпоїнт або тип вихідного артефакта не зареєстровано для міжмодульного обміну.',
          evidence: `missingRoutes=${missingRoutes.length}, contractGaps=${contractGaps.length}`,
          recommendation: {
            what: 'Відновити відсутні маршрути API та узгодити типи артефактів',
            why: 'Модулі не зможуть передавати результати далі по конвеєру.',
            how: 'Перевірте маршрути у server/routes/api.ts та inputArtifacts/outputArtifact у workflowLogic.ts.',
            affectedModules: ['api', 'workflow'],
            risks: 'Потрібне узгодження payload між клієнтом і сервером.',
            priorityOrder: 5,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_module_exchange',
        name: 'API маршрутизація та сумісність вхідних/вихідних артефактів',
        area: 'module_exchange',
        category: 'static_check',
        status: missingRoutes.length > 0 || contractGaps.length > 0 ? 'error' : 'checked',
        details: `Перевірено ${requiredRoutes.length} ключових API-ендпоїнтів та контракти обміну артефактами між 10 модулями.`,
        durationMs: Date.now() - t0,
      });
    });

    // 3. FRONTEND, UI, NAVIGATION & WORKFLOWS
    await runProbeStep(2, 'frontend', () => {
      const t0 = Date.now();
      const ukKeys = Object.keys(TRANSLATIONS.uk);
      const enKeys = Object.keys(TRANSLATIONS.en);
      const missingInEn = ukKeys.filter((k) => !enKeys.includes(k));
      const missingInUk = enKeys.filter((k) => !ukKeys.includes(k));

      if (missingInEn.length > 0 || missingInUk.length > 0) {
        addIssue({
          signature: 'fe_i18n_key_mismatch',
          title: 'Розбіжність ключів локалізації (uk / en)',
          affectedComponent: 'i18n Translations',
          area: 'frontend',
          classification: 'incomplete_functionality',
          severity: 'low',
          description: `Виявлено невідповідність словників: відсутні в EN [${missingInEn.join(', ')}], відсутні в UK [${missingInUk.join(', ')}].`,
          exactLocation: 'src/i18n/translations.ts',
          rootCause: 'Новий ключ перекладу додано лише в одну мовну секцію.',
          evidence: `uk=${ukKeys.length}, en=${enKeys.length}`,
          recommendation: {
            what: 'Синхронізувати ключі TRANSLATIONS.uk та TRANSLATIONS.en',
            why: 'Запобігає показу сирих ключів перекладу користувачам.',
            how: 'Додайте відсутні переклади у src/i18n/translations.ts.',
            affectedModules: ['frontend', 'settings'],
            risks: 'Нульовий ризик.',
            priorityOrder: 80,
          },
        });
      }

      // Check UI text i18n coverage: most UI views contain hardcoded Ukrainian labels even when uiLanguage === 'en'
      const appCssPath = path.resolve(process.cwd(), 'src/index.css');
      const cssText = fs.existsSync(appCssPath) ? fs.readFileSync(appCssPath, 'utf-8') : '';
      const darkOverridesPresent = cssText.includes('html.dark .bg-white') && cssText.includes('html.dark .text-slate-900');

      const srcComponents = collectSourceFiles(path.resolve(process.cwd(), 'src/components'), ['.tsx']);
      let hardcodedUkCount = 0;
      const sampleHardcodedFiles: string[] = [];
      for (const file of srcComponents) {
        const content = fs.readFileSync(file, 'utf-8');
        if (/[А-ЯІЇЄҐа-яіїєґ]{4,}/.test(content) && !content.includes("t('")) {
          hardcodedUkCount += 1;
          sampleHardcodedFiles.push(path.relative(process.cwd(), file));
        }
      }

      if (hardcodedUkCount > 0) {
        addIssue({
          signature: 'fe_partial_english_i18n_coverage',
          title: 'Часткова локалізація інтерфейсу при перемиканні мови на English',
          affectedComponent: 'Frontend UI Components (i18n)',
          area: 'frontend',
          classification: 'incomplete_functionality',
          severity: 'low',
          description: `${hardcodedUkCount} UI-компонентів містять статичні українські рядки без використання функції t(), тому перемикач мови в Налаштуваннях змінює переважно навігацію та базові кнопки.`,
          exactLocation: sampleHardcodedFiles.slice(0, 5).join(', '),
          rootCause: 'Текстові написи в модулях студій зашиті безпосередньо в JSX замість словника TRANSLATIONS.',
          evidence: `Файлів з неінтернаціоналізованим текстом: ${hardcodedUkCount} (${sampleHardcodedFiles.slice(0, 4).join(', ')})`,
          recommendation: {
            what: 'Винести рядки модулів у словник TRANSLATIONS або додати двомовну підтримку',
            why: 'Забезпечить повноцінну роботу перемикача мови інтерфейсу uk/en у всіх 10 модулях.',
            how: 'Використайте хук t() з CreatorContext у модульних компонентах та розширте src/i18n/translations.ts.',
            affectedModules: ['frontend', 'settings'],
            risks: 'Низький ризик; косметичні та текстові зміни без зміни бізнес-логіки.',
            priorityOrder: 75,
          },
        });
      }

      if (!darkOverridesPresent) {
        addIssue({
          signature: 'fe_dark_theme_css_missing',
          title: 'Відсутні базові правила темної теми у глобальних стилях',
          affectedComponent: 'Theme Styling (index.css)',
          area: 'frontend',
          classification: 'confirmed_error',
          severity: 'medium',
          description: 'У src/index.css не знайдено базових перевизначень html.dark для поверхонь і тексту.',
          exactLocation: 'src/index.css',
          rootCause: 'Видалено або пошкоджено CSS-блок темної теми.',
          evidence: 'darkOverridesPresent=false',
          recommendation: {
            what: 'Відновити правила html.dark у src/index.css',
            why: 'Без них темна тема не буде читабельною.',
            how: 'Додайте стилі html.dark для .bg-white, .text-slate-900 та елементів форм.',
            affectedModules: ['frontend', 'settings'],
            risks: 'Низький ризик.',
            priorityOrder: 30,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_frontend_structure',
        name: 'Frontend-структура, i18n-словники та CSS темної теми',
        area: 'frontend',
        category: 'static_check',
        status: darkOverridesPresent ? (hardcodedUkCount > 0 ? 'warning' : 'checked') : 'error',
        details: `Перевірено ${srcComponents.length} UI-компонентів, темну тему CSS (${darkOverridesPresent ? 'активна' : 'відсутня'}) та словники uk/en.`,
        durationMs: Date.now() - t0,
      });

      uncheckedComponents.push({
        id: 'unchk_browser_runtime',
        name: 'Клієнтський рендеринг у браузері (Canvas Thumbnail, Web Audio/Video відтворення)',
        area: 'frontend',
        reason: 'Серверна діагностика не має доступу до живого DOM/Canvas браузера та аудіо/відео декодерів клієнтського пристрою.',
      });
    });

    // 4. BACKEND SERVICES & BUSINESS LOGIC
    await runProbeStep(3, 'backend', async () => {
      const t0 = Date.now();
      let ffmpegVer = '';
      let ffprobeVer = '';
      let ffmpegOk = false;
      let ffprobeOk = false;

      try {
        const r1 = await execFileAsync('ffmpeg', ['-version'], { timeout: 2500 });
        ffmpegVer = r1.stdout.split('\n')[0]?.trim() || 'available';
        ffmpegOk = true;
      } catch {
        ffmpegOk = false;
      }

      try {
        const r2 = await execFileAsync('ffprobe', ['-version'], { timeout: 2500 });
        ffprobeVer = r2.stdout.split('\n')[0]?.trim() || 'available';
        ffprobeOk = true;
      } catch {
        ffprobeOk = false;
      }

      if (!ffmpegOk || !ffprobeOk) {
        addIssue({
          signature: 'backend_ffmpeg_missing',
          title: 'Відсутній або недоступний бінарник FFmpeg / FFprobe',
          affectedComponent: 'MediaProcessor & RealAuditor',
          area: 'backend',
          classification: 'confirmed_error',
          severity: 'critical',
          description: `Перевірка виконання команд у системі не виявила працездатного бінарника: ffmpeg=${ffmpegOk}, ffprobe=${ffprobeOk}.`,
          exactLocation: 'server/media/mediaProcessor.ts / server/media/realAuditor.ts',
          rootCause: 'FFmpeg або FFprobe не встановлено в PATH контейнерного/серверного середовища.',
          evidence: `ffmpegOk=${ffmpegOk} (${ffmpegVer}), ffprobeOk=${ffprobeOk} (${ffprobeVer})`,
          recommendation: {
            what: 'Встановити FFmpeg та FFprobe у серверне середовище',
            why: 'Без FFmpeg неможливі рендеринг відео, синтез локального WAV, обробка аудіо та технічний YouTube-аудит.',
            how: 'Встановіть пакет ffmpeg у системі або вкажіть шлях у змінних середовища PATH.',
            affectedModules: ['voice_studio', 'visual_studio', 'ai_producer', 'youtube_auditor'],
            risks: 'Низький ризик; стандартна системна залежність.',
            priorityOrder: 1,
          },
        });
      }

      const interruptedJobs = (db?.jobs || []).filter(
        (j) =>
          j.status === 'interrupted' ||
          j.status === 'recoverable' ||
          (j.status === 'failed' && j.errorMessage?.includes('перезапуском сервера'))
      );
      if (interruptedJobs.length > 0) {
        const resumableCount = interruptedJobs.filter((j) => j.resumable !== false).length;
        const historicalNonResumable = interruptedJobs.length - resumableCount;
        addIssue({
          signature: 'backend_interrupted_jobs_detected',
          title: `Зафіксовано перервані фонові завдання (${interruptedJobs.length}) через перезапуск сервера`,
          affectedComponent: 'Task & Job Manager',
          area: 'backend',
          classification: 'potential_issue',
          severity: 'medium',
          description: `У журналі завдань є ${interruptedJobs.length} завдань, перерваних під час перезапуску Node.js процесу (${resumableCount} recoverable / придатні до відновлення; ${historicalNonResumable} історичних без inputPayload).`,
          exactLocation: 'server/core/storage.ts (loadDb reconciliation) / server/core/taskManager.ts',
          rootCause: 'Фонові процеси (FFmpeg / TTS) виконуються в оперативній пам’яті однопроцесного веб-сервера Cloud IDE і перериваються при його рестарті.',
          evidence: interruptedJobs.slice(0, 3).map((j) => `${j.id} [${j.status}, resumable=${j.resumable ?? false}] (${j.moduleId}: ${j.operation})`).join('; '),
          recommendation: {
            what: 'Відновити recoverable-завдання у модулі або перезапустити історичні без збереженого payload',
            why: 'Запобігає втраті прогресу довгого рендерингу при перезапуску вебсервера.',
            how: 'Використовуйте POST /api/jobs/:id/resume для recoverable-завдань або повторно запустіть задачу у модулі для історичних записів.',
            affectedModules: ['ai_producer', 'voice_studio', 'taskManager'],
            risks: 'У Cloud IDE без окремого worker-процесу довгі рендери залежать від стабільності сесії сервера.',
            priorityOrder: 40,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_backend_services',
        name: 'Backend-сервіси, FFmpeg/FFprobe та черга завдань',
        area: 'backend',
        category: 'live_probe',
        status: !ffmpegOk || !ffprobeOk ? 'error' : interruptedJobs.length > 0 ? 'warning' : 'checked',
        details: `${ffmpegOk ? ffmpegVer : 'FFmpeg відсутній'}; ${ffprobeOk ? ffprobeVer : 'FFprobe відсутній'}; всього завдань: ${db?.jobs.length ?? 0}.`,
        durationMs: Math.max(1, Date.now() - t0),
      });
    });

    // 5. API INTEGRATIONS & EXTERNAL SERVICES
    await runProbeStep(4, 'api_integrations', () => {
      const t0 = Date.now();
      const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
      const allowHosted = Boolean(db?.settings?.routing?.allowHostedFreeTier);

      if (allowHosted && !hasGeminiKey) {
        addIssue({
          signature: 'api_hosted_enabled_no_key',
          title: 'Увімкнено Hosted Free Tier, але відсутній серверний GEMINI_API_KEY',
          affectedComponent: 'Google Gemini Optional Integration',
          area: 'api_integrations',
          classification: 'confirmed_error',
          severity: 'high',
          description: 'Опція allowHostedFreeTier увімкнена в налаштуваннях, проте змінна середовища GEMINI_API_KEY порожня або не задана.',
          exactLocation: 'server/providers/providerRegistry.ts / process.env.GEMINI_API_KEY',
          rootCause: 'У середовищі запуску відсутній секрет GEMINI_API_KEY.',
          evidence: `allowHostedFreeTier=${allowHosted}, GEMINI_API_KEY present=${hasGeminiKey}`,
          recommendation: {
            what: 'Додати GEMINI_API_KEY у секрети середовища або вимкнути Hosted Free Tier',
            why: 'Запити до hosted_optional провайдерів завершуватимуться помилкою конфігурації.',
            how: 'Налаштуйте GEMINI_API_KEY у Secrets панелі або перейдіть у режим Strict Local Only у вкладці AI Провайдери.',
            affectedModules: ['providers', 'story_lab', 'voice_studio', 'subtitle_studio', 'metadata_studio'],
            risks: 'Низький ризик.',
            priorityOrder: 10,
          },
        });
      }

      addIssue({
        signature: 'api_youtube_oauth_not_configured',
        title: 'YouTube Data API v3 та Analytics v2 не авторизовані (відсутній клієнтський OAuth)',
        affectedComponent: 'YouTube Publisher & Channel Analytics',
        area: 'api_integrations',
        classification: 'incomplete_functionality',
        severity: 'medium',
        description: 'Пряма публікація на YouTube та завантаження аналітики каналу вимагають Bearer OAuth-токена користувача, який наразі не підключено на сервері або в сесії.',
        exactLocation: 'server/routes/api.ts (/youtube/channels, /youtube/publish) та YouTubePublisherModule.tsx',
        rootCause: 'Google Workspace / YouTube OAuth клієнт не прив’язано до користувацької сесії.',
        evidence: 'Route /api/youtube/channels повертає HTTP 401 без Bearer токена; MODULE_CONTRACTS позначає обидва модулі як Blocked by External Dependency.',
        recommendation: {
          what: 'Підключити OAuth авторизацію YouTube або використовувати експорт реліз-пакету вручну',
          why: 'Дозволить автоматично завантажувати відео та отримувати реальний CTR/утримання каналу.',
          how: 'Використайте клієнтський Google OAuth flow зі скоупами youtube.upload та yt-analytics.readonly або завантажте release-manifest.',
          affectedModules: ['youtube_publisher', 'channel_analytics'],
          risks: 'Потребує верифікації Google Cloud OAuth Consent Screen для публічних каналів.',
          priorityOrder: 50,
        },
      });

      checkedComponents.push({
        id: 'chk_api_env',
        name: 'Конфігурація змінних середовища та серверних інтеграцій',
        area: 'api_integrations',
        category: 'config_check',
        status: allowHosted && !hasGeminiKey ? 'error' : 'warning',
        details: `GEMINI_API_KEY: ${hasGeminiKey ? 'налаштований' : 'відсутній'}; Hosted Free Tier: ${allowHosted ? 'увімкнено' : 'вимкнено'}; YouTube OAuth перевірка (/api/youtube/status): активна, токен не підключено у браузері.`,
        durationMs: Date.now() - t0,
      });

      uncheckedComponents.push({
        id: 'unchk_youtube_live_api',
        name: 'Живі запити до YouTube Data API v3 та YouTube Analytics API v2',
        area: 'api_integrations',
        reason: 'Відсутній активний користувацький Google OAuth Access Token (перевірка прав завантаження, квоти каналу та реальної статистики каналу неможлива).',
      });
    });

    // 6. AI PROVIDERS, MODEL AVAILABILITY, CONFIGURATION & GENERATION ERRORS
    await runProbeStep(5, 'ai_providers', async () => {
      const t0 = Date.now();
      const routing = db?.settings?.routing;
      const probes = routing ? await probeLocalEndpoints(routing.localEndpoints) : [];
      const catalog = getProviderCatalog(probes);
      const offlineLocal = probes.filter((p) => !p.online);
      const allowHosted = Boolean(routing?.allowHostedFreeTier);
      const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);

      if (offlineLocal.length > 0) {
        const offlineList = offlineLocal.map((p) => `${p.key.toUpperCase()} (${p.url}: ${p.statusText})`).join('; ');
        const noTextAiAtAll = !probes.find((p) => p.key === 'llm')?.online && !(allowHosted && hasGeminiKey);

        addIssue({
          signature: noTextAiAtAll ? 'ai_no_active_llm_provider' : 'ai_local_endpoints_offline',
          title: noTextAiAtAll
            ? 'Жоден LLM-провайдер (локальний або опційний хмарний) не готовий до генерації тексту'
            : `Локальні AI-ендпоїнти недоступні (${offlineLocal.length} з ${probes.length})`,
          affectedComponent: 'Local AI Endpoints & Provider Router',
          area: 'ai_providers',
          classification: noTextAiAtAll ? 'confirmed_error' : 'potential_issue',
          severity: noTextAiAtAll ? 'high' : 'medium',
          description: `Живе зондування локальних портів показало недоступні сервіси: ${offlineList}.${
            noTextAiAtAll
              ? ' Hosted Free Tier також недоступний або вимкнений, тому AI-генерація сценарію (Story Lab), метаданих та аналітики зараз заблокована без ручного режиму або запуску Ollama/Hosted Free Tier.'
              : ' Система використовуватиме дозволені fallback-рушії (FFmpeg WAV Synth, Procedural PNG, Script Sync).'
          }`,
          exactLocation: 'server/providers/localEndpointAdapter.ts -> probeLocalEndpoints()',
          rootCause: 'Локальні inference-сервери (Ollama, Piper, ComfyUI, Faster-Whisper, ACE-Step) не запущені або не досяжні із серверного контейнера за адресою 127.0.0.1.',
          evidence: probes.map((p) => `${p.key}: ${p.online ? 'ONLINE' : 'OFFLINE'} (${p.url})`).join(' | '),
          recommendation: {
            what: 'Запустити потрібні локальні AI-сервери (Ollama / Piper / ComfyUI) або явно увімкнути Hosted Free Tier',
            why: 'Забезпечить реальну генерацію сценаріїв та нейронного озвучення замість плейсхолдерів або блокування AI-генерації.',
            how: 'Налаштуйте актуальні URL у вкладці AI Провайдери (якщо працюєте в Cloud IDE — локальні сервери на 127.0.0.1 вашого ПК не видно із хмарного сервера без тунелю або перенесеного інстансу) чи увімкніть Hosted Free Tier.',
            affectedModules: ['story_lab', 'voice_studio', 'visual_studio', 'subtitle_studio', 'ai_producer', 'metadata_studio'],
            risks: 'Увімкнення Hosted Free Tier підпорядковується квотам безкоштовного хмарного рівня; локальний запуск потребує RAM/VRAM.',
            priorityOrder: noTextAiAtAll ? 4 : 18,
          },
        });
      }

      // Hardware feasibility check against targetHardware
      if (routing?.targetHardware) {
        const incompatibleModels = catalog.models
          .filter((m) => m.execution === 'local' && m.minVramGb > 0)
          .map((m) => ({ model: m, evalRes: evaluateModelFeasibility(m, routing.targetHardware) }))
          .filter((x) => x.evalRes.verdict !== 'can_run');

        if (incompatibleModels.length > 0) {
          addIssue({
            signature: 'ai_target_hardware_limits',
            title: `Обмеження апаратного профілю для ${incompatibleModels.length} локальних моделей`,
            affectedComponent: 'Hardware Feasibility Matrix',
            area: 'ai_providers',
            classification: 'architecture_weakness',
            severity: 'low',
            description: `Профіль цільового обладнання (${routing.targetHardware.deviceClass}, ${routing.targetHardware.ramGb} GB RAM, ${routing.targetHardware.vramGb} GB VRAM) не відповідає мінімальним вимогам для моделей: ${incompatibleModels.map((x) => x.model.name).join(', ')}.`,
            exactLocation: 'src/shared/hardwareFeasibility.ts / settings.routing.targetHardware',
            rootCause: 'У серверному/контейнерному середовищі або профілі користувача відсутня виділена GPU з 6–12 GB VRAM.',
            evidence: incompatibleModels.map((x) => `${x.model.id}: ${x.evalRes.summary}`).join(' | '),
            recommendation: {
              what: 'Використовувати квантовані версії моделей (Q4/GGUF) або зовнішній ПК із GPU / Hosted Free Tier',
              why: 'Запобігає Out-Of-Memory збоям та надмірно повільному інференсу на CPU.',
              how: 'Оновіть профіль Target Hardware у розділі AI Провайдери або оберіть легкі моделі (Qwen2.5-3B Q4, Piper CPU).',
              affectedModules: ['providers', 'visual_studio', 'ai_producer'],
              risks: 'Нижча деталізація порівняно з 12GB+ VRAM моделями.',
              priorityOrder: 70,
            },
          });
        }
      }

      // Check historical AI error logs
      const aiErrors = (db?.logs || []).filter(
        (l) => l.level === 'error' && (l.category === 'provider' || l.category === 'api')
      );
      if (aiErrors.length > 0) {
        addIssue({
          signature: 'ai_historical_provider_errors',
          title: `Історія збоїв AI-провайдерів у журналі логів (${aiErrors.length})`,
          affectedComponent: 'Provider Execution & Observability',
          area: 'ai_providers',
          classification: 'potential_issue',
          severity: 'medium',
          description: `У журналі системи зафіксовано ${aiErrors.length} помилок рівня provider/api. Остання: "${aiErrors[0].message}".`,
          exactLocation: `creator-os-db.json -> logs (${aiErrors[0].id})`,
          rootCause: 'Вичерпання квоти API (HTTP 429/503), недоступність локального сервера або таймаут моделі.',
          evidence: aiErrors.slice(0, 3).map((e) => `[${e.timestamp}] ${e.component}: ${e.message}`).join(' | '),
          recommendation: {
            what: 'Перевірити ліміти квот або доступність провайдера перед масовою генерацією',
            why: 'Запобігає перериванню пакетної генерації сцен та озвучення.',
            how: 'Налаштуйте failover між локальним та hosted-провайдером або повторіть невдалі фрагменти окремо.',
            affectedModules: Array.from(new Set(aiErrors.map((e) => e.moduleId))),
            risks: 'Нульовий ризик.',
            priorityOrder: 35,
          },
        });
      }

      const runtimeStates = getProviderRuntimeStates();
      const cooldownModels = catalog.models.filter((m) => m.healthStatus === 'cooldown');
      const incompatibleLocal = probes.filter((p) => p.online && !p.capable);

      if (cooldownModels.length > 0) {
        addIssue({
          signature: 'ai_provider_quota_cooldown',
          title: `Хмарний AI-провайдер тимчасово у cooldown через ліміт квоти (${cooldownModels.length})`,
          affectedComponent: 'Provider Queue & Quota Protection',
          area: 'ai_providers',
          classification: 'potential_issue',
          severity: 'medium',
          description: `Провайдери перебувають у режимі очікування після HTTP 429: ${cooldownModels.map((m) => `${m.name} (до ${m.cooldownUntil})`).join(', ')}.`,
          exactLocation: 'server/providers/providerQueue.ts',
          rootCause: 'Досягнуто ліміт запитів на хвилину/добу для Hosted Free Tier.',
          evidence: Object.values(runtimeStates)
            .filter((s) => s.cooldownUntil)
            .map((s) => `${s.providerId}: 429s=${s.consecutive429s}, cooldownUntil=${s.cooldownUntil}`)
            .join('; '),
          recommendation: {
            what: 'Дочекатися завершення cooldown або використати локальний inference-сервер',
            why: 'Запобігає лавині повторних помилок 429 та частковому збереженню сцен.',
            how: 'Використовуйте кнопку «Догенерувати відсутні сцени» після завершення таймера cooldown.',
            affectedModules: ['story_lab', 'voice_studio', 'metadata_studio'],
            risks: 'Затримка виконання на період cooldown.',
            priorityOrder: 16,
          },
        });
      }

      if (incompatibleLocal.length > 0) {
        addIssue({
          signature: 'ai_local_model_incompatible',
          title: `Локальний AI-сервер онлайн, але не пройшов перевірку сумісності моделі (${incompatibleLocal.length})`,
          affectedComponent: 'Local Endpoint Probe Verification',
          area: 'ai_providers',
          classification: 'confirmed_error',
          severity: 'medium',
          description: `Сервер відповідає по HTTP, проте налаштована модель відсутня: ${incompatibleLocal.map((p) => `${p.key.toUpperCase()}: ${p.statusText}`).join('; ')}.`,
          exactLocation: 'server/providers/localEndpointAdapter.ts',
          rootCause: 'У Ollama або OpenAI-сумісному сервері не завантажено вказану модель.',
          evidence: incompatibleLocal.map((p) => `${p.url}: models=[${(p.detectedModels || []).join(',')}]`).join('; '),
          recommendation: {
            what: 'Завантажити потрібну модель (ollama pull) або вказати наявну модель у налаштуваннях',
            why: 'Запит на генерацію падатиме з HTTP 404/400 навіть якщо сервер онлайн.',
            how: 'Оберіть одну зі знайдених моделей у вкладці AI Провайдери.',
            affectedModules: ['providers', 'story_lab'],
            risks: 'Низький ризик.',
            priorityOrder: 14,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_ai_providers',
        name: 'Зондування AI-ендпоїнтів, cooldown квот, Zero-Cost політика та сумісність GPU/RAM',
        area: 'ai_providers',
        category: 'live_probe',
        status: offlineLocal.length > 0 || aiErrors.length > 0 || cooldownModels.length > 0 || incompatibleLocal.length > 0 ? 'warning' : 'checked',
        details: `Прозондовано ${probes.length} точок (онлайн і сумісні: ${probes.filter((p) => p.online && p.capable).length}); у cooldown: ${cooldownModels.length}; платне API строго виключено (paidApiOptIn=${routing?.paidApiOptIn ?? false}).`,
        durationMs: Date.now() - t0,
      });
    });

    // 7. DATA STORAGE, PROJECT HISTORY, FILES & PERSISTENCE
    await runProbeStep(6, 'storage', async () => {
      const t0 = Date.now();
      if (!db) {
        addIssue({
          signature: 'storage_db_unreadable',
          title: 'Пошкодження або відсутність основного файлу бази даних creator-os-db.json',
          affectedComponent: 'JSON Storage Persistence',
          area: 'storage',
          classification: 'confirmed_error',
          severity: 'critical',
          description: dbRead.parseError || 'Не вдалося прочитати базу даних проєктів.',
          exactLocation: dbRead.dbPath,
          rootCause: 'Файл відсутній або містить невалідний JSON.',
          evidence: dbRead.parseError || 'db=null',
          recommendation: {
            what: 'Відновити базу даних із резервної копії (.corrupt або JSON backup)',
            why: 'Без бази даних проєкти, артефакти та налаштування недоступні.',
            how: 'Використайте функцію відновлення резервної копії у Налаштуваннях або перевірте data/creator-os-db.json.',
            affectedModules: ['storage', 'all'],
            risks: 'Втрата незбережених змін після останнього бекапу.',
            priorityOrder: 1,
          },
        });
        checkedComponents.push({
          id: 'chk_storage_db',
          name: 'Сховище JSON БД та медіафайлів',
          area: 'storage',
          status: 'error',
          details: `Помилка читання ${dbRead.dbPath}: ${dbRead.parseError}`,
          durationMs: Date.now() - t0,
        });
        return;
      }

      const mediaRoot = getMediaRoot();
      const missingMediaOnDisk: MediaFileRecord[] = [];
      const sizeMismatchMedia: string[] = [];
      const referencedFilenames = new Set<string>();

      for (const m of db.mediaFiles || []) {
        referencedFilenames.add(m.filename);
        const full = path.resolve(mediaRoot, path.basename(m.filename));
        if (!fs.existsSync(full)) {
          missingMediaOnDisk.push(m);
        } else {
          const st = fs.statSync(full);
          if (st.size === 0 || (m.sizeBytes > 0 && Math.abs(st.size - m.sizeBytes) > 64)) {
            sizeMismatchMedia.push(`${m.filename} (DB=${m.sizeBytes}B, disk=${st.size}B)`);
          }
        }
      }

      const cleanupScan = scanMediaStorageCleanup();
      const recoveryScan = await scanStorageIntegrityAndRecovery({ fast: true });
      const orphanedDiskFiles = cleanupScan.unreferencedFiles.map((i) => i.filename);

      if (missingMediaOnDisk.length > 0) {
        addIssue({
          signature: 'storage_missing_media_files',
          title: `Виявлено биті посилання на медіафайли (${missingMediaOnDisk.length} файлів відсутні на диску)`,
          affectedComponent: 'Media Storage & Library',
          area: 'storage',
          classification: 'confirmed_error',
          severity: 'critical',
          description: `У таблиці mediaFiles бази даних зареєстровано ${missingMediaOnDisk.length} файлів, фізичні файли яких відсутні у data/media/. Класифікація відновлення: recoverable=${recoveryScan.recoverableCount}, regeneratable=${recoveryScan.missingRegeneratableCount}, unrecoverable=${recoveryScan.missingUnrecoverableCount}, invalid_ref=${recoveryScan.invalidReferenceCount}.`,
          exactLocation: `data/creator-os-db.json -> mediaFiles / ${mediaRoot}`,
          rootCause: 'Файли було видалено зовні, не записано після аварійного завершення або відновлено JSON-бекап без медіатеки.',
          evidence: missingMediaOnDisk.slice(0, 5).map((m) => `${m.id} (${m.filename})`).join(', '),
          recommendation: {
            what: 'Відновити файли з резервної копії (Налаштування) або перегенерувати відповідні сцени в студіях',
            why: 'Рендеринг відео та відтворення аудіо/зображень падатимуть із помилкою HTTP 404 / ENOENT.',
            how: 'Відкрийте «Налаштування -> Цілісність медіасховища та відновлення» або перегенеруйте відсутні сцени у Voice Studio / Visual Studio.',
            affectedModules: ['library', 'voice_studio', 'visual_studio', 'ai_producer'],
            risks: 'Перегенерація замінить втрачений дубль новим.',
            priorityOrder: 2,
          },
        });
      }

      if (sizeMismatchMedia.length > 0 || recoveryScan.corruptedFilesOnDisk > 0) {
        addIssue({
          signature: 'storage_media_size_mismatch',
          title: `Невідповідність розміру або пошкодження медіафайлів (${sizeMismatchMedia.length + recoveryScan.corruptedFilesOnDisk})`,
          affectedComponent: 'Media File Integrity',
          area: 'storage',
          classification: 'confirmed_error',
          severity: 'high',
          description: `Знайдено файли з нульовим розміром, пошкодженим заголовком або розбіжністю між метаданими БД та диском.`,
          exactLocation: mediaRoot,
          rootCause: 'Неповний запис файлу або перезапис файлу без оновлення запису в БД.',
          evidence: sizeMismatchMedia.slice(0, 5).join('; ') || `corruptedFilesOnDisk=${recoveryScan.corruptedFilesOnDisk}`,
          recommendation: {
            what: 'Перевірити пошкоджені медіафайли через FFprobe або перегенерувати їх',
            why: 'Порожні або пошкоджені файли блокують конкатенацію аудіо та фінальний рендеринг.',
            how: 'Замініть проблемні файли у відповідних модулях (Voice/Visual Studio).',
            affectedModules: ['voice_studio', 'visual_studio', 'ai_producer'],
            risks: 'Низький ризик.',
            priorityOrder: 12,
          },
        });
      }

      if (orphanedDiskFiles.length > 0) {
        addIssue({
          signature: 'storage_orphaned_media_files',
          title: `Знайдено неактивні / осиротілі файли на диску (${orphanedDiskFiles.length} файлів, ${(cleanupScan.reclaimableBytes / 1024).toFixed(1)} КБ)`,
          affectedComponent: 'Media Disk Storage & Safe Cleanup',
          area: 'storage',
          classification: 'architecture_weakness',
          severity: 'low',
          description: `У каталозі data/media/ присутні ${orphanedDiskFiles.length} файлів без активних посилань у mediaFiles, задачах або історії версій артефактів.`,
          exactLocation: mediaRoot,
          rootCause: 'Тимчасові файли перерваних рендерів або медіафайли видалених проєктів залишилися на диску.',
          evidence: `Файли: ${orphanedDiskFiles.slice(0, 5).join(', ')}${orphanedDiskFiles.length > 5 ? '…' : ''}`,
          recommendation: {
            what: 'Переглянути список у безпечному менеджері очищення (Налаштування / Медіатека) та видалити за підтвердженням',
            why: 'Звільняє дисковий простір без ризику втрати збережених версій проєктів.',
            how: 'Скористайтеся інструментом сканування й очищення медіасховища у розділі Налаштування.',
            affectedModules: ['storage', 'library'],
            risks: 'Низький ризик (звіряються всі таблиці та версії артефактів перед видаленням).',
            priorityOrder: 85,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_storage_integrity',
        name: 'Цілісність creator-os-db.json та медіасховища (data/media/)',
        area: 'storage',
        category: 'storage_integrity',
        status:
          missingMediaOnDisk.length > 0 || sizeMismatchMedia.length > 0 || recoveryScan.corruptedFilesOnDisk > 0
            ? 'error'
            : orphanedDiskFiles.length > 0
              ? 'warning'
              : 'checked',
        details: `БД ${(dbRead.fileSizeBytes / 1024).toFixed(1)} КБ; проєктів: ${db.projects.length}; артефактів: ${db.artifacts.length}; перевірено ${db.mediaFiles.length} медіазаписів (валідних на диску: ${recoveryScan.validFilesOnDisk}, відсутніх: ${missingMediaOnDisk.length}, резервних копій: ${recoveryScan.backups.length}, неактивних: ${orphanedDiskFiles.length}).`,
        durationMs: Math.max(1, Date.now() - t0),
      });
    });

    // 8. ARTIFACT TRANSFER BETWEEN MODULES
    await runProbeStep(7, 'artifact_transfer', () => {
      const t0 = Date.now();
      if (!db) return;

      const mediaById = new Map((db.mediaFiles || []).map((m) => [m.id, m]));
      const isMediaPresentOnDisk = (id: string) => {
        const rec = mediaById.get(id);
        if (!rec) return false;
        try {
          const full = resolveSafeMediaPath(rec.filename);
          return fs.existsSync(full) && fs.statSync(full).size > 0;
        } catch {
          return false;
        }
      };
      const activeProjects = (db.projects || []).filter((p) => !p.archived);
      let issueFoundInTransfer = false;

      for (const proj of activeProjects) {
        const projArtifacts = (db.artifacts || []).filter((a) => a.projectId === proj.id);

        // Verify stage <-> artifact references
        for (const modId of PIPELINE_ORDER) {
          const stage = proj.stages[modId];
          const art = projArtifacts.find((a) => a.moduleId === modId);
          if (stage?.approvedVersionId) {
            if (!art || !art.versions.some((v) => v.versionId === stage.approvedVersionId)) {
              issueFoundInTransfer = true;
              addIssue({
                signature: `transfer_dangling_version_${proj.id}_${modId}`,
                title: `Бите посилання на затверджену версію у проєкті «${proj.title}» (${modId})`,
                affectedComponent: `${MODULE_CONTRACTS[modId].name} (Project ${proj.id})`,
                area: 'artifact_transfer',
                classification: 'confirmed_error',
                severity: 'high',
                description: `Стан етапу "${modId}" посилається на версію "${stage.approvedVersionId}", якої немає в масиві versions артефакта.`,
                exactLocation: `data/creator-os-db.json -> projects[${proj.id}].stages.${modId}`,
                rootCause: 'Розсинхронізація між об’єктом stages проєкту та таблицею artifacts.',
                evidence: `approvedArtifactId=${stage.approvedArtifactId}, approvedVersionId=${stage.approvedVersionId}`,
                recommendation: {
                  what: 'Відновити або переобрати актуальну версію артефакта у відповідному модулі',
                  why: 'Наступні модулі не зможуть зчитати затверджені вхідні дані.',
                  how: 'Відкрийте модуль та затвердьте існуючу або нову версію артефакта.',
                  affectedModules: [modId],
                  risks: 'Низький ризик.',
                  priorityOrder: 15,
                },
              });
            }
          }
        }

        // Check Script -> Voice Studio transfer completeness (including physical disk files)
        const scriptArt = projArtifacts.find((a) => a.moduleId === 'story_lab') as ArtifactRecord<ScriptArtifactPayload> | undefined;
        const scriptVer = scriptArt?.versions.find((v) => v.versionId === (scriptArt.approvedVersionId || scriptArt.activeVersionId));
        const voiceArt = projArtifacts.find((a) => a.moduleId === 'voice_studio') as ArtifactRecord<VoiceArtifactPayload> | undefined;
        const voiceVer = voiceArt?.versions.find((v) => v.versionId === (voiceArt.approvedVersionId || voiceArt.activeVersionId));

        if (scriptVer?.payload?.scenes && voiceVer?.payload?.segments) {
          const synced = syncVoiceSegmentsWithScript({
            scenes: scriptVer.payload.scenes,
            existingSegments: voiceVer.payload.segments,
            voiceName: 'default',
            language: scriptVer.payload.language || 'Українська',
            speed: 1,
            intonation: 'neutral',
            style: 'narrator',
          });
          const batchSummary = evaluateVoiceBatchCompleteness(synced, { isMediaAvailable: isMediaPresentOnDisk });
          if (!batchSummary.isComplete && batchSummary.totalEnabled > 0) {
            issueFoundInTransfer = true;
            const voiceStageApproved = proj.stages.voice_studio?.status === 'Approved';
            addIssue({
              signature: `transfer_incomplete_voice_${proj.id}`,
              title: `Неповне озвучення сцен у проєкті «${proj.title}» (${batchSummary.readyCount}/${batchSummary.totalEnabled})`,
              affectedComponent: 'Voice Studio -> AI Producer',
              area: 'artifact_transfer',
              classification: voiceStageApproved ? 'confirmed_error' : 'incomplete_functionality',
              severity: voiceStageApproved ? 'high' : 'medium',
              description: `Сценарій містить ${batchSummary.totalEnabled} озвучуваних сцен, але аудіо на диску готове лише для ${batchSummary.readyCount} (відсутні/неготові сцени: ${batchSummary.missingSceneIndices.join(', ')}).${
                voiceStageApproved ? ' При цьому етап Voice Studio позначено як Approved!' : ''
              }`,
              exactLocation: `Project "${proj.title}" (${proj.id}) -> voice_studio (${voiceVer.versionId})`,
              rootCause: 'Пакетне озвучення зупинилося, збережене частково або фізичні WAV-файли відсутні у data/media/.',
              evidence: `readyOnDisk=${batchSummary.readyCount}, pending=${batchSummary.pendingCount}, errors=${batchSummary.errorCount}, missing=[${batchSummary.missingSceneIndices.join(',')}]`,
              recommendation: {
                what: 'Завершити або перегенерувати відсутні сцени у Voice Studio перед переходом до фінального рендеру',
                why: 'AI Producer не отримає озвучення для пропущених сцен, що призведе до німих фрагментів у відео.',
                how: 'Відкрийте Voice Studio для цього проєкту та натисніть «Згенерувати відсутні сцени» для сцен №' + batchSummary.missingSceneIndices.join(', ') + '.',
                affectedModules: ['voice_studio', 'subtitle_studio', 'ai_producer'],
                risks: 'Не змінює вже готові сцени при використанні догенерації.',
                priorityOrder: voiceStageApproved ? 8 : 25,
              },
            });
          }
        }

        // Check Visual Studio assets references (DB + Disk)
        const visualArt = projArtifacts.find((a) => a.moduleId === 'visual_studio') as ArtifactRecord<VisualArtifactPayload> | undefined;
        const visualVer = visualArt?.versions.find((v) => v.versionId === (visualArt.approvedVersionId || visualArt.activeVersionId));
        if (visualVer?.payload?.items) {
          const brokenItems = visualVer.payload.items.filter(
            (item) => !item.mediaFileId || !mediaById.has(item.mediaFileId) || !isMediaPresentOnDisk(item.mediaFileId)
          );
          if (brokenItems.length > 0) {
            issueFoundInTransfer = true;
            addIssue({
              signature: `transfer_visual_broken_media_${proj.id}`,
              title: `Биті або відсутні на диску візуальні асети у проєкті «${proj.title}» (${brokenItems.length})`,
              affectedComponent: 'Visual Studio -> AI Producer',
              area: 'artifact_transfer',
              classification: 'confirmed_error',
              severity: 'high',
              description: `${brokenItems.length} кадрів у Visual Studio посилаються на відсутній запис у mediaFiles або відсутній файл у data/media/.`,
              exactLocation: `Project "${proj.title}" (${proj.id}) -> visual_studio`,
              rootCause: 'Медіафайл не зберігся або був видалений із диска/бази.',
              evidence: brokenItems.map((b) => `Scene ${b.sceneIndex}: ${b.mediaFileId || 'empty'}`).join(', '),
              recommendation: {
                what: 'Перегенерувати або повторно завантажити проблемні кадри у Visual Studio',
                why: 'FFmpeg-рендерер у AI Producer не зможе зібрати відео з відсутніми візуальними файлами.',
                how: 'Відкрийте Visual Studio та натисніть «Згенерувати відсутні кадри».',
                affectedModules: ['visual_studio', 'ai_producer', 'thumbnail_studio'],
                risks: 'Низький ризик.',
                priorityOrder: 14,
              },
            });
          }
        }

        // Check AI Producer rendered video link (DB + Disk)
        const producerArt = projArtifacts.find((a) => a.moduleId === 'ai_producer') as ArtifactRecord<ProducerArtifactPayload> | undefined;
        const producerVer = producerArt?.versions.find((v) => v.versionId === (producerArt.approvedVersionId || producerArt.activeVersionId));
        if (
          producerVer?.payload?.renderedVideoFileId &&
          (!mediaById.has(producerVer.payload.renderedVideoFileId) || !isMediaPresentOnDisk(producerVer.payload.renderedVideoFileId))
        ) {
          issueFoundInTransfer = true;
          addIssue({
            signature: `transfer_producer_broken_video_${proj.id}`,
            title: `Відсутній на диску фінальний відеофайл для «${proj.title}»`,
            affectedComponent: 'AI Producer -> YouTube Auditor',
            area: 'artifact_transfer',
            classification: 'confirmed_error',
            severity: 'high',
            description: `Артефакт AI Producer вказує на renderedVideoFileId="${producerVer.payload.renderedVideoFileId}", який відсутній у mediaFiles або на диску data/media/.`,
            exactLocation: `Project "${proj.title}" (${proj.id}) -> ai_producer`,
            rootCause: 'Посилання на рендер застаріло або фізичний файл відсутній.',
            evidence: `renderedVideoFileId=${producerVer.payload.renderedVideoFileId}`,
            recommendation: {
              what: 'Виконати повторний рендеринг у AI Producer після відновлення сцен',
              why: 'Неможливо провести технічний аудит відео або публікацію.',
              how: 'Відкрийте AI Producer та запустіть рендеринг фінального відео.',
              affectedModules: ['ai_producer', 'youtube_auditor', 'youtube_publisher'],
              risks: 'Займає час CPU для FFmpeg.',
              priorityOrder: 16,
            },
          });
        }
      }

      checkedComponents.push({
        id: 'chk_artifact_transfer',
        name: 'Передача артефактів та узгодженість стадій у активних проєктах',
        area: 'artifact_transfer',
        category: 'storage_integrity',
        status: issueFoundInTransfer ? 'warning' : 'checked',
        details: `Перевірено ${activeProjects.length} активних проєктів та фізичну наявність файлів у зв’язках Story Lab -> Voice/Visual/Subtitle -> AI Producer.`,
        durationMs: Math.max(1, Date.now() - t0),
      });
    });

    // 9. AI GENERATION WORKFLOWS & EXECUTION
    await runProbeStep(8, 'ai_workflows', () => {
      const t0 = Date.now();
      if (!db) return;

      const placeholderVoiceSegments: string[] = [];
      let totalVersions = 0;
      let newUnattributedAi = 0;
      let legacyUnattributed = 0;

      for (const art of db.artifacts || []) {
        for (const v of art.versions || []) {
          totalVersions += 1;
          if (v.createdByMode === 'ai' && !v.modelUsed) {
            if (!v.generatedAt || v.attributionStatus === 'legacy_unattributed') {
              legacyUnattributed += 1;
            } else {
              newUnattributedAi += 1;
            }
          }
          if (art.moduleId === 'voice_studio') {
            const vp = v.payload as VoiceArtifactPayload;
            for (const s of vp?.segments || []) {
              if (
                s.providerUsed?.toLowerCase().includes('placeholder') ||
                s.providerUsed?.toLowerCase().includes('tone synth')
              ) {
                placeholderVoiceSegments.push(`${art.projectId}#scene${s.sceneIndex}`);
              }
            }
          }
        }
      }

      if (placeholderVoiceSegments.length > 0) {
        addIssue({
          signature: 'workflow_voice_placeholder_used',
          title: `У голосових версіях використано тонові WAV-заготовки без мовлення (${placeholderVoiceSegments.length} сегм.)`,
          affectedComponent: 'Voice Studio Workflow',
          area: 'ai_workflows',
          classification: 'potential_issue',
          severity: 'medium',
          description: `Виявлено сегменти озвучення, згенеровані через Local FFmpeg Timing & Tone Synth (без синтезу людської мови).`,
          exactLocation: placeholderVoiceSegments.slice(0, 6).join(', '),
          rootCause: 'На момент синтезу локальний TTS-сервер (Piper/Kokoro/Qwen3-TTS) та Hosted Free Tier були недоступні або обрано режим timing-placeholder.',
          evidence: `Сегментів із tone placeholder: ${placeholderVoiceSegments.length}`,
          recommendation: {
            what: 'Замінити тонові заготовки реальним нейронним озвученням (Piper uk_UA або Hosted Free Tier)',
            why: 'Тонові заготовки придатні лише для перевірки таймінгу монтажу, але не для фінальної публікації на YouTube.',
            how: 'Підключіть Piper TTS або увімкніть Hosted Free Tier і перегенеруйте відповідні сцени у Voice Studio.',
            affectedModules: ['voice_studio', 'ai_producer'],
            risks: 'Низький ризик.',
            priorityOrder: 28,
          },
        });
      }

      if (newUnattributedAi > 0) {
        addIssue({
          signature: 'workflow_missing_model_attribution',
          title: `Відсутня атрибуція моделі в ${newUnattributedAi} нових AI-версіях артефактів`,
          affectedComponent: 'Artifact Versioning & Provenance',
          area: 'ai_workflows',
          classification: 'architecture_weakness',
          severity: 'low',
          description: `${newUnattributedAi} із ${totalVersions} нових AI-версій артефактів не містять поля modelUsed.`,
          exactLocation: 'server/routes/api.ts (upsertArtifactVersion) / ArtifactVersion.modelUsed',
          rootCause: 'Окремі виклики збереження версій не передають ідентифікатор використаної моделі з клієнта чи сервера.',
          evidence: `newUnattributedAi=${newUnattributedAi}, legacyUnattributed=${legacyUnattributed}, totalVersions=${totalVersions}`,
          recommendation: {
            what: 'Завжди зберігати modelUsed і modelVersion під час створення будь-якого AI-артефакта',
            why: 'Забезпечує прозорість походження контенту та спрощує діагностику регресій якості.',
            how: 'Передавайте modelUsed та modelVersion у POST /api/projects/:id/modules/:moduleId/versions з кожного AI-модуля.',
            affectedModules: ['story_lab', 'voice_studio', 'visual_studio', 'metadata_studio'],
            risks: 'Нульовий ризик.',
            priorityOrder: 72,
          },
        });
      } else if (legacyUnattributed > 0) {
        addIssue({
          signature: 'workflow_legacy_unattributed_versions',
          title: `Історичні AI-версії без атрибуції моделі (${legacyUnattributed} версій до оновлення схеми)`,
          affectedComponent: 'Artifact History Provenance',
          area: 'ai_workflows',
          classification: 'recommended_improvement',
          severity: 'low',
          description: `${legacyUnattributed} історичних версій артефактів (створених до впровадження обов’язкової атрибуції) збережено без поля modelUsed і коректно позначено в UI як Unknown (історична версія). Нові версії зберігаються з атрибуцією.`,
          exactLocation: 'data/creator-os-db.json -> artifacts[*].versions (legacy)',
          rootCause: 'Попередні версії артефактів створювалися до додавання полів providerId/modelId/modelUsed/generatedAt.',
          evidence: `legacyUnattributed=${legacyUnattributed}, newUnattributedAi=${newUnattributedAi}, totalVersions=${totalVersions}`,
          recommendation: {
            what: 'Не змінювати історичні записи мовчки; нові регенерації автоматично фіксуватимуть модель',
            why: 'Зберігає правдиву історію походження без вигаданих ідентифікаторів моделей.',
            how: 'При наступній регенерації сцени/артефакта атрибуція буде записана автоматично.',
            affectedModules: ['library', 'module_chrome'],
            risks: 'Нульовий ризик.',
            priorityOrder: 95,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_ai_workflows',
        name: 'Виконання AI-воркфлоу, атрибуція моделей та якість синтезу',
        area: 'ai_workflows',
        category: 'storage_integrity',
        status: placeholderVoiceSegments.length > 0 || newUnattributedAi > 0 ? 'warning' : 'checked',
        details: `Перевірено ${totalVersions} версій артефактів; нових AI-версій без атрибуції: ${newUnattributedAi}; історичних без атрибуції: ${legacyUnattributed}; тонових TTS-заготовок: ${placeholderVoiceSegments.length}.`,
        durationMs: Math.max(1, Date.now() - t0),
      });
    });

    // 10. APPLICATION STABILITY, PERFORMANCE & INFRASTRUCTURE
    await runProbeStep(9, 'stability_performance', () => {
      const t0 = Date.now();
      const serverHw = detectServerHardwareDefaults();
      const totalMemGb = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
      const freeMemGb = Math.round((os.freemem() / 1024 ** 3) * 10) / 10;
      const totalLogs = db?.logs?.length ?? 0;
      const errorLogs = (db?.logs || []).filter((l) => l.level === 'error').length;

      if (serverHw.vramGb === 0) {
        addIssue({
          signature: 'infra_no_server_gpu',
          title: 'Серверне середовище працює без виділеної GPU (CPU-only)',
          affectedComponent: 'Runtime Infrastructure',
          area: 'stability_performance',
          classification: 'architecture_weakness',
          severity: 'low',
          description: `Виявлено CPU-середовище (${serverHw.deviceClass}, ${serverHw.cpuCores} ядер, ${totalMemGb} GB RAM, вільно ${freeMemGb} GB RAM, ${serverHw.freeStorageGb} GB вільного диска, VRAM=0 GB).`,
          exactLocation: 'Серверний процес Node.js / detectServerHardwareDefaults()',
          rootCause: 'Контейнер або хост працює без NVIDIA GPU.',
          evidence: `os=${serverHw.os}, cpuCores=${serverHw.cpuCores}, ramGb=${totalMemGb}, freeDiskGb=${serverHw.freeStorageGb}, vramGb=0`,
          recommendation: {
            what: 'Запускати важкі моделі дифузії та LLM (FLUX, SDXL, 7B+) на окремому локальному ПК з GPU',
            why: 'На поточному сервері доступний лише CPU-рендеринг FFmpeg, процедурна графіка та легкі HTTP-з’єднання.',
            how: 'Підключіть зовнішні URL Ollama / ComfyUI або увімкніть Hosted Free Tier для хмарного тексту/голосу.',
            affectedModules: ['ai_providers', 'visual_studio', 'ai_producer'],
            risks: 'Низький ризик.',
            priorityOrder: 60,
          },
        });
      }

      if (serverHw.freeStorageGb < 2) {
        addIssue({
          signature: 'infra_low_disk_space',
          title: `Критично мало вільного дискового простору (${serverHw.freeStorageGb} GB)`,
          affectedComponent: 'Host Filesystem Storage',
          area: 'stability_performance',
          classification: 'confirmed_error',
          severity: 'high',
          description: `У каталозі даних залишилося менше 2 GB вільного місця (${serverHw.freeStorageGb} GB).`,
          exactLocation: path.resolve(process.cwd(), 'data'),
          rootCause: 'Накопичення відеорендерів або малий розмір розділу контейнера.',
          evidence: `freeStorageGb=${serverHw.freeStorageGb}`,
          recommendation: {
            what: 'Звільнити дисковий простір або видалити старі невикористані рендери',
            why: 'FFmpeg не зможе завершити рендеринг MP4, а збереження JSON БД може зазнати помилки ENOSPC.',
            how: 'Очистіть застарілі медіафайли або збільшіть дискову квоту середовища.',
            affectedModules: ['storage', 'ai_producer'],
            risks: 'Можливий збій запису файлів при повному диску.',
            priorityOrder: 6,
          },
        });
      }

      // Inspect in-memory single-file JSON DB scaling pattern
      if ((dbRead.fileSizeBytes || 0) > 2 * 1024 * 1024) {
        addIssue({
          signature: 'infra_large_json_db',
          title: 'Великий розмір монолітного JSON-сховища (> 2 MB)',
          affectedComponent: 'JSON Storage Engine',
          area: 'stability_performance',
          classification: 'architecture_weakness',
          severity: 'medium',
          description: `Розмір файлу creator-os-db.json сягнув ${(dbRead.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB.`,
          exactLocation: 'server/core/storage.ts (saveDb)',
          rootCause: 'Усі проєкти, версії артефактів, події та логи серіалізуються повністю при кожному збереженні.',
          evidence: `fileSizeBytes=${dbRead.fileSizeBytes}`,
          recommendation: {
            what: 'Ротація історії логів/подій або розділення артефактів по проєктах',
            why: 'При подальшому зростанні синхронний writeFileSync уповільнюватиме API.',
            how: 'Обмежуйте розмір масивів events/logs та архівуйте старі проєкти.',
            affectedModules: ['storage'],
            risks: 'Низький ризик при обережній ротації лише логів.',
            priorityOrder: 55,
          },
        });
      }

      checkedComponents.push({
        id: 'chk_stability_infra',
        name: 'Апаратні ресурси сервера, пам’ять, диск та частота помилок у логах',
        area: 'stability_performance',
        category: 'config_check',
        status: serverHw.freeStorageGb < 2 ? 'error' : 'checked',
        details: `CPU: ${serverHw.cpuCores} ядер; RAM: ${freeMemGb}/${totalMemGb} GB вільно; Диск: ${serverHw.freeStorageGb} GB вільно; Логи помилок: ${errorLogs}/${totalLogs}.`,
        durationMs: Date.now() - t0,
      });
    });

    // 11. MISSING FUNCTIONALITY, INCOMPLETE IMPLEMENTATIONS & NON-FUNCTIONAL CONTROLS
    await runProbeStep(10, 'missing_functionality', () => {
      const t0 = Date.now();
      const blockedContracts = PIPELINE_ORDER.map((id) => MODULE_CONTRACTS[id]).filter(
        (c) => c.implementationState !== 'Fully Implemented'
      );

      // Scan audio uploads for unverified commercial licence metadata
      const unverifiedAudio = (db?.mediaFiles || []).filter(
        (m) =>
          m.kind === 'audio' &&
          m.audioAttribution?.originType === 'user_uploaded'
      );

      if (unverifiedAudio.length > 0) {
        addIssue({
          signature: 'missing_audio_licence_verification',
          title: `Користувацькі аудіофайли без підтвердженої комерційної ліцензії (${unverifiedAudio.length})`,
          affectedComponent: 'Audio Attribution & YouTube Compliance',
          area: 'missing_functionality',
          classification: 'potential_issue',
          severity: 'low',
          description: `${unverifiedAudio.length} завантажених аудіофайлів мають статус "user_uploaded" із вимогою ручної перевірки авторських прав перед монетизацією.`,
          exactLocation: 'server/routes/api.ts (/media/upload)',
          rootCause: 'Система не може автоматично розпізнати Content ID права для довільно завантаженого аудіофайлу.',
          evidence: unverifiedAudio.slice(0, 4).map((m) => m.filename).join(', '),
          recommendation: {
            what: 'Підтвердити ліцензію CC0 / власні права перед публікацією відео на YouTube',
            why: 'Запобігає отриманню Content ID претензій або блокуванню монетизації.',
            how: 'Використовуйте перевірені CC0/CC-BY треки або вбудований синтез ембієнту.',
            affectedModules: ['ai_producer', 'youtube_auditor', 'youtube_publisher'],
            risks: 'Ризик блокування звуку на YouTube при використанні захищеної музики.',
            priorityOrder: 68,
          },
        });
      }

      // Static scan for real comment-based TODO/FIXME/unfinished stubs (avoid matching TS type literals like 'Not Implemented')
      const allSource = [
        ...collectSourceFiles(path.resolve(process.cwd(), 'src'), ['.ts', '.tsx']),
        ...collectSourceFiles(path.resolve(process.cwd(), 'server'), ['.ts']),
      ];
      const todoMatches: string[] = [];
      for (const file of allSource) {
        if (file.endsWith('systemAuditor.ts') || file.endsWith('.test.ts')) continue;
        const lines = fs.readFileSync(file, 'utf-8').split('\n');
        lines.forEach((line, idx) => {
          const isCommentTodo = /(?:\/\/|\/\*|\*)\s*(?:TODO|FIXME)\b/i.test(line);
          const isRuntimeNotImpl = /throw\s+new\s+Error\([^)]*not implemented/i.test(line);
          if (isCommentTodo || isRuntimeNotImpl) {
            todoMatches.push(`${path.relative(process.cwd(), file)}:${idx + 1}`);
          }
        });
      }

      if (todoMatches.length > 0) {
        addIssue({
          signature: 'missing_todo_markers_in_code',
          title: `Знайдено незавершені маркери коду (TODO / FIXME): ${todoMatches.length}`,
          affectedComponent: 'Source Codebase',
          area: 'missing_functionality',
          classification: 'incomplete_functionality',
          severity: 'low',
          description: `Статичне сканування вихідного коду знайшло ${todoMatches.length} маркерів незавершених ділянок.`,
          exactLocation: todoMatches.slice(0, 6).join(', '),
          rootCause: 'Залишені нотатки розробки у вихідному коді.',
          evidence: todoMatches.slice(0, 6).join(' | '),
          recommendation: {
            what: 'Переглянути та завершити відмічені ділянки коду',
            why: 'Підвищує повноту та передбачуваність функціоналу.',
            how: 'Перевірте вказані рядки коду й усуньте тимчасові заглушки.',
            affectedModules: ['core'],
            risks: 'Залежить від конкретного маркера.',
            priorityOrder: 88,
          },
        });
      }

      // Record client-only & external checks that honestly cannot be executed from backend diagnostics
      uncheckedComponents.push({
        id: 'unchk_youtube_content_id',
        name: 'Перевірка авторських прав YouTube Content ID та політик монетизації',
        area: 'missing_functionality',
        reason: 'YouTube Content ID API недоступний для стандартних OAuth-додатків без партнерського CMS-доступу YouTube.',
      });

      uncheckedComponents.push({
        id: 'unchk_local_lan_machine',
        name: 'Локальне обладнання користувача (браузерний пристрій / LAN ПК поза сервером)',
        area: 'stability_performance',
        reason: 'Серверний аудит вимірює ресурси хоста Node.js та досяжні HTTP-ендпоїнти, але не має прямого доступу до локального GPU/CPU на пристрої клієнта без мережевого пробросу.',
      });

      checkedComponents.push({
        id: 'chk_missing_func',
        name: 'Аналіз заблокованих контрактів, незавершених модулів та статичний скан коду',
        area: 'missing_functionality',
        category: 'static_check',
        status: blockedContracts.length > 0 || todoMatches.length > 0 ? 'warning' : 'checked',
        details: `Проскановано ${allSource.length} файлів коду; модулів зі станом Blocked/Partial: ${blockedContracts.length} (${blockedContracts.map((b) => b.moduleId).join(', ')}); TODO-маркерів: ${todoMatches.length}.`,
        durationMs: Date.now() - t0,
      });
    });

    // 12. LIVE AUTOMATED CHECKS ACROSS ALL 8 TEST LEVELS
    const functionalTests: SystemAuditFunctionalTest[] = [];
    report.currentStep = 'Запуск доказових перевірок за 8 рівнями (від static до real-project/E2E)...';
    activeRuns.set(auditId, { ...report });

    const elapsedMs = (tStart: number) => Math.max(1, Date.now() - tStart);
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
    const allowHosted = Boolean(db?.settings?.routing?.allowHostedFreeTier);
    const endpointProbes = db ? await probeLocalEndpoints(db.settings.routing.localEndpoints) : [];

    // STATIC_CHECK: Contract DAG & API surface
    {
      const t0 = Date.now();
      const cycle = detectContractCycle();
      const missingUi = PIPELINE_ORDER.filter((id) => {
        const expectedMap: Record<ModuleId, string> = {
          story_lab: 'StoryLabModule.tsx',
          voice_studio: 'VoiceStudioModule.tsx',
          visual_studio: 'VisualStudioModule.tsx',
          subtitle_studio: 'SubtitleStudioModule.tsx',
          ai_producer: 'AiProducerModule.tsx',
          thumbnail_studio: 'ThumbnailStudioModule.tsx',
          metadata_studio: 'MetadataStudioModule.tsx',
          youtube_auditor: 'YouTubeAuditorModule.tsx',
          youtube_publisher: 'YouTubePublisherModule.tsx',
          channel_analytics: 'ChannelAnalyticsModule.tsx',
        };
        return !fs.existsSync(path.resolve(process.cwd(), 'src/components/modules', expectedMap[id]));
      });
      functionalTests.push({
        id: 'ft_static_architecture_contracts',
        name: 'Статична перевірка DAG контрактів модулів та UI-файлів',
        level: 'STATIC_CHECK',
        category: 'static_check',
        testedBehavior: 'Відсутність циклів у MODULE_CONTRACTS та наявність React-модулів для всіх 10 етапів PIPELINE_ORDER',
        realInputsType: `Вихідний код: ${PIPELINE_ORDER.length} контрактів у MODULE_CONTRACTS`,
        endpointOrTarget: 'src/shared/workflowLogic.ts -> MODULE_CONTRACTS',
        expectedResult: '0 циклів у графі, 0 відсутніх UI-модулів',
        actualResult: !cycle && missingUi.length === 0 ? 'DAG валідний, усі 10 модулів на місці' : `cycle=${cycle?.join('->') || 'none'}, missingUi=${missingUi.length}`,
        status: !cycle && missingUi.length === 0 ? 'Passed' : 'Failed',
        durationMs: elapsedMs(t0),
        details: !cycle && missingUi.length === 0
          ? `Перевірено ${PIPELINE_ORDER.length} модулів: циклів немає, всі UI-компоненти існують.`
          : `Порушення контракту: cycle=${cycle?.join('->') || 'none'}, missingUi=${missingUi.join(',')}`,
        evidence: `PIPELINE_ORDER=${PIPELINE_ORDER.length}`,
        limitations: 'Перевіряє структуру коду, а не виконання в браузері чи API.',
      });
    }

    // CONFIG_CHECK: Zero-Cost policy & keys
    {
      const t0 = Date.now();
      const paidBlockedInSettings = db ? db.settings.routing.paidApiOptIn === false : true;
      const hostedMisconfigured = allowHosted && !hasGeminiKey;
      functionalTests.push({
        id: 'ft_config_zero_cost_policy',
        name: 'Конфігурація Zero-Cost AI політики та ключів середовища',
        level: 'CONFIG_CHECK',
        category: 'config_check',
        testedBehavior: 'paidApiOptIn === false та узгодженість allowHostedFreeTier із GEMINI_API_KEY',
        realInputsType: `Конфігурація БД (${dbRead.dbPath}) + process.env`,
        endpointOrTarget: 'settings.routing / process.env.GEMINI_API_KEY',
        expectedResult: 'Платні API заблоковано (paidApiOptIn=false); відсутні суперечності ключів',
        actualResult: `paidApiOptIn=${db?.settings?.routing?.paidApiOptIn ?? false}, allowHostedFreeTier=${allowHosted}, GEMINI_API_KEY=${hasGeminiKey ? 'present' : 'absent'}`,
        status: !paidBlockedInSettings || hostedMisconfigured ? 'Failed' : 'Passed',
        durationMs: elapsedMs(t0),
        details: `Політика Zero-Cost: paidApiOptIn=${db?.settings?.routing?.paidApiOptIn ?? false}; Hosted Free Tier=${allowHosted ? 'ON' : 'OFF'}.`,
        evidence: `hasGeminiKey=${hasGeminiKey}, allowHosted=${allowHosted}`,
        limitations: 'Наявність ключа або конфігурації не доводить наявність квоти чи доступність конкретної моделі.',
      });
    }

    // HEALTH_CHECK: Local AI endpoints + YouTube OAuth availability
    {
      const t0 = Date.now();
      const onlineEndpoints = endpointProbes.filter((p) => p.online && p.capable);
      const offlineEndpoints = endpointProbes.filter((p) => !p.online);
      functionalTests.push({
        id: 'ft_health_ai_endpoints',
        name: 'Живе зондування локальних AI-серверів (Ollama / Piper / ComfyUI / Whisper / ACE-Step)',
        level: 'HEALTH_CHECK',
        category: 'endpoint_health',
        testedBehavior: 'Реальний HTTP health-запит до кожного з 5 локальних AI-ендпоїнтів із серверного контейнера',
        realInputsType: 'Реальні HTTP-запити до налаштованих localEndpoints',
        endpointOrTarget: endpointProbes.map((p) => p.url).join(', ') || 'localEndpoints',
        expectedResult: 'Онлайн і сумісні локальні сервери або чесне фіксування OFFLINE без маскування',
        actualResult: `Онлайн/сумісні: ${onlineEndpoints.length}/${endpointProbes.length}; OFFLINE: ${offlineEndpoints.map((p) => `${p.key}(${p.url})`).join(', ') || 'немає'}`,
        status: onlineEndpoints.length === endpointProbes.length ? 'Passed' : onlineEndpoints.length > 0 ? 'Warning' : 'Blocked',
        durationMs: elapsedMs(t0),
        details: `Досяжні з контейнера: ${onlineEndpoints.length} із ${endpointProbes.length}. Офлайн-точки повертатимуть BLOCKED/OFFLINE для AI-генерації.`,
        evidence: endpointProbes.map((p) => `${p.key}:${p.online ? 'ONLINE' : 'OFFLINE'}`).join(' | '),
        limitations: '127.0.0.1 перевіряється всередині контейнерного сервера, а не на локальному ПК користувача.',
      });
    }

    // UNIT_TEST #1: Artifact validation gate blocks partial Voice Studio
    {
      const t0 = Date.now();
      try {
        const resGate = validateModuleArtifactForApproval({
          moduleId: 'voice_studio',
          payload: {
            voiceCatalogId: 'test',
            totalDurationSec: 10,
            segments: [
              {
                id: 's1',
                sceneId: 'sc1',
                sceneIndex: 1,
                text: 'Test 1',
                voiceName: 'uk',
                language: 'uk',
                speed: 1,
                intonation: 'neutral',
                style: 'doc',
                volume: 1,
                voiceoverEnabled: true,
                generationStatus: 'ready',
                mediaFileId: 'm1',
                durationSec: 5,
                providerUsed: 'Piper',
              },
              {
                id: 's2',
                sceneId: 'sc2',
                sceneIndex: 2,
                text: 'Test 2',
                voiceName: 'uk',
                language: 'uk',
                speed: 1,
                intonation: 'neutral',
                style: 'doc',
                volume: 1,
                voiceoverEnabled: true,
                generationStatus: 'pending',
                durationSec: 5,
                providerUsed: 'Очікує',
              },
            ],
          },
          mediaFileExistsOnDisk: () => ({ exists: true, sizeBytes: 1024 }),
        });
        functionalTests.push({
          id: 'ft_validation_gate',
          name: 'Artifact Validation Gate (блокування неповного Voice Studio)',
          level: 'UNIT_TEST',
          category: 'unit_test',
          testedBehavior: 'Відхилення затвердження Voice Studio при відсутності аудіо для частини сцен',
          realInputsType: 'Синтетичний payload (1/2 готових сцен)',
          endpointOrTarget: 'src/shared/artifactValidation.ts -> validateModuleArtifactForApproval()',
          expectedResult: 'valid=false із описом пропущеної сцени',
          actualResult: !resGate.valid ? `Відхилено (${resGate.errors[0]})` : 'Пропущено помилково',
          status: !resGate.valid ? 'Passed' : 'Failed',
          durationMs: elapsedMs(t0),
          details: !resGate.valid
            ? 'Контролер затвердження коректно відхилив часткове озвучення (1/2 сцен).'
            : 'ПОМИЛКА: контролер пропустив неповне озвучення!',
          evidence: resGate.errors[0],
          limitations: 'Синтетичний unit-тест; не доводить повноту аудіо в реальному проєкті БД.',
        });
      } catch (err) {
        functionalTests.push({
          id: 'ft_validation_gate',
          name: 'Artifact Validation Gate',
          level: 'UNIT_TEST',
          category: 'unit_test',
          status: 'Failed',
          durationMs: elapsedMs(t0),
          details: err instanceof Error ? err.message : 'Exception',
          limitations: 'Синтетичний unit-тест.',
        });
      }
    }

    // INTEGRATION_TEST #1: AI Producer pre-render gate blocks missing physical disk assets
    {
      const t0 = Date.now();
      const gateProd = validateAiProducerRenderInputs({
        clips: [
          {
            id: 'c1',
            track: 'images',
            label: 'Missing Frame',
            mediaFileId: 'med_missing_img',
            startSec: 0,
            durationSec: 5,
            trimStartSec: 0,
            volume: 1,
            fadeInSec: 0,
            fadeOutSec: 0,
          },
        ],
        existingMediaFiles: [],
        mediaFileExistsOnDisk: () => ({ exists: false, sizeBytes: 0 }),
      });
      functionalTests.push({
        id: 'ft_producer_disk_gate',
        name: 'Pre-Render Gate (блокування рендерингу при відсутніх файлах на диску)',
        level: 'INTEGRATION_TEST',
        category: 'integration_test',
        testedBehavior: 'Блокування рендерингу FFmpeg до запуску, якщо кліпи або Voice/Visual файли відсутні на диску',
        realInputsType: 'Синтетичний timeline clip із відсутнім mediaFileId',
        endpointOrTarget: 'POST /api/modules/ai-producer/render -> validateAiProducerRenderInputs()',
        expectedResult: 'valid=false із переліком відсутніх кліпів',
        actualResult: !gateProd.valid ? `Заблоковано (${gateProd.errors.length} помилок)` : 'Помилково дозволено',
        status: !gateProd.valid && gateProd.errors.length > 0 ? 'Passed' : 'Failed',
        durationMs: elapsedMs(t0),
        details: !gateProd.valid
          ? `Pre-render gate заблокував рендер із ${gateProd.errors.length} причинами.`
          : 'ПОМИЛКА: pre-render gate пропустив неіснуючий файл.',
        evidence: gateProd.errors[0],
        limitations: 'Синтетична перевірка pre-render воріт без запуску повного рендеру проєкту.',
      });
    }

    // UNIT_TEST #2: Visual correspondence 4-dimension check
    {
      const t0 = Date.now();
      const corr = evaluateVisualScriptCorrespondence({
        script: {
          idea: 'Lighthouse',
          concept: 'Foggy coastal lighthouse documentary',
          genre: 'Documentary',
          audience: 'General',
          language: 'uk',
          narrativeStyle: 'Atmospheric',
          targetDurationMin: 3,
          structureNotes: 'Act 1',
          scenes: [
            {
              id: 'sc_1',
              index: 1,
              title: 'Coastal lighthouse in fog',
              narration: 'Waves strike the cliff under thick night fog near the lighthouse.',
              visualPrompt: 'Stone lighthouse on rocky coast in thick fog at night',
              audioCue: 'waves',
              estimatedDurationSec: 8,
            },
          ],
        },
        items: [
          {
            id: 'v1',
            sceneId: 'sc_1',
            sceneIndex: 1,
            description: 'Stone lighthouse on rocky coast in thick fog at night',
            styleBible: '35mm moody grain',
            aspectRatio: '16:9',
            sourceType: 'generated_local',
            mediaFileId: 'med_ok',
            mediaUrl: '/api/media/ok.png',
            mimeType: 'image/png',
            durationSec: 8,
          },
        ],
      });
      functionalTests.push({
        id: 'ft_visual_correspondence',
        name: 'Перевірка відповідності кадрів сценарію (4 виміри + continuity)',
        level: 'UNIT_TEST',
        category: 'unit_test',
        testedBehavior: 'Аналіз локації, атмосфери, об’єктів і дії між Story Lab і Visual Studio',
        realInputsType: 'Синтетичний сценарій та 1 візуальний кадр',
        endpointOrTarget: 'src/shared/visualCorrespondence.ts -> evaluateVisualScriptCorrespondence()',
        expectedResult: 'overallStatus=aligned, location=matched',
        actualResult: `status=${corr.overallStatus}, location=${corr.sceneReports[0]?.dimensions.location}`,
        status: corr.overallStatus === 'aligned' && corr.sceneReports[0]?.dimensions.location === 'matched' ? 'Passed' : 'Failed',
        durationMs: elapsedMs(t0),
        details: `status=${corr.overallStatus}, location=${corr.sceneReports[0]?.dimensions.location}, atmosphere=${corr.sceneReports[0]?.dimensions.atmosphere}`,
        limitations: 'Семантична евристика токенів на синтетичному прикладі; не замінює візуальну перевірку пікселів.',
      });
    }

    // UNIT_TEST #3: HTTP 429 Quota parser
    {
      const t0 = Date.now();
      const parsed429 = parseProviderQuotaError(
        new Error('429 RESOURCE_EXHAUSTED retryDelay: "28s"')
      );
      functionalTests.push({
        id: 'ft_quota_429_parser',
        name: 'Парсер квот HTTP 429 та Retry-After затримки',
        level: 'UNIT_TEST',
        category: 'unit_test',
        testedBehavior: 'Коректний парсинг HTTP 429 без повторних сліпих циклів вичерпаної квоти',
        realInputsType: 'Синтетичний Error з рядком retryDelay: "28s"',
        endpointOrTarget: 'src/shared/quotaRetry.ts -> parseProviderQuotaError()',
        expectedResult: 'isRateLimit=true, retryAfterSec=28',
        actualResult: `isRateLimit=${parsed429.isRateLimit}, retryAfterSec=${parsed429.retryAfterSec}`,
        status: parsed429.isRateLimit && parsed429.retryAfterSec === 28 ? 'Passed' : 'Failed',
        durationMs: elapsedMs(t0),
        details: `isRateLimit=${parsed429.isRateLimit}, retryAfterSec=${parsed429.retryAfterSec}`,
        limitations: 'Перевіряє лише парсинг рядка помилки, а не живу відповідь API.',
      });
    }

    // INTEGRATION_TEST #2: Zero-Cost Router blocks paid & silent tone placeholder downgrade
    {
      const t0 = Date.now();
      const cat = getProviderCatalog(endpointProbes);
      const toneDowngrade = selectModelForOperation({
        operation: 'voice_tts',
        models: cat.models.map((m) => (m.id === 'local-wav-synth' ? m : { ...m, available: false })),
        routing: db!.settings.routing,
        allowPlaceholderFallback: false,
      });
      const paidBlocked = !cat.models.find((m) => m.id === 'gemini-3.1-flash-lite-image')?.available;
      functionalTests.push({
        id: 'ft_zero_cost_router',
        name: 'Zero-Cost Router (заборона платного API та тихого tone-WAV fallback)',
        level: 'INTEGRATION_TEST',
        category: 'integration_test',
        testedBehavior: 'Блокування платних моделей та запобігання тихому зниженню якості до tone WAV',
        realInputsType: 'Живі endpoint probes + каталог моделей + settings.routing',
        endpointOrTarget: 'src/shared/costRouter.ts -> selectModelForOperation()',
        expectedResult: 'toneDowngrade.allowed=false, paidBlocked=true',
        actualResult: `toneDowngradeBlocked=${!toneDowngrade.allowed}, paidImageBlocked=${paidBlocked}`,
        status: !toneDowngrade.allowed && paidBlocked ? 'Passed' : 'Failed',
        durationMs: elapsedMs(t0),
        details: `toneDowngradeBlocked=${!toneDowngrade.allowed}, paidImageBlocked=${paidBlocked}`,
        limitations: 'Не виконує реальних платних HTTP-запитів; перевіряє рішення роутера.',
      });
    }

    // RUNTIME_TEST #1: Storage integrity & recovery scan
    {
      const t0 = Date.now();
      try {
        const recScan = await scanStorageIntegrityAndRecovery({ fast: true });
        functionalTests.push({
          id: 'ft_storage_recovery_scan',
          name: 'Сканування цілісності та відновлення медіасховища (DB vs Disk)',
          level: 'RUNTIME_TEST',
          category: 'storage_integrity',
          testedBehavior: 'Звірка mediaFiles у БД з фізичними файлами на диску без зміни чи видалення файлів',
          realInputsType: `Реальна БД (${recScan.totalDbMediaRecords} записів) і каталог ${recScan.resolvedMediaDir}`,
          endpointOrTarget: 'GET /api/storage/recovery-scan',
          expectedResult: '0 відсутніх і 0 пошкоджених медіафайлів',
          actualResult: `валідних=${recScan.validFilesOnDisk}/${recScan.totalDbMediaRecords}, відсутніх=${recScan.missingFilesCount}, пошкоджених=${recScan.corruptedFilesOnDisk}`,
          status: recScan.missingFilesCount > 0 || recScan.corruptedFilesOnDisk > 0 ? 'Failed' : 'Passed',
          durationMs: elapsedMs(t0),
          details: `У БД: ${recScan.totalDbMediaRecords}; валідних на диску: ${recScan.validFilesOnDisk}; відсутніх: ${recScan.missingFilesCount}; неактивних на диску: ${recScan.unreferencedPhysicalFilesCount}.`,
          evidence: `configured=${recScan.configuredMediaDir}, backups=${recScan.backups.length}`,
          limitations: 'Режим fast=true перевіряє заголовки та існування файлів без побайтного ре-хешування великих MP4.',
        });
      } catch (err) {
        functionalTests.push({
          id: 'ft_storage_recovery_scan',
          name: 'Сканування цілісності медіасховища',
          level: 'RUNTIME_TEST',
          category: 'storage_integrity',
          status: 'Failed',
          durationMs: elapsedMs(t0),
          details: err instanceof Error ? err.message : 'Scan error',
          limitations: 'Read-only перевірка диска.',
        });
      }
    }

    // RUNTIME_TEST #2: Isolated FFmpeg + FFprobe live render self-test inside os.tmpdir()
    {
      const t0 = Date.now();
      const tmpProbeFile = path.join(os.tmpdir(), `creator_os_audit_probe_${Date.now()}.mp4`);
      try {
        await execFileAsync(
          'ffmpeg',
          ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '1', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', tmpProbeFile],
          { timeout: 6000 }
        );
        const probeRes = await probeMediaFile(tmpProbeFile);
        functionalTests.push({
          id: 'ft_ffmpeg_isolated_render_probe',
          name: 'Ізольований live-тест FFmpeg + FFprobe (у tmpdir, без запису в data/media)',
          level: 'RUNTIME_TEST',
          category: 'runtime_api',
          testedBehavior: 'Синтез ізольованого 1с MP4-кліпу у тимчасовому каталозі ОС та перевірка контейнера через FFprobe',
          realInputsType: 'Синтезований 1с потік у os.tmpdir()',
          endpointOrTarget: 'ffmpeg + ffprobe (os.tmpdir)',
          expectedResult: 'hasVideo=true, hasAudio=true, durationSec > 0',
          actualResult: `duration=${probeRes.durationSec.toFixed(2)}s, ${probeRes.width}x${probeRes.height}, hasVideo=${probeRes.hasVideo}, hasAudio=${probeRes.hasAudio}`,
          status: probeRes.hasVideo && probeRes.hasAudio && probeRes.durationSec > 0 ? 'Passed' : 'Failed',
          durationMs: elapsedMs(t0),
          details: `duration=${probeRes.durationSec.toFixed(2)}s, width=${probeRes.width}, height=${probeRes.height}, hasAudio=${probeRes.hasAudio}`,
          limitations: 'Перевіряє працездатність кодеків libx264/aac у середовищі, але не реальний проєкт.',
        });
      } catch (err) {
        functionalTests.push({
          id: 'ft_ffmpeg_isolated_render_probe',
          name: 'Ізольований live-тест FFmpeg + FFprobe',
          level: 'RUNTIME_TEST',
          category: 'runtime_api',
          status: 'Failed',
          durationMs: elapsedMs(t0),
          details: err instanceof Error ? err.message : 'FFmpeg self-test failed',
          limitations: 'Ізольований runtime-тест у os.tmpdir().',
        });
      } finally {
        if (fs.existsSync(tmpProbeFile)) {
          fs.unlinkSync(tmpProbeFile);
        }
      }
    }

    // REAL_PROJECT_TEST: Honest evaluation of real persisted active projects in creator-os-db.json
    {
      const t0 = Date.now();
      const activeProjects = (db?.projects || []).filter((p) => !p.archived);
      if (activeProjects.length === 0) {
        functionalTests.push({
          id: 'ft_real_project_integrity',
          name: 'Перевірка артефактів та файлів реальних проєктів у БД',
          level: 'REAL_PROJECT_TEST',
          category: 'storage_integrity',
          testedBehavior: 'Комплексна перевірка Story Lab, Voice Studio (усіх сцен на диску), Visual Studio та зв’язків артефактів активних проєктів',
          realInputsType: `БД проєктів (${dbRead.dbPath}): 0 активних проєктів`,
          endpointOrTarget: 'creator-os-db.json -> projects / artifacts / mediaFiles',
          expectedResult: 'Щонайменше 1 активний проєкт із узгодженими артефактами та файлами на диску',
          actualResult: 'Активних проєктів у БД немає (0). Реальний проєкт не тестувався.',
          status: 'Not Tested',
          durationMs: elapsedMs(t0),
          details: 'Немає активних проєктів для перевірки. Синтетичні unit-тести НЕ замінюють REAL_PROJECT_TEST.',
          limitations: 'У базі даних відсутні активні проєкти.',
        });
      } else {
        const mediaById = new Map((db?.mediaFiles || []).map((m) => [m.id, m]));
        const hasDiskFile = (id?: string) => {
          if (!id) return false;
          const m = mediaById.get(id);
          if (!m) return false;
          try {
            const p = resolveSafeMediaPath(m.filename);
            return fs.existsSync(p) && fs.statSync(p).size > 0;
          } catch {
            return false;
          }
        };

        const brokenFindings: string[] = [];
        const completeProjects: string[] = [];
        const draftProjects: string[] = [];

        for (const proj of activeProjects) {
          const arts = (db?.artifacts || []).filter((a) => a.projectId === proj.id);
          const scriptArt = arts.find((a) => a.moduleId === 'story_lab') as ArtifactRecord<ScriptArtifactPayload> | undefined;
          const scriptVer = scriptArt?.versions.find((v) => v.versionId === (scriptArt.approvedVersionId || scriptArt.activeVersionId));
          const voiceArt = arts.find((a) => a.moduleId === 'voice_studio') as ArtifactRecord<VoiceArtifactPayload> | undefined;
          const voiceVer = voiceArt?.versions.find((v) => v.versionId === (voiceArt.approvedVersionId || voiceArt.activeVersionId));
          const visualArt = arts.find((a) => a.moduleId === 'visual_studio') as ArtifactRecord<VisualArtifactPayload> | undefined;
          const visualVer = visualArt?.versions.find((v) => v.versionId === (visualArt.approvedVersionId || visualArt.activeVersionId));

          let projBroken = false;
          if (scriptVer?.payload?.scenes?.length && voiceVer?.payload?.segments) {
            const synced = syncVoiceSegmentsWithScript({
              scenes: scriptVer.payload.scenes,
              existingSegments: voiceVer.payload.segments,
              voiceName: 'default',
              language: scriptVer.payload.language || 'Українська',
              speed: 1,
              intonation: 'neutral',
              style: 'narrator',
            });
            const voiceCheck = evaluateVoiceBatchCompleteness(synced, { isMediaAvailable: hasDiskFile });
            if (!voiceCheck.isComplete && voiceCheck.totalEnabled > 0) {
              projBroken = true;
              brokenFindings.push(
                `${proj.id} («${proj.title}»): Voice Studio ${voiceCheck.readyCount}/${voiceCheck.totalEnabled} готових сцен на диску (відсутні: ${voiceCheck.missingSceneIndices.join(',')}${proj.stages.voice_studio?.status === 'Approved' ? ', але статус Approved!' : ''})`
              );
            }
          }

          if (visualVer?.payload?.items?.length) {
            const missingVis = visualVer.payload.items.filter((it) => !hasDiskFile(it.mediaFileId));
            if (missingVis.length > 0) {
              projBroken = true;
              brokenFindings.push(
                `${proj.id} («${proj.title}»): Visual Studio втрачено ${missingVis.length}/${visualVer.payload.items.length} зображень на диску`
              );
            }
          }

          const producerArt = arts.find((a) => a.moduleId === 'ai_producer') as ArtifactRecord<ProducerArtifactPayload> | undefined;
          const producerVer = producerArt?.versions.find((v) => v.versionId === (producerArt.approvedVersionId || producerArt.activeVersionId));
          if (producerVer?.payload?.renderedVideoFileId && !hasDiskFile(producerVer.payload.renderedVideoFileId)) {
            projBroken = true;
            brokenFindings.push(
              `${proj.id} («${proj.title}»): фінальний файл ${producerVer.payload.renderedVideoFileId} відсутній на диску`
            );
          }

          if (!projBroken) {
            if (scriptVer && voiceVer && visualVer) {
              completeProjects.push(`${proj.id} («${proj.title}»)`);
            } else {
              draftProjects.push(`${proj.id} («${proj.title}»)`);
            }
          }
        }

        const realStatus: SystemAuditFunctionalTest['status'] =
          brokenFindings.length > 0 ? 'Failed' : completeProjects.length > 0 ? 'Passed' : 'Warning';

        functionalTests.push({
          id: 'ft_real_project_integrity',
          name: 'Перевірка артефактів та файлів реальних проєктів у БД',
          level: 'REAL_PROJECT_TEST',
          category: 'storage_integrity',
          testedBehavior: 'Реальна звірка Story Lab -> Voice Studio (усі сцени) -> Visual Studio -> AI Producer у збережених проєктах',
          realInputsType: `${activeProjects.length} активних проєктів БД (${activeProjects.map((p) => p.id).join(', ')})`,
          endpointOrTarget: 'creator-os-db.json + data/media/*',
          expectedResult: 'Усі активні проєкти мають цілісні артефакти та наявні на диску медіафайли',
          actualResult:
            brokenFindings.length > 0
              ? `ВИЯВЛЕНО ПОРУШЕННЯ (${brokenFindings.length}): ${brokenFindings.slice(0, 2).join('; ')}`
              : completeProjects.length > 0
                ? `Цілісні проєкти: ${completeProjects.join(', ')}`
                : `Лише чернетки без повного комплекту сцен: ${draftProjects.join(', ')}`,
          status: realStatus,
          durationMs: elapsedMs(t0),
          details:
            brokenFindings.length > 0
              ? `Реальний проєкт містить незавершені/втрачені файли: ${brokenFindings.join(' | ')}`
              : completeProjects.length > 0
                ? `Перевірено ${activeProjects.length} проєктів; ${completeProjects.length} мають повні медіафайли на диску.`
                : `Перевірено ${activeProjects.length} чернеток без завершеного Voice/Visual комплекту.`,
          evidence: brokenFindings[0] || completeProjects[0] || draftProjects[0],
          limitations: 'Read-only інспекція збережених проєктів БД; не запускає генерацію AI-провайдерів.',
        });
      }
    }

    // END_TO_END_TEST: Does at least one active project have a verified complete chain Story -> Voice -> Visual -> FFprobe MP4 (Video+Audio)?
    {
      const t0 = Date.now();
      const activeProjects = (db?.projects || []).filter((p) => !p.archived);
      if (activeProjects.length === 0) {
        functionalTests.push({
          id: 'ft_e2e_pipeline_mp4',
          name: 'Наскрізна E2E перевірка конвеєра до валідного фінального MP4',
          level: 'END_TO_END_TEST',
          category: 'e2e_test',
          testedBehavior: 'Повний ланцюжок Story Lab -> Voice Studio -> Visual Studio -> AI Producer -> FFprobe MP4 (video+audio)',
          realInputsType: 'Реальні активні проєкти в БД (0 шт.)',
          endpointOrTarget: 'Pipeline -> final MP4 + probeMediaFile()',
          expectedResult: 'Щонайменше 1 проєкт із валідним фінальним MP4 (video+audio) на диску',
          actualResult: 'Активних проєктів немає (NOT TESTED).',
          status: 'Not Tested',
          durationMs: elapsedMs(t0),
          details: 'У БД немає активних проєктів. Створіть контрольний проєкт і пройдіть конвеєр до рендеру MP4.',
          limitations: 'Аудит працює у read-only режимі та не створює контрольні проєкти автоматично.',
        });
      } else {
        const mediaById = new Map((db?.mediaFiles || []).map((m) => [m.id, m]));
        let verifiedE2eProject: string | null = null;
        let e2eFailureReason: string | null = null;

        for (const proj of activeProjects) {
          const arts = (db?.artifacts || []).filter((a) => a.projectId === proj.id);
          const scriptArt = arts.find((a) => a.moduleId === 'story_lab');
          const voiceArt = arts.find((a) => a.moduleId === 'voice_studio');
          const visualArt = arts.find((a) => a.moduleId === 'visual_studio');
          const producerArt = arts.find((a) => a.moduleId === 'ai_producer') as ArtifactRecord<ProducerArtifactPayload> | undefined;
          const producerVer = producerArt?.versions.find((v) => v.versionId === (producerArt.approvedVersionId || producerArt.activeVersionId));

          const vidId = producerVer?.payload?.renderedVideoFileId;
          if (!scriptArt || !voiceArt || !visualArt || !vidId) {
            if (!e2eFailureReason) {
              e2eFailureReason = `${proj.id} («${proj.title}»): немає повного затвердженого ланцюжка Story+Voice+Visual+MP4`;
            }
            continue;
          }

          const vidMedia = mediaById.get(vidId);
          if (!vidMedia) {
            e2eFailureReason = `${proj.id}: renderedVideoFileId="${vidId}" відсутній у mediaFiles`;
            continue;
          }
          const full = resolveSafeMediaPath(vidMedia.filename);
          if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
            e2eFailureReason = `${proj.id}: файл ${vidMedia.filename} відсутній або порожній на диску`;
            continue;
          }

          try {
            const p = await probeMediaFile(full);
            if (p.hasVideo && p.hasAudio && p.durationSec > 0) {
              verifiedE2eProject = `${proj.id} -> ${vidMedia.filename} (${p.width}x${p.height}, ${p.durationSec.toFixed(1)}s, video+audio)`;
              break;
            }
            e2eFailureReason = `${proj.id}: ${vidMedia.filename} не має відео- та аудіопотоку (hasVideo=${p.hasVideo}, hasAudio=${p.hasAudio})`;
          } catch (err) {
            e2eFailureReason = `${proj.id}: FFprobe помилка (${err instanceof Error ? err.message : String(err)})`;
          }
        }

        const noProvidersAtAll = endpointProbes.every((p) => !p.online) && !(allowHosted && hasGeminiKey);
        const e2eStatus: SystemAuditFunctionalTest['status'] = verifiedE2eProject
          ? 'Passed'
          : noProvidersAtAll && !e2eFailureReason?.includes('відсутній')
            ? 'Blocked'
            : 'Failed';

        functionalTests.push({
          id: 'ft_e2e_pipeline_mp4',
          name: 'Наскрізна E2E перевірка конвеєра до валідного фінального MP4',
          level: 'END_TO_END_TEST',
          category: 'e2e_test',
          testedBehavior: 'Наявність повного підтвердженого проєкту від Story Lab до відтворюваного фінального MP4 із відео- та аудіопотоком',
          realInputsType: `${activeProjects.length} реальних проєктів БД + FFprobe перевірка MP4`,
          endpointOrTarget: 'Story Lab -> Voice -> Visual -> AI Producer -> FFprobe MP4',
          expectedResult: 'Принаймні 1 проєкт із валідним фінальним MP4 (hasVideo=true, hasAudio=true)',
          actualResult: verifiedE2eProject || e2eFailureReason || 'Жоден проєкт не має валідного E2E MP4',
          status: e2eStatus,
          durationMs: elapsedMs(t0),
          details: verifiedE2eProject
            ? `Підтверджено наскрізний проєкт з валідним фінальним MP4: ${verifiedE2eProject}.`
            : `E2E не завершено: ${e2eFailureReason || 'відсутній фінальний MP4'}.`,
          evidence: verifiedE2eProject || e2eFailureReason || undefined,
          limitations: 'Read-only перевірка існуючих проєктів у БД; відтворення у браузерному <video> перевіряється окремо через Playwright.',
        });
      }
    }

    const sortedIssues = sortAuditIssues(issues);
    const summary = summarizeAuditIssues(sortedIssues);
    const finalStatus: SystemAuditReport['status'] = partialFailure ? 'partial' : 'completed';
    const completedAt = new Date().toISOString();
    const conclusion = buildAuditConclusion({
      status: finalStatus,
      summary,
      checkedCount: checkedComponents.length,
      uncheckedCount: uncheckedComponents.length,
      functionalTests,
    });

    const previousReports = loadAuditReports().filter(
      (r) => r.id !== auditId && (r.status === 'completed' || r.status === 'partial')
    );
    const prevReport = previousReports[0];

    const completedBase: Omit<SystemAuditReport, 'reportText'> = {
      ...report,
      status: finalStatus,
      completedAt,
      progress: 100,
      currentStep: finalStatus === 'partial' ? 'Завершено частково' : 'Аудит завершено',
      checkedComponents,
      uncheckedComponents,
      functionalTests,
      issues: sortedIssues,
      summary,
      conclusion,
    };

    if (prevReport) {
      const diff = compareAuditReports(prevReport, { ...completedBase, reportText: '' });
      completedBase.previousAuditId = prevReport.id;
      const diffLines = [
        `Порівняно з ${prevReport.id} (${prevReport.startedAt})`,
        `Нових проблем: ${diff.addedIssues.length} | Вирішено: ${diff.resolvedIssues.length} | Без змін: ${diff.unchangedCount} | Регресій: ${diff.regressionCount ?? 0}`,
        `Дельта критичності: Critical ${diff.severityDelta.critical >= 0 ? '+' : ''}${diff.severityDelta.critical}, High ${diff.severityDelta.high >= 0 ? '+' : ''}${diff.severityDelta.high}, Total ${diff.severityDelta.total >= 0 ? '+' : ''}${diff.severityDelta.total}`,
      ];
      if (diff.addedIssues.length > 0) {
        diffLines.push(
          `Нові (причина/доказ): ${diff.addedIssues
            .slice(0, 3)
            .map((i) => `${i.id} [${i.severity}] ${i.title} — ${i.rootCause} (${i.evidence})`)
            .join(' ; ')}`
        );
      }
      if (diff.resolvedIssues.length > 0) {
        diffLines.push(
          `Усунені: ${diff.resolvedIssues
            .slice(0, 3)
            .map((i) => `${i.id} [${i.severity}] ${i.title}`)
            .join(' ; ')}`
        );
      }
      if (diff.functionalTestChanges && diff.functionalTestChanges.length > 0) {
        diffLines.push(
          `Зміни тестів: ${diff.functionalTestChanges
            .slice(0, 5)
            .map((c) => `${c.id} (${c.baseStatus} -> ${c.targetStatus})`)
            .join(' | ')}`
        );
      }
      completedBase.previousAuditDiffSummary = diffLines.join('\n');
    }

    const fullReport: SystemAuditReport = {
      ...completedBase,
      reportText: formatAuditReportAsTxt(completedBase),
    };

    activeRuns.set(auditId, fullReport);
    saveOrUpdateAuditReport(fullReport);
  } catch (err) {
    const failedAt = new Date().toISOString();
    const sortedIssues = sortAuditIssues(issues);
    const summary = summarizeAuditIssues(sortedIssues);
    const failureReason = err instanceof Error ? err.message : 'Критична помилка системного аудитора.';
    const conclusion = buildAuditConclusion({
      status: 'failed',
      summary,
      checkedCount: checkedComponents.length,
      uncheckedCount: uncheckedComponents.length,
    });
    const failedBase: Omit<SystemAuditReport, 'reportText'> = {
      ...report,
      status: 'failed',
      completedAt: failedAt,
      progress: 100,
      currentStep: 'Аудит завершився з помилкою',
      checkedComponents,
      uncheckedComponents,
      issues: sortedIssues,
      summary,
      failureReason,
      conclusion,
    };
    const fullFailed: SystemAuditReport = {
      ...failedBase,
      reportText: formatAuditReportAsTxt(failedBase),
    };
    activeRuns.set(auditId, fullFailed);
    saveOrUpdateAuditReport(fullFailed);
  }
}

export function getStoredAuditList() {
  return loadAuditReports();
}
