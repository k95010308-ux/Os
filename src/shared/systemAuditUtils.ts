import {
  AuditTestLevel,
  SystemAuditArea,
  SystemAuditClassification,
  SystemAuditComparison,
  SystemAuditFunctionalTest,
  SystemAuditFunctionalTestDelta,
  SystemAuditIssue,
  SystemAuditReport,
  SystemAuditSeverity,
  SystemAuditSummaryCounts,
} from './contracts';

export const AUDIT_SCOPE_AREAS: SystemAuditArea[] = [
  'architecture',
  'module_exchange',
  'frontend',
  'backend',
  'api_integrations',
  'ai_providers',
  'storage',
  'artifact_transfer',
  'ai_workflows',
  'stability_performance',
  'missing_functionality',
];

export const AUDIT_AREA_LABELS: Record<SystemAuditArea, string> = {
  architecture: 'Архітектура та незалежність модулів',
  module_exchange: 'Комунікація та обмін даними між модулями',
  frontend: 'Frontend, UI, навігація та сценарії',
  backend: 'Backend-сервіси та бізнес-логіка',
  api_integrations: 'API-інтеграції та зовнішні сервіси',
  ai_providers: 'AI-провайдери, доступність моделей і конфігурація',
  storage: 'Сховище даних, історія проєктів та файли',
  artifact_transfer: 'Передача артефактів між модулями',
  ai_workflows: 'AI-воркфлоу генерації та їх виконання',
  stability_performance: 'Стабільність, продуктивність та інфраструктура',
  missing_functionality: 'Відсутня або неповна функціональність',
};

export const AUDIT_TEST_LEVEL_LABELS: Record<AuditTestLevel, string> = {
  STATIC_CHECK: 'STATIC_CHECK (код / контракти)',
  CONFIG_CHECK: 'CONFIG_CHECK (конфігурація / ключі)',
  HEALTH_CHECK: 'HEALTH_CHECK (доступність endpoint)',
  UNIT_TEST: 'UNIT_TEST (ізольована логіка)',
  INTEGRATION_TEST: 'INTEGRATION_TEST (взаємодія модулів)',
  RUNTIME_TEST: 'RUNTIME_TEST (жива операція в середовищі)',
  REAL_PROJECT_TEST: 'REAL_PROJECT_TEST (артефакти реального проєкту)',
  END_TO_END_TEST: 'END_TO_END_TEST (повний цикл до фінального MP4)',
};

export function inferAuditTestLevel(test: SystemAuditFunctionalTest): AuditTestLevel {
  if (test.level) return test.level;
  switch (test.category) {
    case 'static_check':
    case 'architecture':
      return 'STATIC_CHECK';
    case 'config_check':
      return 'CONFIG_CHECK';
    case 'endpoint_health':
    case 'live_probe':
      return 'HEALTH_CHECK';
    case 'unit_test':
      return 'UNIT_TEST';
    case 'integration_test':
      return 'INTEGRATION_TEST';
    case 'runtime_api':
    case 'storage_integrity':
    case 'functional_test':
      return 'RUNTIME_TEST';
    case 'e2e_test':
      return 'END_TO_END_TEST';
    default:
      return 'UNIT_TEST';
  }
}

export function isRealOrE2ETest(test: SystemAuditFunctionalTest): boolean {
  const lvl = inferAuditTestLevel(test);
  return lvl === 'REAL_PROJECT_TEST' || lvl === 'END_TO_END_TEST';
}

export const SEVERITY_ORDER: Record<SystemAuditSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export const SEVERITY_LABELS: Record<SystemAuditSeverity, string> = {
  critical: 'Критична (Critical)',
  high: 'Висока (High)',
  medium: 'Середня (Medium)',
  low: 'Низька (Low)',
};

export const CLASSIFICATION_LABELS: Record<SystemAuditClassification, string> = {
  confirmed_error: 'Підтверджена помилка',
  potential_issue: 'Потенційна проблема (потребує перевірки)',
  incomplete_functionality: 'Неповна / відсутня функціональність',
  architecture_weakness: 'Архітектурна / продуктивна слабкість',
  recommended_improvement: 'Рекомендоване покращення',
};

const CLASSIFICATION_SECTION_ORDER: Array<{
  key: SystemAuditClassification;
  title: string;
}> = [
  { key: 'confirmed_error', title: '7.1. ПІДТВЕРДЖЕНІ ПОМИЛКИ (Confirmed Errors)' },
  { key: 'potential_issue', title: '7.2. ПОТЕНЦІЙНІ ПРОБЛЕМИ (Potential Issues)' },
  { key: 'incomplete_functionality', title: '7.3. НЕПОВНИЙ АБО ВІДСУТНІЙ ФУНКЦІОНАЛ (Incomplete Functionality)' },
  { key: 'architecture_weakness', title: '7.4. АРХІТЕКТУРНІ ТА ПРОДУКТИВНІ ОБМЕЖЕННЯ (Architecture Weaknesses)' },
  { key: 'recommended_improvement', title: '7.5. РЕКОМЕНДОВАНІ ПОКРАЩЕННЯ (Recommended Improvements)' },
];

export function sortAuditIssues(issues: SystemAuditIssue[]): SystemAuditIssue[] {
  return [...issues].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const prioDiff = a.recommendation.priorityOrder - b.recommendation.priorityOrder;
    if (prioDiff !== 0) return prioDiff;
    return a.id.localeCompare(b.id);
  });
}

export function summarizeAuditIssues(issues: SystemAuditIssue[]): SystemAuditSummaryCounts {
  return issues.reduce<SystemAuditSummaryCounts>(
    (acc, issue) => {
      acc.totalIssues += 1;
      acc[issue.severity] += 1;
      if (issue.classification === 'confirmed_error') acc.confirmedErrors += 1;
      else if (issue.classification === 'potential_issue') acc.potentialIssues += 1;
      else if (issue.classification === 'incomplete_functionality') acc.incompleteFunctionality += 1;
      else if (issue.classification === 'architecture_weakness') acc.architectureWeaknesses += 1;
      else if (issue.classification === 'recommended_improvement') acc.recommendedImprovements += 1;
      return acc;
    },
    {
      totalIssues: 0,
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      confirmedErrors: 0,
      potentialIssues: 0,
      incompleteFunctionality: 0,
      architectureWeaknesses: 0,
      recommendedImprovements: 0,
    }
  );
}

export function buildAuditConclusion(params: {
  status: SystemAuditReport['status'];
  summary: SystemAuditSummaryCounts;
  checkedCount: number;
  uncheckedCount: number;
  functionalTests?: SystemAuditFunctionalTest[];
}): string {
  const { status, summary, checkedCount, uncheckedCount, functionalTests = [] } = params;
  if (status === 'failed') {
    return `Системний аудит завершився аварійно після перевірки ${checkedCount} компонентів. Потрібно усунути причину збою та повторити діагностику.`;
  }

  const blockerText =
    summary.critical > 0 || summary.high > 0
      ? `Виявлено ${summary.critical} критичних та ${summary.high} високопріоритетних проблем (підтверджених помилок: ${summary.confirmedErrors}), які потребують першочергового виправлення.`
      : `Критичних та високопріоритетних збоїв у перевірених підсистемах не зафіксовано (виявлено ${summary.medium} середніх та ${summary.low} низькопріоритетних зауважень).`;

  const realE2ETests = functionalTests.filter(isRealOrE2ETest);
  const failedOrBlockedReal = realE2ETests.filter((t) => t.status === 'Failed' || t.status === 'Blocked');
  const notTestedReal = realE2ETests.filter((t) => t.status === 'Not Tested');

  let e2eNote = '';
  if (realE2ETests.length > 0) {
    if (failedOrBlockedReal.length > 0) {
      e2eNote = ` Увага: реальний проєкт / E2E перевірка виявила незавершений або заблокований стан (${failedOrBlockedReal.map((t) => `${inferAuditTestLevel(t)}=${t.status}`).join(', ')}); синтетичні unit-тести не перекривають цей результат.`;
    } else if (notTestedReal.length === realE2ETests.length) {
      e2eNote = ` Реальні проєкти та E2E конвеєр до фінального MP4 не перевірені (${notTestedReal.map((t) => `${inferAuditTestLevel(t)}=Not Tested`).join(', ')}).`;
    } else {
      e2eNote = ` Реальний проєкт та E2E артефакти підтверджено (${realE2ETests.map((t) => `${inferAuditTestLevel(t)}=${t.status}`).join(', ')}).`;
    }
  }

  const scopeText =
    status === 'partial'
      ? `Аудит виконано частково (${checkedCount} перевірено, ${uncheckedCount} компонентів не вдалося перевірити через помилки або обмеження доступу).`
      : uncheckedCount > 0
        ? `Перевірено ${checkedCount} доступних підсистем системи (${uncheckedCount} зовнішніх/браузерних компонентів задокументовано як неперевірені).`
        : `Перевірено ${checkedCount} доступних компонентів системи.`;

  return `${scopeText} ${blockerText}${e2eNote}`;
}

function renderFunctionalTestLines(ft: SystemAuditFunctionalTest, idx: number, lines: string[]) {
  const level = inferAuditTestLevel(ft);
  lines.push(
    `  ${String(idx + 1).padStart(2, '0')}. [${ft.status.toUpperCase()}] [${level}] ${ft.name} (${ft.durationMs}ms)`
  );
  if (ft.testedBehavior) {
    lines.push(`      Поведінка    : ${ft.testedBehavior}`);
  }
  if (ft.realInputsType) {
    lines.push(`      Вхідні дані  : ${ft.realInputsType}`);
  }
  if (ft.endpointOrTarget) {
    lines.push(`      Ціль/API     : ${ft.endpointOrTarget}`);
  }
  if (ft.expectedResult) {
    lines.push(`      Очікувано    : ${ft.expectedResult}`);
  }
  lines.push(`      Фактично     : ${ft.actualResult || ft.details}`);
  if (ft.evidence) {
    lines.push(`      Докази       : ${ft.evidence}`);
  }
  if (ft.limitations) {
    lines.push(`      Обмеження    : ${ft.limitations}`);
  }
}

export function formatAuditReportAsTxt(report: Omit<SystemAuditReport, 'reportText'> | SystemAuditReport): string {
  const lines: string[] = [];
  const hr = '================================================================================';
  const subHr = '--------------------------------------------------------------------------------';
  const sortedIssues = sortAuditIssues(report.issues);

  lines.push(hr);
  lines.push('ЗВІТ ПОВНОГО СИСТЕМНОГО АУДИТУ — CREATOR OS');
  lines.push(hr);
  lines.push(`Назва застосунку      : ${report.appName}`);
  lines.push(`Версія / Пакет        : ${report.appVersion} (${report.packageName})`);
  lines.push(`Ідентифікатор аудиту  : ${report.id}`);
  lines.push(`Статус виконання      : ${report.status.toUpperCase()}`);
  lines.push(`Початок перевірки     : ${report.startedAt}`);
  lines.push(`Завершення перевірки  : ${report.completedAt || 'У процесі'}`);
  if (report.failureReason) {
    lines.push(`Причина збою          : ${report.failureReason}`);
  }
  lines.push('');

  lines.push('1. ОБСЯГ АУДИТУ (AUDIT SCOPE)');
  lines.push(subHr);
  report.scope.forEach((area, idx) => {
    lines.push(`  ${String(idx + 1).padStart(2, '0')}. [${area}] ${AUDIT_AREA_LABELS[area] || area}`);
  });
  lines.push('');

  lines.push('2. ПЕРЕВІРЕНІ КОМПОНЕНТИ ТА МОДУЛІ');
  lines.push(subHr);
  if (report.checkedComponents.length === 0) {
    lines.push('  Немає перевірених компонентів.');
  } else {
    report.checkedComponents.forEach((comp, idx) => {
      lines.push(
        `  ${String(idx + 1).padStart(2, '0')}. [${comp.status.toUpperCase()}] ${comp.name} (${AUDIT_AREA_LABELS[comp.area]}) — ${comp.durationMs}ms`
      );
      lines.push(`      Деталі: ${comp.details}`);
    });
  }
  lines.push('');

  const untestedFunctional = (report.functionalTests || []).filter(
    (ft) => ft.status === 'Not Tested' || ft.status === 'Blocked'
  );
  lines.push('3. КОМПОНЕНТИ, ЯКІ НЕ ВДАЛОСЯ ПЕРЕВІРИТИ, ТА ПРИЧИНИ (ЩО НЕ ПРОТЕСТОВАНО І ЧОМУ)');
  lines.push(subHr);
  if (report.uncheckedComponents.length === 0 && untestedFunctional.length === 0) {
    lines.push('  Усі заплановані компоненти обсягу були доступні для технічної перевірки.');
  } else {
    report.uncheckedComponents.forEach((comp, idx) => {
      lines.push(`  ${String(idx + 1).padStart(2, '0')}. ${comp.name} (${AUDIT_AREA_LABELS[comp.area]})`);
      lines.push(`      Причина неможливості перевірки: ${comp.reason}`);
    });
    untestedFunctional.forEach((ft, idx) => {
      const num = report.uncheckedComponents.length + idx + 1;
      lines.push(
        `  ${String(num).padStart(2, '0')}. [${ft.status.toUpperCase()}] [${inferAuditTestLevel(ft)}] ${ft.name}`
      );
      lines.push(`      Причина/обмеження: ${ft.actualResult || ft.details}${ft.limitations ? ` (${ft.limitations})` : ''}`);
    });
  }
  lines.push('');

  lines.push('4. ЗАГАЛЬНИЙ ПІДСУМОК АУДИТУ');
  lines.push(subHr);
  lines.push(`  Усього виявлених пунктів          : ${report.summary.totalIssues}`);
  lines.push(`    - Критичних (Critical)          : ${report.summary.critical}`);
  lines.push(`    - Високих (High)                : ${report.summary.high}`);
  lines.push(`    - Середніх (Medium)             : ${report.summary.medium}`);
  lines.push(`    - Низьких (Low)                 : ${report.summary.low}`);
  lines.push('  За класифікацією (обов’язковий поділ):');
  lines.push(`    - Підтверджені помилки          : ${report.summary.confirmedErrors}`);
  lines.push(`    - Потенційні проблеми           : ${report.summary.potentialIssues}`);
  lines.push(`    - Неповна функціональність      : ${report.summary.incompleteFunctionality}`);
  lines.push(`    - Архітектурні/продукт. слабк.  : ${report.summary.architectureWeaknesses}`);
  lines.push(`    - Рекомендовані покращення      : ${report.summary.recommendedImprovements}`);
  lines.push(`    - Неперевірені ділянки/тести    : ${report.uncheckedComponents.length + untestedFunctional.length}`);
  lines.push('');

  lines.push('5. АВТОМАТИЧНІ ФУНКЦІОНАЛЬНІ ТА ІНТЕГРАЦІЙНІ ПЕРЕВІРКИ (LIVE CHECKS)');
  lines.push(subHr);
  if (!report.functionalTests || report.functionalTests.length === 0) {
    lines.push('  Функціональні тести не запускалися.');
  } else {
    const realTests = report.functionalTests.filter(isRealOrE2ETest);
    const infraTests = report.functionalTests.filter((ft) => {
      const lvl = inferAuditTestLevel(ft);
      return lvl === 'STATIC_CHECK' || lvl === 'CONFIG_CHECK' || lvl === 'HEALTH_CHECK';
    });
    const syntheticTests = report.functionalTests.filter((ft) => {
      const lvl = inferAuditTestLevel(ft);
      return lvl === 'UNIT_TEST' || lvl === 'INTEGRATION_TEST' || lvl === 'RUNTIME_TEST';
    });

    lines.push('  5A. ПЕРЕВІРКИ РЕАЛЬНИХ ПРОЄКТІВ ТА END-TO-END (НЕ ПЕРЕКРИВАЮТЬСЯ UNIT-ТЕСТАМИ)');
    if (realTests.length === 0) {
      lines.push('    REAL_PROJECT_TEST / END_TO_END_TEST не виконувались (NOT TESTED).');
    } else {
      realTests.forEach((ft, idx) => renderFunctionalTestLines(ft, idx, lines));
    }
    lines.push('');

    if (infraTests.length > 0) {
      lines.push('  5B. СТАТИЧНІ, КОНФІГУРАЦІЙНІ ТА HEALTH ПЕРЕВІРКИ СЕРЕДОВИЩА');
      infraTests.forEach((ft, idx) => renderFunctionalTestLines(ft, idx, lines));
      lines.push('');
    }

    if (syntheticTests.length > 0) {
      lines.push('  5C. ІЗОЛЬОВАНІ UNIT / INTEGRATION / RUNTIME ПЕРЕВІРКИ');
      syntheticTests.forEach((ft, idx) => renderFunctionalTestLines(ft, idx, lines));
    }
  }
  lines.push('');

  if (report.previousAuditDiffSummary) {
    lines.push('6. ПОРІВНЯННЯ З ПОПЕРЕДНІМ ЗВІТОМ АУДИТУ');
    lines.push(subHr);
    lines.push(`  Базовий аудит: ${report.previousAuditId || 'не вказано'}`);
    report.previousAuditDiffSummary.split('\n').forEach((line) => {
      lines.push(`  ${line}`);
    });
    lines.push('');
  }

  lines.push('7. ВИЯВЛЕНІ ПРОБЛЕМИ, ДОКАЗИ ТА ДІАГНОСТИКА (ЗА КАТЕГОРІЯМИ)');
  lines.push(subHr);
  if (sortedIssues.length === 0) {
    lines.push('  Проблем не виявлено.');
  } else {
    for (const sec of CLASSIFICATION_SECTION_ORDER) {
      const bucket = sortedIssues.filter((i) => i.classification === sec.key);
      lines.push(`  ${sec.title} (${bucket.length})`);
      if (bucket.length === 0) {
        lines.push('    Немає записів у цій категорії.');
        lines.push('');
        continue;
      }
      bucket.forEach((issue, idx) => {
        lines.push(`  [${idx + 1}] ${issue.id} | ${issue.title}`);
        lines.push(`      Критичність      : ${SEVERITY_LABELS[issue.severity]}`);
        lines.push(`      Класифікація     : ${CLASSIFICATION_LABELS[issue.classification]}`);
        lines.push(`      Сфера            : ${AUDIT_AREA_LABELS[issue.area]}`);
        lines.push(`      Модуль/компонент : ${issue.affectedComponent}`);
        lines.push(`      Точне місце      : ${issue.exactLocation}`);
        lines.push(`      Опис проблеми    : ${issue.description}`);
        lines.push(`      Першопричина     : ${issue.rootCause}`);
        lines.push(`      Докази/кроки     : ${issue.evidence}`);
        lines.push(`      Рекомендація (ЩО): ${issue.recommendation.what}`);
        lines.push(`      Обґрунтування    : ${issue.recommendation.why}`);
        lines.push(`      Як реалізувати   : ${issue.recommendation.how}`);
        lines.push(`      Зачеплені модулі : ${issue.recommendation.affectedModules.join(', ') || '—'}`);
        lines.push(`      Ризики змін      : ${issue.recommendation.risks}`);
        lines.push('');
      });
    }
  }

  lines.push('8. ПРІОРИТЕЗОВАНИЙ ПЛАН ВИПРАВЛЕНЬ І ПОКРАЩЕНЬ');
  lines.push(subHr);
  if (sortedIssues.length === 0) {
    lines.push('  Дій щодо виправлення не потрібно.');
  } else {
    sortedIssues.forEach((issue, idx) => {
      lines.push(
        `  Крок ${String(idx + 1).padStart(2, '0')} [${issue.severity.toUpperCase()} / ${issue.id}] ${issue.recommendation.what}`
      );
      lines.push(
        `          Компонент: ${issue.affectedComponent} -> Зачеплені модулі: ${issue.recommendation.affectedModules.join(', ') || issue.affectedComponent}`
      );
    });
  }
  lines.push('');

  lines.push('9. ФІНАЛЬНИЙ ВИСНОВОК АУДИТУ');
  lines.push(subHr);
  lines.push(`  ${report.conclusion}`);
  lines.push(hr);

  return lines.join('\n');
}

export function compareAuditReports(
  baseReport: SystemAuditReport,
  targetReport: SystemAuditReport
): SystemAuditComparison {
  const baseMap = new Map<string, SystemAuditIssue>();
  for (const issue of baseReport.issues) {
    baseMap.set(issue.signature, issue);
  }

  const targetMap = new Map<string, SystemAuditIssue>();
  for (const issue of targetReport.issues) {
    targetMap.set(issue.signature, issue);
  }

  const addedIssues: SystemAuditIssue[] = [];
  const resolvedIssues: SystemAuditIssue[] = [];
  const severityRegressions: SystemAuditIssue[] = [];
  let unchangedCount = 0;

  for (const [sig, issue] of targetMap.entries()) {
    const prev = baseMap.get(sig);
    if (!prev) {
      addedIssues.push(issue);
      if (issue.severity === 'critical' || issue.severity === 'high' || issue.classification === 'confirmed_error') {
        severityRegressions.push(issue);
      }
    } else {
      unchangedCount += 1;
      if (SEVERITY_ORDER[issue.severity] < SEVERITY_ORDER[prev.severity]) {
        severityRegressions.push(issue);
      }
    }
  }

  for (const [sig, issue] of baseMap.entries()) {
    if (!targetMap.has(sig)) {
      resolvedIssues.push(issue);
    }
  }

  const baseTestsMap = new Map<string, SystemAuditFunctionalTest>(
    (baseReport.functionalTests || []).map((t) => [t.id, t])
  );
  const targetTestsMap = new Map<string, SystemAuditFunctionalTest>(
    (targetReport.functionalTests || []).map((t) => [t.id, t])
  );
  const functionalTestChanges: SystemAuditFunctionalTestDelta[] = [];
  const allTestIds = new Set<string>([...baseTestsMap.keys(), ...targetTestsMap.keys()]);
  let testRegressionCount = 0;

  for (const id of allTestIds) {
    const b = baseTestsMap.get(id);
    const t = targetTestsMap.get(id);
    const baseStatus = b?.status ?? 'missing';
    const targetStatus = t?.status ?? 'missing';
    if (baseStatus !== targetStatus) {
      functionalTestChanges.push({
        id,
        name: t?.name || b?.name || id,
        level: t ? inferAuditTestLevel(t) : b ? inferAuditTestLevel(b) : undefined,
        baseStatus,
        targetStatus,
      });
      if (baseStatus === 'Passed' && (targetStatus === 'Failed' || targetStatus === 'Blocked')) {
        testRegressionCount += 1;
      }
    }
  }

  return {
    baseAuditId: baseReport.id,
    targetAuditId: targetReport.id,
    baseDate: baseReport.startedAt,
    targetDate: targetReport.startedAt,
    addedIssues: sortAuditIssues(addedIssues),
    resolvedIssues: sortAuditIssues(resolvedIssues),
    unchangedCount,
    regressionCount: severityRegressions.length + testRegressionCount,
    severityRegressions: sortAuditIssues(severityRegressions),
    functionalTestChanges,
    severityDelta: {
      critical: targetReport.summary.critical - baseReport.summary.critical,
      high: targetReport.summary.high - baseReport.summary.high,
      medium: targetReport.summary.medium - baseReport.summary.medium,
      low: targetReport.summary.low - baseReport.summary.low,
      total: targetReport.summary.totalIssues - baseReport.summary.totalIssues,
    },
  };
}

