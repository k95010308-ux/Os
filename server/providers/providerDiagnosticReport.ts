import {
  HardwareProfile,
  ProviderModelInfo,
  ProviderRecord,
  RoutingPreferences,
  TaskOperationType,
} from '../../src/shared/contracts';
import { RouteDecision, selectModelForOperation } from '../../src/shared/costRouter';
import { getModelCapabilityProfile } from '../../src/shared/providerCapabilities';
import { redactSecrets } from '../core/logger';
import { detectServerHardwareDefaults, loadDb } from '../core/storage';
import { DetailedErrorCategory } from '../core/taskManager';
import { EndpointProbeResult } from './localEndpointAdapter';
import { getProviderRuntimeStates, ProviderRuntimeState } from './providerQueue';
import { getProviderCatalog } from './providerRegistry';

export interface ProviderDiagnosticEvent {
  timestamp: string;
  providerId: string;
  modelId: string;
  operation: string;
  ok: boolean;
  liveTest: boolean;
  httpStatus?: number;
  latencyMs?: number;
  contentType?: string;
  parsingStatus?: 'ok' | 'unexpected_content_type' | 'malformed_response' | 'not_applicable';
  decodingStatus?: 'ok' | 'wrapped_pcm' | 'transcoded' | 'failed' | 'not_applicable';
  storageVerified?: boolean;
  errorCategory?: DetailedErrorCategory;
  summary: string;
}

export interface ProviderTaskRoutingEntry {
  operation: TaskOperationType;
  allowed: boolean;
  selectedModelId: string | null;
  selectedModelName: string | null;
  selectedProviderId: string | null;
  execution: 'local' | 'hosted_optional' | 'blocked';
  fallbackUsed: boolean;
  reason: string;
}

export interface ProviderDiagnosticReport {
  reportId: string;
  generatedAt: string;
  environment: {
    executionHost: 'server_container';
    userDeviceNote: string;
    serverHardware: HardwareProfile;
    targetHardware: HardwareProfile;
    ffmpegAvailable: boolean;
    ffmpegDetail: string;
    geminiKeyConfigured: boolean;
    geminiKeyMasked: string;
    routingMode: RoutingPreferences['mode'];
    allowHostedFreeTier: boolean;
    paidApiOptIn: boolean;
    failoverEnabled: boolean;
  };
  providers: Array<{
    id: string;
    name: string;
    serviceType: ProviderRecord['serviceType'];
    execution: ProviderRecord['execution'];
    connected: boolean;
    available: boolean;
    costPolicy: string;
    limitations: string;
    runtimeState?: ProviderRuntimeState;
  }>;
  models: Array<{
    id: string;
    name: string;
    exactVersion: string;
    providerId: string;
    execution: ProviderModelInfo['execution'];
    tier: ProviderModelInfo['tier'];
    operations: TaskOperationType[];
    verifiedLanguages: string[];
    configured: boolean;
    reachable: boolean;
    authenticated: boolean;
    modelAvailable: boolean;
    capable: boolean;
    available: boolean;
    healthStatus: ProviderModelInfo['healthStatus'];
    quotaStatus: ProviderModelInfo['quotaStatus'];
    limits: string;
    endpointMasked?: string;
    lastCheckedAt?: string;
    lastSuccessfulTestAt?: string;
    lastError?: string;
    capabilitiesSummary: string[];
  }>;
  routingDecisions: ProviderTaskRoutingEntry[];
  recentEvents: ProviderDiagnosticEvent[];
  missingConfiguration: Array<{
    target: string;
    purpose: string;
    whereToConfigure: string;
    blocking: boolean;
  }>;
  recommendedActions: string[];
  reportText: string;
}

const RECENT_EVENTS_LIMIT = 40;
const recentDiagnosticEvents: ProviderDiagnosticEvent[] = [];

export function maskSecretValue(raw?: string): string {
  const val = String(raw || '').trim();
  if (!val) return '(not set)';
  if (val.length <= 8) return '[SET · ****]';
  return `${val.slice(0, 4)}...${val.slice(-4)} (masked)`;
}

export function maskEndpointUrl(raw?: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/key|token|secret|auth|pass/i.test(key)) {
        parsed.searchParams.set(key, 'REDACTED');
      }
    }
    return redactSecrets(parsed.toString());
  } catch {
    return redactSecrets(trimmed);
  }
}

export function recordProviderDiagnosticEvent(event: ProviderDiagnosticEvent): void {
  const safeEvent: ProviderDiagnosticEvent = {
    ...event,
    summary: redactSecrets(event.summary),
  };
  recentDiagnosticEvents.unshift(safeEvent);
  if (recentDiagnosticEvents.length > RECENT_EVENTS_LIMIT) {
    recentDiagnosticEvents.length = RECENT_EVENTS_LIMIT;
  }
}

export function getRecentProviderDiagnosticEvents(): ProviderDiagnosticEvent[] {
  return [...recentDiagnosticEvents];
}

const ALL_OPERATIONS: TaskOperationType[] = [
  'story_generation',
  'text_analysis',
  'voice_tts',
  'speech_transcription',
  'image_generation',
  'music_generation',
  'producer_planning',
  'video_rendering',
  'analytics_insights',
];

export function buildProviderDiagnosticReport(params: {
  probeResults: EndpointProbeResult[];
  serverHardware?: HardwareProfile;
  ffmpegAvailable?: boolean;
  ffmpegDetail?: string;
  routingOverride?: RoutingPreferences;
  geminiKeyOverride?: string;
}): ProviderDiagnosticReport {
  const db = loadDb();
  const routing = params.routingOverride || db.settings.routing;
  const serverHardware = params.serverHardware || detectServerHardwareDefaults();
  const geminiRaw =
    params.geminiKeyOverride !== undefined ? params.geminiKeyOverride : process.env.GEMINI_API_KEY;
  const geminiKeyConfigured = Boolean(geminiRaw && geminiRaw.trim().length > 0);
  const ffmpegAvailable = params.ffmpegAvailable ?? true;
  const ffmpegDetail = params.ffmpegDetail || 'FFmpeg active on backend host';

  const { providers, models } = getProviderCatalog(params.probeResults);
  const runtimeStates = getProviderRuntimeStates();

  const routingDecisions: ProviderTaskRoutingEntry[] = ALL_OPERATIONS.map((op) => {
    const decision: RouteDecision = selectModelForOperation({
      operation: op,
      models,
      routing,
    });
    return {
      operation: op,
      allowed: decision.allowed,
      selectedModelId: decision.selectedModel?.id ?? null,
      selectedModelName: decision.selectedModel?.name ?? null,
      selectedProviderId: decision.selectedModel?.providerId ?? null,
      execution: !decision.allowed
        ? 'blocked'
        : decision.usedHostedOptional
          ? 'hosted_optional'
          : 'local',
      fallbackUsed: decision.fallbackUsed,
      reason: redactSecrets(
        decision.allowed
          ? decision.fallbackReason ||
              `Автоматично/правилами вибрано "${decision.selectedModel?.name}" (${decision.selectedModel?.execution}).`
          : decision.blockedReason || 'Немає доступного Zero-Cost провайдера для цієї операції.'
      ),
    };
  });

  const missingConfiguration: ProviderDiagnosticReport['missingConfiguration'] = [];
  if (!geminiKeyConfigured) {
    missingConfiguration.push({
      target: 'Google Gemini Optional Hosted Free Tier (GEMINI_API_KEY)',
      purpose: 'Опційне хмарне виконання LLM / TTS / STT без локального GPU (за квотами Free Tier).',
      whereToConfigure: 'Серверна змінна середовища GEMINI_API_KEY (секрети не вводяться у звіти).',
      blocking: false,
    });
  } else if (!routing.allowHostedFreeTier) {
    missingConfiguration.push({
      target: 'Hosted Free Tier Switch (allowHostedFreeTier = false)',
      purpose: 'Дозволяє автоматичне використання налаштованого GEMINI_API_KEY для Story Lab / TTS / STT, коли локальні сервери офлайн.',
      whereToConfigure: 'AI Providers -> Розширені налаштування (або перемикач Hosted Free Tier).',
      blocking: false,
    });
  }

  for (const probe of params.probeResults) {
    if (!probe.online) {
      missingConfiguration.push({
        target: `Локальний сервіс "${probe.key}" (${probe.backend})`,
        purpose: `Офлайн-обробка завдань типу ${probe.key} на ${maskEndpointUrl(probe.url) || 'не задано'}.`,
        whereToConfigure: 'AI Providers -> Розширені налаштування -> Локальні рантайми (потрібно запустити сервіс на доступному хості).',
        blocking: false,
      });
    }
  }

  const recommendedActions: string[] = [];
  if (!routing.allowHostedFreeTier && params.probeResults.every((p) => !p.online)) {
    recommendedActions.push(
      'Усі зовнішні локальні сервери зараз офлайн, а Hosted Free Tier вимкнено. Увімкніть Hosted Free Tier (якщо задано GEMINI_API_KEY) або запустіть локальний Ollama/Piper.'
    );
  }
  const untestedHosted = models.filter(
    (m) => m.execution === 'hosted_optional' && m.configured && m.quotaStatus === 'unknown'
  );
  if (untestedHosted.length > 0 && routing.allowHostedFreeTier) {
    recommendedActions.push(
      `Виконайте реальний live-тест для: ${untestedHosted.map((m) => m.id).join(', ')} у вкладці Технічна діагностика.`
    );
  }
  if (params.probeResults.some((p) => p.key === 'image' && !p.online)) {
    recommendedActions.push(
      'Для фотореалістичної AI-генерації зображень підключіть ComfyUI / Automatic1111; без них доступний лише процедурний прев’ю-кадр або ручне завантаження зображень.'
    );
  }
  if (recommendedActions.length === 0) {
    recommendedActions.push('Критичних прогалин у поточній Zero-Cost конфігурації не виявлено.');
  }

  const reportBase = {
    reportId: `provdiag_${Date.now()}`,
    generatedAt: new Date().toISOString(),
    environment: {
      executionHost: 'server_container' as const,
      userDeviceNote:
        'Браузер користувача (ПК/телефон) відокремлений від середовища виконання бекенда. Адреси 127.0.0.1 перевіряються всередині хоста бекенда.',
      serverHardware,
      targetHardware: routing.targetHardware,
      ffmpegAvailable,
      ffmpegDetail: redactSecrets(ffmpegDetail),
      geminiKeyConfigured,
      geminiKeyMasked: maskSecretValue(geminiRaw),
      routingMode: routing.mode,
      allowHostedFreeTier: routing.allowHostedFreeTier,
      paidApiOptIn: false,
      failoverEnabled: routing.failoverEnabled,
    },
    providers: providers.map((p) => ({
      id: p.id,
      name: p.name,
      serviceType: p.serviceType,
      execution: p.execution,
      connected: p.connected,
      available: p.available,
      costPolicy: p.costPolicy,
      limitations: redactSecrets(p.limitations),
      runtimeState: runtimeStates[p.id],
    })),
    models: models.map((m) => {
      const caps = m.capabilities || getModelCapabilityProfile(m);
      const capTags: string[] = [];
      if (caps.supportsStructuredJson) capTags.push('JSON');
      if (caps.supportsIntelligibleSpeech) capTags.push('IntelligibleSpeech');
      if (caps.supportsSceneVisualDiffusion) capTags.push('Diffusion');
      if (caps.supportsCharacterReference) capTags.push('RefImage');
      if (caps.supportsSeedLock) capTags.push('SeedLock');
      if (caps.supportsWordTimestamps) capTags.push('STT');
      if (caps.supportsVideoComposition) capTags.push('FFmpegRender');
      return {
        id: m.id,
        name: m.name,
        exactVersion: m.exactVersion,
        providerId: m.providerId,
        execution: m.execution,
        tier: m.tier,
        operations: m.operations,
        verifiedLanguages: m.verifiedLanguages,
        configured: Boolean(m.configured),
        reachable: Boolean(m.reachable),
        authenticated: Boolean(m.authenticated),
        modelAvailable: Boolean(m.modelAvailable),
        capable: Boolean(m.capable),
        available: m.available,
        healthStatus: m.healthStatus,
        quotaStatus: m.quotaStatus,
        limits: m.limits,
        endpointMasked: m.endpoint ? maskEndpointUrl(m.endpoint) : undefined,
        lastCheckedAt: m.lastCheckedAt,
        lastSuccessfulTestAt: m.lastSuccessfulTestAt,
        lastError: m.lastError ? redactSecrets(m.lastError) : undefined,
        capabilitiesSummary: capTags,
      };
    }),
    routingDecisions,
    recentEvents: getRecentProviderDiagnosticEvents(),
    missingConfiguration,
    recommendedActions,
  };

  const lines: string[] = [];
  lines.push('======================================================================');
  lines.push('CREATOROS — AI PROVIDERS DIAGNOSTIC REPORT');
  lines.push('======================================================================');
  lines.push(`Report ID:            ${reportBase.reportId}`);
  lines.push(`Generated At:         ${reportBase.generatedAt}`);
  lines.push(`Execution Host:       ${reportBase.environment.executionHost} (${serverHardware.os}, ${serverHardware.cpuCores} CPU, ${serverHardware.ramGb}GB RAM, ${serverHardware.vramGb}GB VRAM)`);
  lines.push(`Target User Profile:  ${routing.targetHardware.os} / ${routing.targetHardware.deviceClass} (${routing.targetHardware.ramGb}GB RAM, ${routing.targetHardware.vramGb}GB VRAM)`);
  lines.push(`Zero-Cost Policy:     ENFORCED (paidApiOptIn=false — paid APIs excluded)`);
  lines.push(`Routing Mode:         ${routing.mode} (failover=${routing.failoverEnabled}, allowHostedFreeTier=${routing.allowHostedFreeTier})`);
  lines.push(`GEMINI_API_KEY:       ${reportBase.environment.geminiKeyMasked}`);
  lines.push(`FFmpeg Engine:        ${ffmpegAvailable ? 'READY' : 'MISSING'} (${reportBase.environment.ffmpegDetail})`);
  lines.push(`Environment Notice:   ${reportBase.environment.userDeviceNote}`);
  lines.push('');

  lines.push('--- 1. PROVIDER INVENTORY & LIVE HEALTH ---');
  for (const p of reportBase.providers) {
    lines.push(`[${p.connected ? 'CONNECTED' : p.available ? 'STANDBY' : 'UNAVAILABLE'}] ${p.name} (${p.id}) | exec=${p.execution}`);
    lines.push(`   Limitations: ${p.limitations}`);
    lines.push(`   Cost Policy: ${p.costPolicy}`);
    if (p.runtimeState?.lastError) {
      lines.push(`   Last Error:  ${redactSecrets(p.runtimeState.lastError)}`);
    }
  }
  lines.push('');

  lines.push('--- 2. MODEL CAPABILITY, AUTH & QUOTA MATRIX ---');
  for (const m of reportBase.models) {
    lines.push(
      `• ${m.id} (${m.exactVersion}) | tier=${m.tier} | status=${m.healthStatus} | quota=${m.quotaStatus || 'unknown'}`
    );
    lines.push(
      `  Flags: cfg=${m.configured} reach=${m.reachable} auth=${m.authenticated} model=${m.modelAvailable} cap=${m.capable}`
    );
    lines.push(
      `  Tasks: [${m.operations.join(', ')}] | Langs: [${m.verifiedLanguages.join(', ')}] | Caps: [${m.capabilitiesSummary.join(', ') || 'basic'}]`
    );
    if (m.endpointMasked) lines.push(`  Endpoint: ${m.endpointMasked}`);
    if (m.lastSuccessfulTestAt) lines.push(`  Last Live OK: ${m.lastSuccessfulTestAt}`);
    if (m.lastError) lines.push(`  Last Error:   ${m.lastError}`);
    lines.push(`  Limits: ${m.limits}`);
  }
  lines.push('');

  lines.push('--- 3. AUTOMATIC ROUTING DECISIONS BY TASK ---');
  for (const r of reportBase.routingDecisions) {
    lines.push(
      `• ${r.operation.padEnd(22)} => ${r.allowed ? `ALLOWED (${r.selectedModelId}, ${r.execution})` : 'BLOCKED'}${r.fallbackUsed ? ' [FALLBACK]' : ''}`
    );
    lines.push(`  Reason: ${r.reason}`);
  }
  lines.push('');

  lines.push('--- 4. RECENT LIVE TESTS, CONTENT-TYPE & DECODING CHECKS ---');
  if (reportBase.recentEvents.length === 0) {
    lines.push('No live probe/generation diagnostic events recorded in this server session yet.');
  } else {
    for (const ev of reportBase.recentEvents) {
      lines.push(
        `• [${ev.timestamp}] ${ev.ok ? 'PASS' : 'FAIL'} | ${ev.liveTest ? 'LIVE' : 'PROBE'} | ${ev.providerId}:${ev.modelId} | op=${ev.operation} | http=${ev.httpStatus ?? '-'} | latency=${ev.latencyMs ?? '-'}ms`
      );
      lines.push(
        `  content-type=${ev.contentType || '-'} | parse=${ev.parsingStatus || '-'} | decode=${ev.decodingStatus || '-'} | storage=${ev.storageVerified ?? '-'}${ev.errorCategory ? ` | category=${ev.errorCategory}` : ''}`
      );
      lines.push(`  Summary: ${ev.summary}`);
    }
  }
  lines.push('');

  lines.push('--- 5. MISSING CONFIGURATION / PREREQUISITES ---');
  if (reportBase.missingConfiguration.length === 0) {
    lines.push('None.');
  } else {
    for (const mc of reportBase.missingConfiguration) {
      lines.push(`• ${mc.target} (${mc.blocking ? 'BLOCKING' : 'Optional'})`);
      lines.push(`  Purpose: ${mc.purpose}`);
      lines.push(`  Where:   ${mc.whereToConfigure}`);
    }
  }
  lines.push('');

  lines.push('--- 6. RECOMMENDED NEXT ACTIONS ---');
  reportBase.recommendedActions.forEach((act, idx) => {
    lines.push(`${idx + 1}. ${act}`);
  });
  lines.push('======================================================================');

  return {
    ...reportBase,
    reportText: redactSecrets(lines.join('\n')),
  };
}
