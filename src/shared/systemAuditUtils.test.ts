import assert from 'node:assert/strict';
import test from 'node:test';
import { SystemAuditIssue, SystemAuditReport } from './contracts';
import {
  AUDIT_SCOPE_AREAS,
  buildAuditConclusion,
  compareAuditReports,
  formatAuditReportAsTxt,
  sortAuditIssues,
  summarizeAuditIssues,
} from './systemAuditUtils';

function makeSampleIssue(overrides: Partial<SystemAuditIssue>): SystemAuditIssue {
  return {
    id: 'AUD-001',
    signature: 'sig_default',
    title: 'Sample issue',
    affectedComponent: 'voice_studio',
    area: 'artifact_transfer',
    classification: 'confirmed_error',
    severity: 'medium',
    description: 'Detailed description of issue.',
    exactLocation: 'src/components/modules/VoiceStudioModule.tsx',
    rootCause: 'Missing scene audio',
    evidence: 'Scenes 2-8 missing',
    recommendation: {
      what: 'Generate missing audio scenes',
      why: 'Required for final video render',
      how: 'Run batch TTS generation for remaining scenes',
      affectedModules: ['voice_studio', 'ai_producer'],
      risks: 'Low risk; preserves existing scene 1',
      priorityOrder: 10,
    },
    ...overrides,
  };
}

test('sortAuditIssues prioritizes critical -> high -> medium -> low then priorityOrder', () => {
  const issues = [
    makeSampleIssue({ id: 'AUD-3', severity: 'low', recommendation: { what: 'a', why: 'b', how: 'c', affectedModules: [], risks: 'none', priorityOrder: 1 } }),
    makeSampleIssue({ id: 'AUD-1', severity: 'critical', recommendation: { what: 'a', why: 'b', how: 'c', affectedModules: [], risks: 'none', priorityOrder: 5 } }),
    makeSampleIssue({ id: 'AUD-2', severity: 'high', recommendation: { what: 'a', why: 'b', how: 'c', affectedModules: [], risks: 'none', priorityOrder: 2 } }),
  ];

  const sorted = sortAuditIssues(issues);
  assert.deepEqual(sorted.map((i) => i.id), ['AUD-1', 'AUD-2', 'AUD-3']);
});

test('summarizeAuditIssues aggregates severities and classifications accurately', () => {
  const issues = [
    makeSampleIssue({ id: '1', severity: 'critical', classification: 'confirmed_error' }),
    makeSampleIssue({ id: '2', severity: 'high', classification: 'incomplete_functionality' }),
    makeSampleIssue({ id: '3', severity: 'medium', classification: 'potential_issue' }),
    makeSampleIssue({ id: '4', severity: 'low', classification: 'recommended_improvement' }),
  ];

  const summary = summarizeAuditIssues(issues);
  assert.equal(summary.totalIssues, 4);
  assert.equal(summary.critical, 1);
  assert.equal(summary.high, 1);
  assert.equal(summary.medium, 1);
  assert.equal(summary.low, 1);
  assert.equal(summary.confirmedErrors, 1);
  assert.equal(summary.incompleteFunctionality, 1);
  assert.equal(summary.potentialIssues, 1);
  assert.equal(summary.recommendedImprovements, 1);
});

test('formatAuditReportAsTxt renders all mandatory audit report sections with real findings', () => {
  const issues = [
    makeSampleIssue({
      id: 'AUD-STORAGE-01',
      signature: 'missing_media_file',
      title: 'Missing media file on disk',
      severity: 'critical',
    }),
  ];
  const summary = summarizeAuditIssues(issues);
  const reportBase: Omit<SystemAuditReport, 'reportText'> = {
    id: 'audit_test_1',
    appName: 'Creator OS',
    appVersion: '0.0.0',
    packageName: 'react-example',
    status: 'partial',
    startedAt: '2026-12-03T12:00:00.000Z',
    completedAt: '2026-12-03T12:00:02.000Z',
    progress: 100,
    currentStep: 'Завершено',
    completedSteps: ['architecture', 'storage'],
    scope: AUDIT_SCOPE_AREAS,
    checkedComponents: [
      {
        id: 'chk_storage',
        name: 'JSON DB & Media Storage',
        area: 'storage',
        status: 'error',
        details: 'Detected 1 missing media file',
        durationMs: 14,
      },
    ],
    uncheckedComponents: [
      {
        id: 'unchk_yt',
        name: 'YouTube Data API v3 Live Channel',
        area: 'api_integrations',
        reason: 'User OAuth token is absent in server runtime.',
      },
    ],
    functionalTests: [
      {
        id: 'ft_gate',
        name: 'Artifact validation gate test',
        category: 'unit_test',
        status: 'Passed',
        durationMs: 3,
        testedBehavior: 'Blocks approval of incomplete 1/8 voice payload.',
        endpointOrTarget: 'validateModuleArtifactForApproval(voice_studio)',
        details: 'Rejected partial 1/8 voice payload properly.',
      },
    ],
    previousAuditId: 'audit_prev_0',
    previousAuditDiffSummary: 'Resolved: 1 | Added: 0',
    issues,
    summary,
    conclusion: buildAuditConclusion({
      status: 'partial',
      summary,
      checkedCount: 1,
      uncheckedCount: 1,
    }),
  };

  const txt = formatAuditReportAsTxt(reportBase);
  assert.ok(txt.includes('Creator OS'));
  assert.ok(txt.includes('0.0.0'));
  assert.ok(txt.includes('1. ОБСЯГ АУДИТУ'));
  assert.ok(txt.includes('2. ПЕРЕВІРЕНІ КОМПОНЕНТИ'));
  assert.ok(txt.includes('3. КОМПОНЕНТИ, ЯКІ НЕ ВДАЛОСЯ ПЕРЕВІРИТИ'));
  assert.ok(txt.includes('5. АВТОМАТИЧНІ ФУНКЦІОНАЛЬНІ ТА ІНТЕГРАЦІЙНІ ПЕРЕВІРКИ (LIVE CHECKS)'));
  assert.ok(txt.includes('5A. ПЕРЕВІРКИ РЕАЛЬНИХ ПРОЄКТІВ ТА END-TO-END'));
  assert.ok(txt.includes('5C. ІЗОЛЬОВАНІ UNIT / INTEGRATION / RUNTIME ПЕРЕВІРКИ'));
  assert.ok(txt.includes('[UNIT_TEST]'));
  assert.ok(txt.includes('Поведінка    : Blocks approval of incomplete 1/8 voice payload.'));
  assert.ok(txt.includes('Ціль/API     : validateModuleArtifactForApproval(voice_studio)'));
  assert.ok(txt.includes('6. ПОРІВНЯННЯ З ПОПЕРЕДНІМ ЗВІТОМ АУДИТУ'));
  assert.ok(txt.includes('User OAuth token is absent'));
  assert.ok(txt.includes('7.1. ПІДТВЕРДЖЕНІ ПОМИЛКИ'));
  assert.ok(txt.includes('7.2. ПОТЕНЦІЙНІ ПРОБЛЕМИ'));
  assert.ok(txt.includes('7.3. НЕПОВНИЙ АБО ВІДСУТНІЙ ФУНКЦІОНАЛ'));
  assert.ok(txt.includes('7.4. АРХІТЕКТУРНІ ТА ПРОДУКТИВНІ ОБМЕЖЕННЯ'));
  assert.ok(txt.includes('7.5. РЕКОМЕНДОВАНІ ПОКРАЩЕННЯ'));
  assert.ok(txt.includes('AUD-STORAGE-01'));
  assert.ok(txt.includes('Missing media file on disk'));
  assert.ok(txt.includes('8. ПРІОРИТЕЗОВАНИЙ ПЛАН ВИПРАВЛЕНЬ'));
  assert.ok(txt.includes('9. ФІНАЛЬНИЙ ВИСНОВОК АУДИТУ'));
});

test('compareAuditReports detects added, resolved, regressions, and functional test transitions', () => {
  const issueA = makeSampleIssue({ id: 'AUD-1', signature: 'sig_a', severity: 'high' });
  const issueB = makeSampleIssue({ id: 'AUD-2', signature: 'sig_b', severity: 'medium' });
  const issueC = makeSampleIssue({ id: 'AUD-3', signature: 'sig_c', severity: 'critical', classification: 'confirmed_error' });

  const makeReport = (
    id: string,
    issues: SystemAuditIssue[],
    realStatus: 'Passed' | 'Failed'
  ): SystemAuditReport => {
    const summary = summarizeAuditIssues(issues);
    return {
      id,
      appName: 'Creator OS',
      appVersion: '0.0.0',
      packageName: 'react-example',
      status: 'completed',
      startedAt: '2026-12-03T10:00:00.000Z',
      completedAt: '2026-12-03T10:00:05.000Z',
      progress: 100,
      currentStep: 'Done',
      completedSteps: [],
      scope: AUDIT_SCOPE_AREAS,
      checkedComponents: [],
      uncheckedComponents: [],
      functionalTests: [
        {
          id: 'ft_real_project_integrity',
          name: 'Real Project',
          level: 'REAL_PROJECT_TEST',
          category: 'storage_integrity',
          status: realStatus,
          durationMs: 12,
          details: realStatus,
        },
      ],
      issues,
      summary,
      conclusion: '',
      reportText: '',
    };
  };

  const base = makeReport('audit_base', [issueA, issueB], 'Passed');
  const target = makeReport('audit_target', [issueB, issueC], 'Failed');

  const diff = compareAuditReports(base, target);
  assert.equal(diff.unchangedCount, 1);
  assert.deepEqual(diff.addedIssues.map((i) => i.signature), ['sig_c']);
  assert.deepEqual(diff.resolvedIssues.map((i) => i.signature), ['sig_a']);
  assert.equal(diff.severityDelta.critical, 1);
  assert.equal(diff.severityDelta.high, -1);
  assert.equal(diff.severityDelta.total, 0);
  assert.equal(diff.regressionCount, 2); // 1 new critical issue + 1 test regression Passed -> Failed
  assert.equal(diff.functionalTestChanges?.[0]?.baseStatus, 'Passed');
  assert.equal(diff.functionalTestChanges?.[0]?.targetStatus, 'Failed');
});

