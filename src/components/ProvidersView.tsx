import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  FileText,
  HardDrive,
  Lock,
  RefreshCw,
  Server,
  ShieldCheck,
  Sliders,
  Sparkles,
  WifiOff,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  HardwareProfile,
  LocalEndpointsConfig,
  ProviderModelInfo,
  ProviderRecord,
  TaskOperationType,
} from '../shared/contracts';
import { selectModelForOperation } from '../shared/costRouter';
import { evaluateModelFeasibility } from '../shared/hardwareFeasibility';
import { getModelCapabilityProfile } from '../shared/providerCapabilities';
import { extractErrorMessageFromSafeJson, readJsonResponseSafely } from '../shared/httpResponse';
import { ProviderRuntimeStateClient, useCreator } from '../context/CreatorContext';

type ProvidersUiLevel = 'overview' | 'advanced' | 'diagnostics';

const OPERATIONS: Array<{ id: TaskOperationType; label: string }> = [
  { id: 'story_generation', label: 'Story Lab — сценарій' },
  { id: 'text_analysis', label: 'Аналіз тексту та метаданих' },
  { id: 'voice_tts', label: 'Voice Studio — озвучення (TTS)' },
  { id: 'speech_transcription', label: 'Subtitle Studio — STT / Whisper' },
  { id: 'image_generation', label: 'Visual / Thumbnail — зображення' },
  { id: 'music_generation', label: 'Музика / Атмосфера / SFX' },
  { id: 'producer_planning', label: 'AI Producer — Edit Plan' },
  { id: 'video_rendering', label: 'Рендеринг відео (FFmpeg)' },
  { id: 'analytics_insights', label: 'Channel Analytics — аналіз' },
];

interface HardwareCheckPayload {
  serverHardware: HardwareProfile;
  targetHardware: HardwareProfile;
  environmentSeparationNote: string;
}

interface ProviderDiagnosticReportClient {
  reportId: string;
  generatedAt: string;
  environment: {
    executionHost: string;
    userDeviceNote: string;
    ffmpegAvailable: boolean;
    ffmpegDetail: string;
    geminiKeyConfigured: boolean;
    geminiKeyMasked: string;
    routingMode: string;
    allowHostedFreeTier: boolean;
    paidApiOptIn: boolean;
  };
  routingDecisions: Array<{
    operation: TaskOperationType;
    allowed: boolean;
    selectedModelId: string | null;
    selectedModelName: string | null;
    execution: string;
    fallbackUsed: boolean;
    reason: string;
  }>;
  recentEvents: Array<{
    timestamp: string;
    providerId: string;
    modelId: string;
    operation: string;
    ok: boolean;
    liveTest: boolean;
    httpStatus?: number;
    latencyMs?: number;
    contentType?: string;
    parsingStatus?: string;
    decodingStatus?: string;
    errorCategory?: string;
    summary: string;
  }>;
  recommendedActions: string[];
  reportText: string;
}

export const ProvidersView: React.FC = () => {
  const { data, updateGlobalSettings, refreshProviderStatus, notify, t } = useCreator();

  const [level, setLevel] = useState<ProvidersUiLevel>('overview');
  const [probing, setProbing] = useState(false);
  const [liveProviders, setLiveProviders] = useState<ProviderRecord[] | null>(null);
  const [liveModels, setLiveModels] = useState<ProviderModelInfo[] | null>(null);
  const [liveRuntimeStates, setLiveRuntimeStates] = useState<Record<string, ProviderRuntimeStateClient> | null>(null);
  const [detectedLlmModels, setDetectedLlmModels] = useState<string[]>([]);
  const [hwCheck, setHwCheck] = useState<HardwareCheckPayload | null>(null);
  const [diagReport, setDiagReport] = useState<ProviderDiagnosticReportClient | null>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [testingTarget, setTestingTarget] = useState<string | null>(null);

  const [endpointsDraft, setEndpointsDraft] = useState<LocalEndpointsConfig | null>(null);
  const [hardwareDraft, setHardwareDraft] = useState<HardwareProfile | null>(null);

  const loadDiagnosticReport = useCallback(async () => {
    setLoadingDiag(true);
    try {
      const res = await fetch('/api/providers/diagnostic-report');
      const parsed = await readJsonResponseSafely<{ report?: ProviderDiagnosticReportClient; error?: string }>(res);
      if (parsed.ok && parsed.data?.report) {
        setDiagReport(parsed.data.report);
      }
    } catch {
      // Non-fatal
    } finally {
      setLoadingDiag(false);
    }
  }, []);

  useEffect(() => {
    if (data?.settings.routing) {
      setEndpointsDraft((prev) => prev ?? data.settings.routing.localEndpoints);
      setHardwareDraft((prev) => prev ?? data.settings.routing.targetHardware);
    }
  }, [data?.settings.routing]);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch('/api/system/hardware-check');
        const parsed = await readJsonResponseSafely<HardwareCheckPayload>(res);
        if (parsed.ok && parsed.data) {
          setHwCheck(parsed.data);
        }
      } catch {
        // Non-fatal
      }
      const statusPayload = await refreshProviderStatus();
      if (statusPayload) {
        setLiveProviders(statusPayload.providers);
        setLiveModels(statusPayload.models);
        setLiveRuntimeStates(statusPayload.runtimeStates);
      }
      await loadDiagnosticReport();
    })();
  }, [loadDiagnosticReport, refreshProviderStatus]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const routing = data?.settings.routing;
  const providers = liveProviders || data?.providers || [];
  const models = liveModels || data?.models || [];
  const runtimeStates = liveRuntimeStates || data?.providerRuntimeStates || {};

  // Plain-language task readiness calculation for Normal User View (Level 1)
  const taskReadinessCards = useMemo(() => {
    if (!routing) return [];
    const evaluateTask = (params: {
      id: string;
      title: string;
      operation: TaskOperationType;
      allowPlaceholder?: boolean;
      limitedWhenPlaceholder?: boolean;
      readyHint: string;
      limitedHint: string;
      setupHint: string;
    }) => {
      const decision = selectModelForOperation({
        operation: params.operation,
        models,
        routing,
        allowPlaceholderFallback: Boolean(params.allowPlaceholder),
        nowMs,
      });

      if (decision.allowed && decision.selectedModel) {
        const isLimited =
          params.limitedWhenPlaceholder && decision.fallbackType === 'local_placeholder';
        return {
          id: params.id,
          title: params.title,
          state: isLimited ? ('limited' as const) : ('ready' as const),
          engineName: decision.selectedModel.name,
          explanation: isLimited ? params.limitedHint : params.readyHint,
        };
      }

      return {
        id: params.id,
        title: params.title,
        state: 'needs_setup' as const,
        engineName: 'Не підключено',
        explanation: decision.blockedReason || params.setupHint,
      };
    };

    return [
      evaluateTask({
        id: 'story',
        title: 'Текст і сценарії (Story Lab)',
        operation: 'story_generation',
        readyHint: 'Автоматична генерація сценаріїв і редагування сцен готові до роботи.',
        limitedHint: 'Доступний базовий режим.',
        setupHint:
          'Увімкніть безкоштовний хмарний рівень (Hosted Free Tier) або підключіть локальний LLM у розширених налаштуваннях.',
      }),
      evaluateTask({
        id: 'voice',
        title: 'Озвучення голосом (Voice Studio)',
        operation: 'voice_tts',
        allowPlaceholder: true,
        limitedWhenPlaceholder: true,
        readyHint: 'Синтез живого мовлення готовий для сцен.',
        limitedHint:
          'Доступний лише локальний тоновий WAV-таймінг (без вимови слів) або ручне завантаження аудіо. Для голосу увімкніть Hosted Free Tier або Piper TTS.',
        setupHint: 'Увімкніть Hosted Free Tier (Gemini TTS) або запустіть локальний Piper TTS.',
      }),
      evaluateTask({
        id: 'visual',
        title: 'Зображення сцен (Visual Studio)',
        operation: 'image_generation',
        allowPlaceholder: true,
        limitedWhenPlaceholder: true,
        readyHint: 'Локальна дифузійна генерація зображень активна.',
        limitedHint:
          'Доступні локальні процедурні прев’ю-кадри за контекстом сцен та завантаження власних зображень (без платних API).',
        setupHint: 'Можна завантажувати власні зображення або використовувати процедурні прев’ю-кадри.',
      }),
      evaluateTask({
        id: 'subtitles',
        title: 'Субтитри (опційно)',
        operation: 'speech_transcription',
        allowPlaceholder: true,
        limitedWhenPlaceholder: false,
        readyHint:
          'Працює автоматична синхронізація субтитрів зі сценарієм (етап можна також безпечно пропустити).',
        limitedHint: 'Доступна синхронізація зі сценарієм або імпорт SRT/VTT.',
        setupHint: 'Етап субтитрів є необов’язковим і не блокує рендер.',
      }),
      evaluateTask({
        id: 'audio',
        title: 'Музика, атмосфера та SFX',
        operation: 'music_generation',
        allowPlaceholder: true,
        limitedWhenPlaceholder: false,
        readyHint: 'Вбудований генератор фонової музики/атмосфери та імпорт власних доріжок активні.',
        limitedHint: 'Працює локальний FFmpeg аудіосинтез.',
        setupHint: 'Підключіть ACE-Step або використовуйте вбудовані звукові доріжки.',
      }),
      evaluateTask({
        id: 'video',
        title: 'Фінальний відеорендер (MP4)',
        operation: 'video_rendering',
        allowPlaceholder: false,
        readyHint: 'Вбудований FFmpeg-рушій на сервері готовий до збірки MP4-відео.',
        limitedHint: 'FFmpeg готовий.',
        setupHint: 'Перевірте наявність FFmpeg у технічній діагностиці.',
      }),
    ];
  }, [models, nowMs, routing]);

  if (!data || !routing) return null;

  const activeEndpoints = endpointsDraft || routing.localEndpoints;
  const activeHardware = hardwareDraft || routing.targetHardware;

  const hostedConfigured = models.some((m) => m.execution === 'hosted_optional' && m.configured);
  const readyCount = taskReadinessCards.filter((c) => c.state === 'ready').length;
  const setupNeededCount = taskReadinessCards.filter((c) => c.state === 'needs_setup').length;
  const overallStatus = probing
    ? 'checking'
    : setupNeededCount > 0
      ? 'limited'
      : readyCount === taskReadinessCards.length
        ? 'ready'
        : 'limited';

  const runLiveTest = async (target: string) => {
    setTestingTarget(target);
    try {
      const res = await fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, localEndpoints: activeEndpoints }),
      });
      const parsed = await readJsonResponseSafely<{
        providers?: ProviderRecord[];
        models?: ProviderModelInfo[];
        runtimeStates?: Record<string, ProviderRuntimeStateClient>;
        testResult?: { ok?: boolean; message?: string };
        error?: string;
      }>(res);
      if (!parsed.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка тестування'));
      }
      const json = parsed.data;
      if (json.providers) setLiveProviders(json.providers);
      if (json.models) setLiveModels(json.models);
      if (json.runtimeStates) setLiveRuntimeStates(json.runtimeStates);
      await loadDiagnosticReport();
      const tRes = json.testResult;
      notify(tRes?.ok ? 'success' : 'info', tRes?.message || 'Тест виконано.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка тестування провайдера');
    } finally {
      setTestingTarget(null);
    }
  };

  const runProbe = async (overrideEndpoints?: LocalEndpointsConfig) => {
    setProbing(true);
    try {
      const res = await fetch('/api/providers/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localEndpoints: overrideEndpoints || activeEndpoints }),
      });
      const parsed = await readJsonResponseSafely<{
        providers?: ProviderRecord[];
        models?: ProviderModelInfo[];
        runtimeStates?: Record<string, ProviderRuntimeStateClient>;
        probeResults?: Array<{ key?: string; detectedModels?: string[] }>;
        error?: string;
      }>(res);
      if (!parsed.ok || !parsed.data) {
        throw new Error(extractErrorMessageFromSafeJson(parsed, 'Помилка перевірки'));
      }
      const json = parsed.data;
      if (json.providers) setLiveProviders(json.providers);
      if (json.models) setLiveModels(json.models);
      if (json.runtimeStates) setLiveRuntimeStates(json.runtimeStates);
      const llmProbe = (json.probeResults || []).find((p) => p.key === 'llm');
      if (llmProbe?.detectedModels?.length) {
        setDetectedLlmModels(llmProbe.detectedModels);
      }
      await loadDiagnosticReport();
      notify('success', 'Стан доступних AI-провайдерів оновлено.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка опитування серверів');
    } finally {
      setProbing(false);
    }
  };

  const toggleHostedFreeTier = async () => {
    await updateGlobalSettings({
      routing: {
        ...routing,
        allowHostedFreeTier: !routing.allowHostedFreeTier,
        paidApiOptIn: false,
      },
    });
    const statusPayload = await refreshProviderStatus();
    if (statusPayload) {
      setLiveProviders(statusPayload.providers);
      setLiveModels(statusPayload.models);
      setLiveRuntimeStates(statusPayload.runtimeStates);
    }
    await loadDiagnosticReport();
  };

  const saveLocalEndpointsAndHardware = async () => {
    await updateGlobalSettings({
      routing: {
        ...routing,
        paidApiOptIn: false,
        localEndpoints: activeEndpoints,
        targetHardware: activeHardware,
      },
    });
    await runProbe(activeEndpoints);
  };

  return (
    <div className="max-w-7xl mx-auto px-6 py-6 space-y-6">
      {/* Header & Level Navigation */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            {t('providers_title')}
          </h1>
          <p className="text-sm text-slate-500 mt-1">{t('providers_subtitle')}</p>
        </div>
        <button
          type="button"
          disabled={probing}
          onClick={() => void runProbe()}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${probing ? 'animate-spin' : ''}`} />
          {probing ? t('probing_btn') : t('probe_btn')}
        </button>
      </div>

      {/* 3-Level Progressive Switcher */}
      <div
        role="tablist"
        aria-label="Рівні налаштувань AI Провайдерів"
        className="flex flex-wrap gap-2 border-b border-slate-200 pb-3"
      >
        <button
          type="button"
          role="tab"
          aria-selected={level === 'overview'}
          onClick={() => setLevel('overview')}
          className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border cursor-pointer transition-colors ${
            level === 'overview'
              ? 'bg-slate-900 text-white border-slate-900'
              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          {t('providers_tab_overview')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={level === 'advanced'}
          onClick={() => setLevel('advanced')}
          className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border cursor-pointer transition-colors ${
            level === 'advanced'
              ? 'bg-slate-900 text-white border-slate-900'
              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
          }`}
        >
          <Sliders className="w-3.5 h-3.5" />
          {t('providers_tab_advanced')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={level === 'diagnostics'}
          onClick={() => setLevel('diagnostics')}
          className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border cursor-pointer transition-colors ${
            level === 'diagnostics'
              ? 'bg-slate-900 text-white border-slate-900'
              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
          }`}
        >
          <Wrench className="w-3.5 h-3.5" />
          {t('providers_tab_diagnostics')}
        </button>
      </div>

      {/* ================================================================ */}
      {/* LEVEL 1: NORMAL USER VIEW (DEFAULT — ZERO HARDWARE/INFRA NOISE)   */}
      {/* ================================================================ */}
      {level === 'overview' && (
        <div className="space-y-6">
          {/* Plain-language Status & Zero-Cost Summary */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2.5">
                  {overallStatus === 'ready' ? (
                    <CheckCircle2 className="w-5 h-5 text-emerald-700" />
                  ) : overallStatus === 'checking' ? (
                    <RefreshCw className="w-5 h-5 text-slate-700 animate-spin" />
                  ) : (
                    <AlertTriangle className="w-5 h-5 text-amber-600" />
                  )}
                  <h2 className="text-base font-semibold text-slate-900">
                    {overallStatus === 'ready'
                      ? 'AI-функції готові до роботи'
                      : overallStatus === 'checking'
                        ? 'Перевірка доступних AI-сервісів...'
                        : 'Частина AI-функцій працює з обмеженнями або очікує увімкнення'}
                  </h2>
                </div>
                <p className="text-xs text-slate-600">
                  Режим за замовчуванням:{' '}
                  <strong>
                    {routing.mode === 'automatic' ? 'Автоматичний вибір безкоштовних моделей' : 'Ручний вибір'}
                  </strong>{' '}
                  · Платні API назавжди вимкнено (Zero-Cost Only).
                </p>
              </div>
              <span
                className={`px-3 py-1 rounded-md text-xs font-semibold border ${
                  overallStatus === 'ready'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                {readyCount} / {taskReadinessCards.length} напрямів готові повністю
              </span>
            </div>

            {/* Actionable One-Click Free Tier Toggle when key is configured on server */}
            <div className="p-4 rounded-lg border border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1 max-w-2xl">
                <div className="text-xs font-semibold text-slate-900">
                  Опційний безкоштовний хмарний AI (Gemini Free Tier)
                </div>
                <div className="text-xs text-slate-600 leading-relaxed">
                  {!hostedConfigured
                    ? 'Ключ GEMINI_API_KEY на сервері ще не задано. Без нього працюють локально підключені сервери або вбудований рендер FFmpeg.'
                    : routing.allowHostedFreeTier
                      ? 'Увімкнено: сценарії, озвучення та транскрипція можуть використовувати безкоштовний хмарний рівень Gemini (у межах безкоштовних квот, без білінгу).'
                      : 'Ключ налаштовано на сервері, але хмарні запити вимкнено. Увімкніть цей перемикач, якщо хочете генерувати сценарії та озвучення без локальних серверів.'}
                </div>
              </div>
              {hostedConfigured && (
                <button
                  type="button"
                  data-testid="toggle-hosted-free-tier-btn"
                  onClick={() => void toggleHostedFreeTier()}
                  className={`px-4 py-2 text-xs font-semibold rounded-lg cursor-pointer shrink-0 ${
                    routing.allowHostedFreeTier
                      ? 'bg-white border border-slate-300 text-slate-800 hover:bg-slate-100'
                      : 'bg-slate-900 text-white hover:bg-slate-800'
                  }`}
                >
                  {routing.allowHostedFreeTier
                    ? 'Вимкнути хмарний AI'
                    : 'Увімкнути безкоштовний хмарний AI'}
                </button>
              )}
            </div>
          </div>

          {/* Task-Level Readiness Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {taskReadinessCards.map((card) => (
              <div
                key={card.id}
                className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col justify-between space-y-3"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">{card.title}</h3>
                    <span
                      className={`px-2 py-0.5 text-[11px] font-semibold rounded border shrink-0 ${
                        card.state === 'ready'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : card.state === 'limited'
                            ? 'bg-amber-50 border-amber-200 text-amber-900'
                            : 'bg-red-50 border-red-200 text-red-800'
                      }`}
                    >
                      {card.state === 'ready'
                        ? t('status_ready')
                        : card.state === 'limited'
                          ? t('status_limited')
                          : t('status_needs_setup')}
                    </span>
                  </div>
                  <div className="text-xs text-slate-600 leading-relaxed">{card.explanation}</div>
                </div>
                <div className="pt-2 border-t border-slate-100 text-[11px] text-slate-500 flex items-center justify-between gap-2">
                  <span>Активний рушій:</span>
                  <span className="font-medium text-slate-800 truncate">{card.engineName}</span>
                </div>
              </div>
            ))}
          </div>

          {/* Subtle navigation links to Advanced & Diagnostics */}
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500 pt-2">
            <span>
              Складні технічні параметри (адреси портів, VRAM, квантування, журнали API) приховані у розширених вкладках.
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setLevel('advanced')}
                className="text-slate-700 hover:text-slate-900 font-medium underline cursor-pointer"
              >
                {t('providers_tab_advanced')}
              </button>
              <button
                type="button"
                onClick={() => setLevel('diagnostics')}
                className="text-slate-700 hover:text-slate-900 font-medium underline cursor-pointer"
              >
                {t('providers_tab_diagnostics')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================ */}
      {/* LEVEL 2: ADVANCED SETTINGS (ROUTING, OVERRIDES, LOCAL ENDPOINTS)  */}
      {/* ================================================================ */}
      {level === 'advanced' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-emerald-700" />
                <h2 className="text-base font-semibold text-slate-900">
                  Маршрутизація та виключення платних API
                </h2>
              </div>

              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-900 leading-relaxed">
                <strong>Платні API та підписки заблоковано назавжди:</strong> система ніколи не викликає платні сервіси автоматично й не вимагає підписки.
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void updateGlobalSettings({ routing: { ...routing, mode: 'automatic', paidApiOptIn: false } })
                  }
                  className={`px-4 py-2 text-xs font-semibold rounded-lg border cursor-pointer ${
                    routing.mode === 'automatic'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-300'
                  }`}
                >
                  Automatic (Локальні спочатку → Hosted опційно)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void updateGlobalSettings({ routing: { ...routing, mode: 'manual', paidApiOptIn: false } })
                  }
                  className={`px-4 py-2 text-xs font-semibold rounded-lg border cursor-pointer ${
                    routing.mode === 'manual'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-300'
                  }`}
                >
                  Manual Selection (Ручний вибір)
                </button>
              </div>

              <label className="flex items-start gap-2.5 text-xs text-slate-700 pt-2 border-t border-slate-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={routing.failoverEnabled}
                  onChange={(e) =>
                    void updateGlobalSettings({
                      routing: { ...routing, failoverEnabled: e.target.checked, paidApiOptIn: false },
                    })
                  }
                  className="mt-0.5"
                />
                <span>
                  <strong>Безпечний Zero-Cost Failover:</strong> при збої одного безкоштовного провайдера переходити лише на інший схвалений безкоштовний/локальний провайдер (ніколи на платний).
                </span>
              </label>

              {routing.mode === 'manual' && (
                <div className="space-y-3 pt-2 border-t border-slate-100">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-slate-800">Призначення основних і резервних моделей вручну:</div>
                    <button
                      type="button"
                      onClick={() =>
                        void updateGlobalSettings({
                          routing: { ...routing, mode: 'automatic', paidApiOptIn: false },
                        })
                      }
                      className="text-[11px] font-semibold text-slate-700 hover:text-slate-900 underline cursor-pointer"
                    >
                      Повернутися до автоматичного
                    </button>
                  </div>
                  {OPERATIONS.map((op) => {
                    const eligible = models.filter(
                      (m) => m.operations.includes(op.id) && m.execution !== 'excluded_paid'
                    );
                    const primaryId = routing.manualSelections[op.id] || '';
                    const backupList = routing.backupSelections?.[op.id] || [];
                    const backup1 = backupList[0] || '';
                    const backupEligible = eligible.filter((m) => m.id !== primaryId);
                    return (
                      <div key={op.id} className="space-y-1.5 pb-2 border-b border-slate-100 last:border-b-0">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-slate-700 font-medium">{op.label}</span>
                          <select
                            aria-label={`Вибір моделі для ${op.label}`}
                            value={primaryId}
                            onChange={(e) =>
                              void updateGlobalSettings({
                                routing: {
                                  ...routing,
                                  manualSelections: { ...routing.manualSelections, [op.id]: e.target.value },
                                },
                              })
                            }
                            className="px-2.5 py-1 border border-slate-300 rounded bg-white max-w-[260px]"
                          >
                            <option value="">Автовибір (локальний пріоритет)</option>
                            {eligible.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name} ({m.execution === 'local' ? 'Local' : 'Hosted Optional'})
                              </option>
                            ))}
                          </select>
                        </div>
                        {routing.failoverEnabled && backupEligible.length > 0 && (
                          <div className="flex items-center justify-between gap-2 text-[11px] pl-3">
                            <span className="text-slate-500">Резерв #1 (Backup pool):</span>
                            <select
                              aria-label={`Резервна модель для ${op.label}`}
                              value={backup1}
                              onChange={(e) => {
                                const nextVal = e.target.value;
                                const nextBackups = { ...(routing.backupSelections || {}) };
                                if (nextVal) {
                                  nextBackups[op.id] = [nextVal];
                                } else {
                                  delete nextBackups[op.id];
                                }
                                void updateGlobalSettings({
                                  routing: {
                                    ...routing,
                                    backupSelections: nextBackups,
                                  },
                                });
                              }}
                              className="px-2 py-0.5 border border-slate-200 rounded bg-slate-50 max-w-[260px]"
                            >
                              <option value="">Автоматичний резерв (усі інші безкоштовні)</option>
                              {backupEligible.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Provider & Model Enable / Disable Controls */}
              <div className="space-y-2 pt-3 border-t border-slate-100">
                <div className="text-xs font-semibold text-slate-800">
                  Керування активністю провайдерів / моделей (Enable / Disable):
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                  {providers
                    .filter((p) => p.id !== 'excluded_paid')
                    .map((prov) => {
                      const isDisabled = routing.disabledProviderIds?.includes(prov.id) ?? false;
                      return (
                        <label
                          key={prov.id}
                          className={`flex items-center gap-2 px-2.5 py-1.5 rounded border cursor-pointer ${
                            isDisabled
                              ? 'bg-rose-50/70 border-rose-200 text-rose-900'
                              : 'bg-slate-50 border-slate-200 text-slate-700'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={!isDisabled}
                            onChange={(e) => {
                              const current = routing.disabledProviderIds || [];
                              const nextDisabled = e.target.checked
                                ? current.filter((id) => id !== prov.id)
                                : [...current, prov.id];
                              void updateGlobalSettings({
                                routing: {
                                  ...routing,
                                  disabledProviderIds: nextDisabled,
                                  paidApiOptIn: false,
                                },
                              });
                            }}
                          />
                          <span className="truncate font-medium">{prov.name}</span>
                        </label>
                      );
                    })}
                </div>
              </div>
            </div>

            {/* Hosted Free Tier Explicit Policy Toggle */}
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-slate-900">
                  Опційний хмарний Hosted Free Tier
                </h2>
                <span
                  className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${
                    routing.allowHostedFreeTier
                      ? 'bg-amber-50 border-amber-300 text-amber-900'
                      : 'bg-slate-100 border-slate-300 text-slate-700'
                  }`}
                >
                  {routing.allowHostedFreeTier ? 'Увімкнено (Опційно)' : 'Вимкнено (Strict Local)'}
                </span>
              </div>

              <p className="text-xs text-slate-600 leading-relaxed">
                Безкоштовні хмарні тарифи (Gemini Free Tier) не є гарантованою заміною локальних моделей: вони{' '}
                <strong>обмежені квотами, можуть змінюватися і не гарантовані</strong>. Ви можете повністю вимкнути всі хмарні провайдери та працювати виключно локально.
              </p>

              <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
                <div className="text-xs text-slate-700">
                  {routing.allowHostedFreeTier
                    ? 'Hosted Free Tier дозволено як опційний резерв (після локальних моделей).'
                    : 'Усі хмарні AI-провайдери повністю вимкнено. Використовуються тільки локальні рушії.'}
                </div>
                <button
                  type="button"
                  onClick={() => void toggleHostedFreeTier()}
                  className={`px-3.5 py-2 text-xs font-semibold rounded-md cursor-pointer shrink-0 ${
                    routing.allowHostedFreeTier
                      ? 'bg-white border border-slate-300 text-slate-800 hover:bg-slate-100'
                      : 'bg-slate-900 text-white hover:bg-slate-800'
                  }`}
                >
                  {routing.allowHostedFreeTier ? 'Вимкнути Hosted провайдери' : 'Увімкнути Hosted Free Tier'}
                </button>
              </div>
            </div>
          </div>

          {/* Optional Local Endpoints Configuration */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Server className="w-5 h-5 text-slate-700" />
                <div>
                  <h2 className="text-base font-semibold text-slate-900">
                    Підключення зовнішніх локальних AI-серверів (Опційно, 0 $ API)
                  </h2>
                  <p className="text-xs text-slate-500">
                    Ollama, llama.cpp / LM Studio, Piper / Kokoro / Qwen3-TTS, ComfyUI / Diffusers, Faster-Whisper та ACE-Step.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void saveLocalEndpointsAndHardware()}
                className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
              >
                Зберегти і перевірити endpoints
              </button>
            </div>

            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-950 leading-relaxed">
              <strong>Важливо про 127.0.0.1 у хмарному контейнері:</strong> адреса{' '}
              <span className="font-mono">http://127.0.0.1:...</span> перевіряється відносно <strong>сервера бекенда</strong>, а не вашого телефону чи домашнього ПК. Публічні тунелі є лише опційним розширеним способом підключення.
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
              <div className="p-3 border border-slate-200 rounded-lg space-y-2">
                <div className="font-semibold text-slate-900">1. LLM (Story / Producer / Metadata)</div>
                <select
                  aria-label="Локальний LLM бекенд"
                  value={activeEndpoints.llmBackend}
                  onChange={(e) =>
                    setEndpointsDraft({ ...activeEndpoints, llmBackend: e.target.value as 'ollama' | 'openai_compat' })
                  }
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="ollama">Ollama (/api/chat)</option>
                  <option value="openai_compat">LM Studio / llama.cpp (/v1/chat/completions)</option>
                </select>
                <input
                  aria-label="LLM URL"
                  value={activeEndpoints.llmBaseUrl}
                  onChange={(e) => setEndpointsDraft({ ...activeEndpoints, llmBaseUrl: e.target.value })}
                  placeholder="http://127.0.0.1:11434"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
                <input
                  aria-label="LLM Модель"
                  value={activeEndpoints.llmModelName}
                  onChange={(e) => setEndpointsDraft({ ...activeEndpoints, llmModelName: e.target.value })}
                  placeholder="qwen2.5:7b-instruct"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
                {detectedLlmModels.length > 0 && (
                  <div className="text-[11px] text-emerald-700">
                    Виявлено моделі: {detectedLlmModels.slice(0, 4).join(', ')}
                  </div>
                )}
              </div>

              <div className="p-3 border border-slate-200 rounded-lg space-y-2">
                <div className="font-semibold text-slate-900">2. TTS (Voice Studio)</div>
                <select
                  aria-label="Локальний TTS бекенд"
                  value={activeEndpoints.ttsBackend}
                  onChange={(e) =>
                    setEndpointsDraft({
                      ...activeEndpoints,
                      ttsBackend: e.target.value as LocalEndpointsConfig['ttsBackend'],
                    })
                  }
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="piper_http">Piper HTTP (підтримує українську uk_UA)</option>
                  <option value="kokoro_http">Kokoro-82M HTTP (EN/JA/ZH/ES/FR — без UK)</option>
                  <option value="qwen3_tts_http">Qwen3-TTS HTTP</option>
                  <option value="local_wav">Local FFmpeg WAV Synth (лише таймінг)</option>
                </select>
                <input
                  aria-label="TTS URL"
                  value={activeEndpoints.ttsBaseUrl}
                  onChange={(e) => setEndpointsDraft({ ...activeEndpoints, ttsBaseUrl: e.target.value })}
                  placeholder="http://127.0.0.1:5000"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
                <input
                  aria-label="TTS Голос"
                  value={activeEndpoints.ttsVoiceId}
                  onChange={(e) => setEndpointsDraft({ ...activeEndpoints, ttsVoiceId: e.target.value })}
                  placeholder="uk_UA-ukrainian_tts-medium"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
              </div>

              <div className="p-3 border border-slate-200 rounded-lg space-y-2">
                <div className="font-semibold text-slate-900">3. Image (Visual / Thumbnails)</div>
                <select
                  aria-label="Локальний Image бекенд"
                  value={activeEndpoints.imageBackend}
                  onChange={(e) =>
                    setEndpointsDraft({
                      ...activeEndpoints,
                      imageBackend: e.target.value as LocalEndpointsConfig['imageBackend'],
                    })
                  }
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="comfyui">ComfyUI (FLUX.1-schnell / SDXL)</option>
                  <option value="automatic1111">Automatic1111 WebUI API (SDXL)</option>
                  <option value="diffusers_http">Hugging Face Diffusers HTTP</option>
                  <option value="local_procedural">Local Procedural PNG Renderer</option>
                </select>
                <input
                  aria-label="Image URL"
                  value={activeEndpoints.imageBaseUrl}
                  onChange={(e) => setEndpointsDraft({ ...activeEndpoints, imageBaseUrl: e.target.value })}
                  placeholder="http://127.0.0.1:8188"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
              </div>

              <div className="p-3 border border-slate-200 rounded-lg space-y-2">
                <div className="font-semibold text-slate-900">4. STT (Subtitle Studio — Опційно)</div>
                <select
                  aria-label="Локальний STT бекенд"
                  value={activeEndpoints.sttBackend}
                  onChange={(e) =>
                    setEndpointsDraft({
                      ...activeEndpoints,
                      sttBackend: e.target.value as LocalEndpointsConfig['sttBackend'],
                    })
                  }
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="faster_whisper_http">Faster-Whisper HTTP</option>
                  <option value="whisper_cpp_http">whisper.cpp HTTP</option>
                  <option value="script_sync">Детермінована синхронізація сценарію</option>
                </select>
                <input
                  aria-label="STT URL"
                  value={activeEndpoints.sttBaseUrl}
                  onChange={(e) => setEndpointsDraft({ ...activeEndpoints, sttBaseUrl: e.target.value })}
                  placeholder="http://127.0.0.1:9000"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
              </div>

              <div className="p-3 border border-slate-200 rounded-lg space-y-2">
                <div className="font-semibold text-slate-900">5. Music / Ambience / SFX</div>
                <select
                  aria-label="Локальний Audio бекенд"
                  value={activeEndpoints.audioBackend}
                  onChange={(e) =>
                    setEndpointsDraft({
                      ...activeEndpoints,
                      audioBackend: e.target.value as LocalEndpointsConfig['audioBackend'],
                    })
                  }
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="ace_step_http">ACE-Step HTTP (Local Music AI)</option>
                  <option value="local_synth">Local FFmpeg Synth + Вільні бібліотеки</option>
                </select>
                <input
                  aria-label="Audio URL"
                  value={activeEndpoints.audioBaseUrl}
                  onChange={(e) => setEndpointsDraft({ ...activeEndpoints, audioBaseUrl: e.target.value })}
                  placeholder="http://127.0.0.1:7865"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================ */}
      {/* LEVEL 3: TECHNICAL DIAGNOSTICS / ADMIN + DIAGNOSTIC TXT REPORT    */}
      {/* ================================================================ */}
      {level === 'diagnostics' && (
        <div className="space-y-6">
          {/* Dedicated AI Providers Diagnostic Report + TXT Download */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <FileText className="w-5 h-5 text-slate-700" />
                <div>
                  <h2 className="text-base font-semibold text-slate-900">{t('providers_diag_title')}</h2>
                  <p className="text-xs text-slate-500">
                    Окремий технічний звіт по AI-провайдерах, квотах, маршрутизації та декодуванню відповідей (усі секрети замасковано).
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={loadingDiag}
                  onClick={() => void loadDiagnosticReport()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingDiag ? 'animate-spin' : ''}`} />
                  {t('providers_diag_refresh')}
                </button>
                <a
                  href="/api/providers/diagnostic-report/download"
                  download
                  data-testid="download-provider-diagnostic-txt"
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" />
                  {t('providers_diag_download')}
                </a>
              </div>
            </div>

            {diagReport && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                    <div className="text-slate-500">Execution Host</div>
                    <div className="font-mono font-semibold text-slate-900">{diagReport.environment.executionHost}</div>
                  </div>
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                    <div className="text-slate-500">GEMINI_API_KEY</div>
                    <div className="font-mono font-semibold text-slate-900 truncate">
                      {diagReport.environment.geminiKeyMasked}
                    </div>
                  </div>
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                    <div className="text-slate-500">FFmpeg Engine</div>
                    <div className="font-mono font-semibold text-emerald-700">
                      {diagReport.environment.ffmpegAvailable ? 'READY' : 'MISSING'}
                    </div>
                  </div>
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                    <div className="text-slate-500">Live Events Captured</div>
                    <div className="font-mono font-semibold text-slate-900">{diagReport.recentEvents.length}</div>
                  </div>
                </div>

                <pre className="p-3 bg-slate-950 text-slate-100 rounded-lg text-[11px] font-mono overflow-x-auto max-h-72 leading-relaxed">
                  {diagReport.reportText}
                </pre>
              </div>
            )}
          </div>

          {/* Hardware & Feasibility Checker */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Cpu className="w-5 h-5 text-slate-700" />
                <div>
                  <h2 className="text-base font-semibold text-slate-900">
                    Середовище виконання vs Обладнання користувача (Target Hardware Profile)
                  </h2>
                  <p className="text-xs text-slate-500">
                    Профіль бекенда відокремлений від пристрою користувача. Для CPU завжди доступні легкі квантовані або вбудовані інструменти.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void saveLocalEndpointsAndHardware()}
                className="px-3.5 py-1.5 text-xs font-medium text-slate-800 border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Оновити оцінку сумісності
              </button>
            </div>

            {hwCheck && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                  <div className="font-semibold text-slate-900">Профіль сервера / Cloud IDE (де працює бекенд)</div>
                  <div className="font-mono text-slate-700">
                    {hwCheck.serverHardware.os} · {hwCheck.serverHardware.deviceClass} · {hwCheck.serverHardware.cpuCores} CPU · {hwCheck.serverHardware.ramGb} GB RAM · {hwCheck.serverHardware.vramGb} GB VRAM · {hwCheck.serverHardware.freeStorageGb} GB диска
                  </div>
                  <div className="text-[11px] text-amber-800">{hwCheck.environmentSeparationNote}</div>
                </div>
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg space-y-1">
                  <div className="font-semibold text-emerald-950">Цільовий профіль для локальних ваг (Target Profile)</div>
                  <div className="font-mono text-emerald-900">
                    {activeHardware.os} · {activeHardware.deviceClass} · {activeHardware.ramGb} GB RAM · {activeHardware.vramGb} GB VRAM ({activeHardware.gpuName}) · {activeHardware.freeStorageGb} GB диска
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 md:grid-cols-6 gap-3 text-xs">
              <div>
                <label className="block text-slate-600 mb-1" htmlFor="hw-os">ОС цільової машини</label>
                <select
                  id="hw-os"
                  value={activeHardware.os}
                  onChange={(e) => setHardwareDraft({ ...activeHardware, os: e.target.value as HardwareProfile['os'] })}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="windows">Windows</option>
                  <option value="linux">Linux</option>
                  <option value="macos">macOS</option>
                  <option value="android">Android</option>
                  <option value="ios">iOS</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1" htmlFor="hw-class">Клас пристрою</label>
                <select
                  id="hw-class"
                  value={activeHardware.deviceClass}
                  onChange={(e) =>
                    setHardwareDraft({
                      ...activeHardware,
                      deviceClass: e.target.value as HardwareProfile['deviceClass'],
                    })
                  }
                  className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="desktop_gpu">ПК з дискретним GPU</option>
                  <option value="laptop">Ноутбук</option>
                  <option value="desktop_cpu">ПК (тільки CPU)</option>
                  <option value="cloud_ide">Cloud IDE / Sandbox</option>
                  <option value="mobile">Телефон / Планшет</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1" htmlFor="hw-ram">RAM (GB)</label>
                <input
                  id="hw-ram"
                  type="number"
                  min={1}
                  max={512}
                  value={activeHardware.ramGb}
                  onChange={(e) => setHardwareDraft({ ...activeHardware, ramGb: Number(e.target.value) })}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1" htmlFor="hw-vram">GPU VRAM (GB)</label>
                <input
                  id="hw-vram"
                  type="number"
                  min={0}
                  max={192}
                  value={activeHardware.vramGb}
                  onChange={(e) => setHardwareDraft({ ...activeHardware, vramGb: Number(e.target.value) })}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1" htmlFor="hw-disk">Вільний диск (GB)</label>
                <input
                  id="hw-disk"
                  type="number"
                  min={1}
                  max={10000}
                  value={activeHardware.freeStorageGb}
                  onChange={(e) => setHardwareDraft({ ...activeHardware, freeStorageGb: Number(e.target.value) })}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded tabular-nums"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1" htmlFor="hw-gpu">Назва GPU</label>
                <input
                  id="hw-gpu"
                  value={activeHardware.gpuName}
                  onChange={(e) => setHardwareDraft({ ...activeHardware, gpuName: e.target.value })}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded"
                />
              </div>
            </div>
          </div>

          {/* Provider Cards */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h2 className="text-base font-semibold text-slate-900">Реєстр провайдерів і рантаймів</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
              {providers.map((p) => {
                const rt = runtimeStates[p.id];
                const cooldownRemainSec =
                  rt?.cooldownUntil && Date.parse(rt.cooldownUntil) > nowMs
                    ? Math.ceil((Date.parse(rt.cooldownUntil) - nowMs) / 1000)
                    : 0;
                return (
                  <div key={p.id} className="border border-slate-200 rounded-lg p-3.5 space-y-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-semibold text-slate-900">{p.name}</span>
                      {cooldownRemainSec > 0 ? (
                        <span className="inline-flex items-center gap-1 text-red-700 font-medium shrink-0 tabular-nums">
                          <Clock className="w-3.5 h-3.5" /> Cooldown {cooldownRemainSec}s
                        </span>
                      ) : p.connected ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700 font-medium shrink-0">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Активний
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-amber-700 font-medium shrink-0">
                          <Lock className="w-3.5 h-3.5" /> Офлайн / Опц.
                        </span>
                      )}
                    </div>
                    <div className="text-slate-600">{p.limitations}</div>
                    {rt?.lastError && (
                      <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded p-1.5">
                        {rt.lastError}
                      </div>
                    )}
                    {rt?.lastSuccessfulTestAt && (
                      <div className="text-[10px] font-mono text-emerald-700">
                        Останній успішний тест: {new Date(rt.lastSuccessfulTestAt).toLocaleTimeString('uk-UA')}
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100">
                      <span className="text-slate-500 truncate">{p.costPolicy}</span>
                      {(p.id.startsWith('local_') || p.id === 'google_gemini_optional') && p.id !== 'local_media' && (
                        <button
                          type="button"
                          disabled={testingTarget !== null}
                          onClick={() =>
                            void runLiveTest(
                              p.id === 'google_gemini_optional'
                                ? 'google_gemini_optional'
                                : p.id.replace('local_', '').replace('_runtime', '')
                            )
                          }
                          className="px-2 py-1 text-[11px] font-medium border border-slate-300 rounded hover:bg-slate-50 shrink-0 cursor-pointer"
                        >
                          {testingTarget ===
                          (p.id === 'google_gemini_optional'
                            ? 'google_gemini_optional'
                            : p.id.replace('local_', '').replace('_runtime', ''))
                            ? 'Тест...'
                            : 'Тест'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Central Zero-Cost Model Registry Table */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h2 className="text-base font-semibold text-slate-900">
                Центральний реєстр моделей і рушіїв (Only Zero-Cost AI)
              </h2>
              <span className="text-xs text-slate-500 inline-flex items-center gap-1">
                <HardDrive className="w-3.5 h-3.5" /> Ліцензії, мови, вимоги та сумісність із профілем
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Модель / Інтерфейси</th>
                    <th className="px-4 py-2.5 font-medium">Виконання / Ваги</th>
                    <th className="px-4 py-2.5 font-medium">Ліцензія та комерція</th>
                    <th className="px-4 py-2.5 font-medium">Підтримка мов</th>
                    <th className="px-4 py-2.5 font-medium">Залізо / Пам’ять / Швидкість</th>
                    <th className="px-4 py-2.5 font-medium">Сумісність з профілем</th>
                    <th className="px-4 py-2.5 font-medium">Стан / Квоти / Live-тест</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {models.map((m) => {
                    const feasibility = evaluateModelFeasibility(m, activeHardware);
                    return (
                      <tr key={m.id} className={m.execution === 'excluded_paid' ? 'opacity-60 bg-slate-50' : ''}>
                        <td className="px-4 py-3 align-top">
                          <div className="font-semibold text-slate-900">{m.name}</div>
                          <div className="font-mono text-[11px] text-slate-500">{m.exactVersion}</div>
                          <div className="text-[11px] text-slate-500 mt-1">{m.interfaces.join(', ')}</div>
                          {(() => {
                            const caps = getModelCapabilityProfile(m);
                            const tags: string[] = [];
                            if (caps.supportsStructuredJson) tags.push('JSON');
                            if (caps.supportsIntelligibleSpeech) tags.push('Speech');
                            if (caps.supportsSceneVisualDiffusion) tags.push('Diffusion');
                            if (caps.supportsCharacterReference || caps.supportsSeedLock) tags.push('Seed/Ref');
                            if (caps.supportsWordTimestamps) tags.push('Word-Time');
                            if (caps.supportsVideoComposition) tags.push('Video Render');
                            return (
                              <div className="mt-1.5 space-y-1">
                                {tags.length > 0 && (
                                  <div className="flex flex-wrap gap-1">
                                    {tags.map((tg) => (
                                      <span
                                        key={tg}
                                        className="px-1.5 py-0.5 text-[10px] font-mono bg-slate-100 border border-slate-200 text-slate-700 rounded"
                                      >
                                        {tg}
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {caps.knownLimitations[0] && (
                                  <div className="text-[10px] text-amber-800 leading-snug">
                                    Обмеження: {caps.knownLimitations[0]}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </td>
                        <td className="px-4 py-3 align-top">
                          <div className="font-medium text-slate-800">
                            {m.execution === 'local'
                              ? 'Локально'
                              : m.execution === 'hosted_optional'
                                ? 'Hosted Free Tier (Опційно)'
                                : 'Виключено (Paid API)'}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {m.downloadableWeights ? 'Ваги завантажуються локально' : 'Без окремих ваг'}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-top max-w-[200px]">
                          <div className="font-medium text-slate-800">{m.licence}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">{m.commercialUseNote}</div>
                        </td>
                        <td className="px-4 py-3 align-top max-w-[190px]">
                          <div className="text-slate-700">{m.languages.join(', ')}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">{m.languageNotes}</div>
                        </td>
                        <td className="px-4 py-3 align-top max-w-[230px]">
                          <div className="text-slate-700 font-medium">
                            Мін: {m.minRamGb}GB RAM · {m.minVramGb}GB VRAM · {m.minStorageGb}GB
                          </div>
                          {(m.recommendedRamGb || m.recommendedVramGb) && (
                            <div className="text-[11px] text-slate-600">
                              Реком: {m.recommendedRamGb ?? m.minRamGb}GB RAM · {m.recommendedVramGb ?? m.minVramGb}GB VRAM
                            </div>
                          )}
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {m.memoryStorageRequirements} · {m.qualitySpeedNotes}
                          </div>
                          {m.cpuAlternativeId && (
                            <div className="text-[10px] font-mono text-sky-700 mt-0.5">
                              CPU-альтернатива: {m.cpuAlternativeId}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 align-top max-w-[190px]">
                          {feasibility.verdict === 'can_run' && (
                            <span className="text-emerald-700 font-semibold">
                              {feasibility.meetsRecommended ? 'Повністю сумісно' : 'Мінімум виконано'}
                            </span>
                          )}
                          {feasibility.verdict === 'needs_quantized' && (
                            <span className="text-amber-700 font-semibold">Потрібна квантизована</span>
                          )}
                          {feasibility.verdict === 'insufficient_hardware' && (
                            <span className="text-red-700 font-semibold">Недостатньо ресурсів</span>
                          )}
                          {feasibility.verdict === 'hosted_or_excluded' && (
                            <span className="text-slate-500">—</span>
                          )}
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {feasibility.recommendation || feasibility.summary}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-top max-w-[250px] space-y-1">
                          {(() => {
                            const cooldownSec =
                              m.cooldownUntil && Date.parse(m.cooldownUntil) > nowMs
                                ? Math.ceil((Date.parse(m.cooldownUntil) - nowMs) / 1000)
                                : 0;
                            if (cooldownSec > 0 || m.healthStatus === 'cooldown') {
                              return (
                                <span className="inline-flex items-center gap-1 text-red-700 font-semibold tabular-nums">
                                  <Clock className="w-3.5 h-3.5 shrink-0" />
                                  {t('status_cooldown')} ({cooldownSec}s)
                                </span>
                              );
                            }
                            if (m.healthStatus === 'incompatible') {
                              return (
                                <span className="inline-flex items-center gap-1 text-amber-800 font-semibold">
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                  {t('status_incompatible')}
                                </span>
                              );
                            }
                            if (m.healthStatus === 'ready' && m.available) {
                              return (
                                <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                                  <Activity className="w-3.5 h-3.5 shrink-0" /> {t('status_ready')} ({m.estimatedCostLabel})
                                </span>
                              );
                            }
                            if (m.healthStatus === 'excluded') {
                              return (
                                <span className="inline-flex items-center gap-1 text-red-700 font-semibold">
                                  <XCircle className="w-3.5 h-3.5 shrink-0" /> {t('status_excluded')}
                                </span>
                              );
                            }
                            return (
                              <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
                                <WifiOff className="w-3.5 h-3.5 shrink-0" />
                                {m.healthStatus === 'offline' ? t('status_offline') : t('status_unconfigured')}
                              </span>
                            );
                          })()}

                          {m.execution !== 'excluded_paid' && (
                            <div className="text-[10px] font-mono text-slate-600 leading-tight">
                              Cfg:{m.configured ? '✓' : '✗'} · Reach:{m.reachable ? '✓' : '✗'} · Auth:{m.authenticated ? '✓' : '✗'} · Model:{m.modelAvailable ? '✓' : '✗'} · Quota:{m.quotaStatus || 'unknown'}
                            </div>
                          )}
                          {m.execution === 'hosted_optional' && m.quotaStatus === 'unknown' && !m.lastError && (
                            <div className="text-[11px] text-amber-800">
                              Квота та модель ще не перевірені реальним тестом (Quota: UNKNOWN).
                            </div>
                          )}
                          {m.lastError && (
                            <div className="text-[11px] text-red-700 leading-snug">{m.lastError}</div>
                          )}
                          {(m.lastSuccessfulTestAt || m.lastCheckedAt) && (
                            <div className="text-[10px] font-mono text-slate-400">
                              {m.lastSuccessfulTestAt
                                ? `OK: ${new Date(m.lastSuccessfulTestAt).toLocaleTimeString('uk-UA')}`
                                : `Check: ${new Date(m.lastCheckedAt!).toLocaleTimeString('uk-UA')}`}
                            </div>
                          )}
                          {m.hostedQuotaWarning && (
                            <div className="text-[11px] text-amber-800 mt-1">{m.hostedQuotaWarning}</div>
                          )}
                          {(m.execution === 'hosted_optional' ||
                            m.id === 'local-ffmpeg-engine' ||
                            m.providerId.endsWith('_runtime')) && (
                            <div className="pt-1">
                              <button
                                type="button"
                                disabled={testingTarget !== null}
                                onClick={() => void runLiveTest(m.id)}
                                className="px-2.5 py-1 text-[11px] font-medium border border-slate-300 rounded hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                              >
                                {testingTarget === m.id ? 'Тест...' : `Тест ${m.id === 'local-ffmpeg-engine' ? 'FFmpeg' : 'моделі'}`}
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
