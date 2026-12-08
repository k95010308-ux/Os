import { ProviderModelInfo, RoutingPreferences, TaskOperationType } from './contracts';
import { isProviderInCooldown } from './quotaRetry';

export interface RouteDecision {
  allowed: boolean;
  selectedModel: ProviderModelInfo | null;
  fallbackUsed: boolean;
  fallbackType: 'none' | 'alternate_ai' | 'local_placeholder';
  fallbackReason?: string;
  usedHostedOptional: boolean;
  blockedReason?: string;
}

export function isPaidExcludedModel(model: ProviderModelInfo): boolean {
  return model.tier === 'paid' || model.execution === 'excluded_paid';
}

export function isHostedOptionalModel(model: ProviderModelInfo): boolean {
  return model.execution === 'hosted_optional' || (model.tier === 'free' && model.execution !== 'local');
}

export function isLocalZeroCostModel(model: ProviderModelInfo): boolean {
  return model.tier === 'local' || model.execution === 'local';
}

export function isPlaceholderOrSynthModel(model: Pick<ProviderModelInfo, 'id'>): boolean {
  return (
    model.id.includes('local-wav-synth') ||
    model.id.includes('local-procedural-visual') ||
    model.id.includes('local-script-sync') ||
    model.id.includes('local-ambience-synth')
  );
}

export function isModelOrProviderDisabled(model: ProviderModelInfo, routing: RoutingPreferences): boolean {
  if (routing.disabledModelIds?.includes(model.id)) return true;
  if (routing.disabledProviderIds?.includes(model.providerId)) return true;
  return false;
}

export function normalizeLanguageCode(rawLanguage?: string): string | null {
  if (!rawLanguage || !rawLanguage.trim()) return null;
  const low = rawLanguage.trim().toLowerCase();
  if (low.startsWith('uk') || low.includes('укр') || low.includes('ukrain')) return 'uk';
  if (low.startsWith('en') || low.includes('англ') || low.includes('english')) return 'en';
  if (low.startsWith('pl') || low.includes('пол')) return 'pl';
  if (low.startsWith('de') || low.includes('нім') || low.includes('german')) return 'de';
  if (low.startsWith('es') || low.includes('ісп') || low.includes('span')) return 'es';
  if (low.startsWith('fr') || low.includes('фр') || low.includes('fren')) return 'fr';
  return low.slice(0, 2);
}

export function isModelLanguageCompatible(model: ProviderModelInfo, language?: string): boolean {
  const code = normalizeLanguageCode(language);
  if (!code) return true;
  if (isPlaceholderOrSynthModel(model)) return true;
  if (!Array.isArray(model.verifiedLanguages) || model.verifiedLanguages.length === 0) return true;
  return model.verifiedLanguages.some((l) => l.toLowerCase() === code || l.toLowerCase() === 'universal');
}

function isCandidateEligible(params: {
  model: ProviderModelInfo;
  routing: RoutingPreferences;
  excludeModelIds: string[];
  language?: string;
  nowMs: number;
  allowPlaceholderFallback: boolean;
}): boolean {
  const { model, routing, excludeModelIds, language, nowMs, allowPlaceholderFallback } = params;
  if (!model.available || excludeModelIds.includes(model.id)) return false;
  if (isModelOrProviderDisabled(model, routing)) return false;
  if (isProviderInCooldown(model.cooldownUntil, nowMs)) return false;
  if (model.quotaStatus === 'exhausted' || model.quotaStatus === 'cooldown') return false;
  if (isPaidExcludedModel(model)) return false;
  if (isHostedOptionalModel(model) && !routing.allowHostedFreeTier) return false;
  if (!isModelLanguageCompatible(model, language)) return false;
  if (!allowPlaceholderFallback && isPlaceholderOrSynthModel(model)) return false;
  return true;
}

/**
 * Returns the exact ordered Zero-Cost candidate pool for an operation,
 * respecting manual primary selection, user-configured backupSelections order,
 * disabled provider/model toggles, cooldowns, language capability, and strict Zero-Cost exclusion.
 */
export function getOrderedCandidateModelsForOperation(params: {
  operation: TaskOperationType;
  models: ProviderModelInfo[];
  routing: RoutingPreferences;
  excludeModelIds?: string[];
  allowPlaceholderFallback?: boolean;
  language?: string;
  nowMs?: number;
}): ProviderModelInfo[] {
  const {
    operation,
    models,
    routing,
    excludeModelIds = [],
    allowPlaceholderFallback = false,
    language,
    nowMs = Date.now(),
  } = params;

  const operationModels = models.filter((m) => m.operations.includes(operation));
  const backupIds = routing.backupSelections?.[operation] || [];

  const isEligible = (model: ProviderModelInfo, allowPlaceholderThisSlot = allowPlaceholderFallback) =>
    isCandidateEligible({
      model,
      routing,
      excludeModelIds,
      language,
      nowMs,
      allowPlaceholderFallback: allowPlaceholderThisSlot,
    });

  const ordered: ProviderModelInfo[] = [];
  const pushUnique = (model: ProviderModelInfo | undefined) => {
    if (!model) return;
    if (ordered.some((m) => m.id === model.id)) return;
    ordered.push(model);
  };

  if (routing.mode === 'manual') {
    const chosenId = routing.manualSelections[operation];
    if (chosenId) {
      const chosen = operationModels.find((m) => m.id === chosenId);
      if (chosen) {
        // Explicit manual choice may target a built-in synth/placeholder explicitly
        if (isEligible(chosen, allowPlaceholderFallback || isPlaceholderOrSynthModel(chosen))) {
          pushUnique(chosen);
        }
        if (!routing.failoverEnabled) {
          return ordered;
        }
      }
    }
  }

  // 1. Primary local non-placeholder models first (in automatic mode, or after manual primary)
  if (routing.mode !== 'manual') {
    const primaryLocals = operationModels.filter(
      (m) => isLocalZeroCostModel(m) && !isPlaceholderOrSynthModel(m) && !backupIds.includes(m.id) && isEligible(m)
    );
    primaryLocals.forEach(pushUnique);
  }

  // 2. User-configured task backup pool in exact priority order
  for (const backupId of backupIds) {
    const backupModel = operationModels.find((m) => m.id === backupId);
    if (backupModel && isEligible(backupModel, allowPlaceholderFallback || isPlaceholderOrSynthModel(backupModel))) {
      pushUnique(backupModel);
    }
  }

  // 3. Remaining eligible local non-placeholder models
  operationModels
    .filter((m) => isLocalZeroCostModel(m) && !isPlaceholderOrSynthModel(m) && isEligible(m))
    .forEach(pushUnique);

  // 4. Eligible optional hosted free-tier models (only when allowHostedFreeTier === true)
  if (routing.allowHostedFreeTier) {
    operationModels
      .filter((m) => isHostedOptionalModel(m) && isEligible(m))
      .forEach(pushUnique);
  }

  // 5. Local deterministic/placeholder fallback ONLY when explicitly allowed
  if (allowPlaceholderFallback) {
    operationModels
      .filter((m) => isPlaceholderOrSynthModel(m) && isEligible(m, true))
      .forEach(pushUnique);
  }

  return ordered;
}

export function selectModelForOperation(params: {
  operation: TaskOperationType;
  models: ProviderModelInfo[];
  routing: RoutingPreferences;
  excludeModelIds?: string[];
  allowPlaceholderFallback?: boolean;
  language?: string;
  nowMs?: number;
}): RouteDecision {
  const {
    operation,
    models,
    routing,
    excludeModelIds = [],
    allowPlaceholderFallback = false,
    language,
    nowMs = Date.now(),
  } = params;

  const operationModels = models.filter((m) => m.operations.includes(operation));
  const candidates = getOrderedCandidateModelsForOperation({
    operation,
    models,
    routing,
    excludeModelIds,
    allowPlaceholderFallback,
    language,
    nowMs,
  });

  // Manual mode explicit diagnostics when primary manual model is ineligible
  if (routing.mode === 'manual') {
    const chosenId = routing.manualSelections[operation];
    const chosen = chosenId ? operationModels.find((m) => m.id === chosenId) : undefined;
    if (chosen) {
      if (isPaidExcludedModel(chosen)) {
        return {
          allowed: false,
          selectedModel: null,
          fallbackUsed: false,
          fallbackType: 'none',
          usedHostedOptional: false,
          blockedReason: `Модель "${chosen.name}" виключена політикою Only Zero-Cost AI: платні API та підписки не використовуються.`,
        };
      }
      if (isModelOrProviderDisabled(chosen, routing)) {
        if (!routing.failoverEnabled || candidates.length === 0) {
          return {
            allowed: false,
            selectedModel: null,
            fallbackUsed: false,
            fallbackType: 'none',
            usedHostedOptional: false,
            blockedReason: `Обраний провайдер/модель "${chosen.name}" вимкнено користувачем у налаштуваннях.`,
          };
        }
      }
      if (isHostedOptionalModel(chosen) && !routing.allowHostedFreeTier && !routing.failoverEnabled) {
        return {
          allowed: false,
          selectedModel: null,
          fallbackUsed: false,
          fallbackType: 'none',
          usedHostedOptional: false,
          blockedReason: `Хмарний безкоштовний рівень "${chosen.name}" вимкнено в налаштуваннях. Увімкніть опційний Hosted Free Tier або оберіть локальний провайдер.`,
        };
      }

      if (candidates[0]?.id === chosen.id) {
        return {
          allowed: true,
          selectedModel: chosen,
          fallbackUsed: false,
          fallbackType: isPlaceholderOrSynthModel(chosen) ? 'local_placeholder' : 'none',
          usedHostedOptional: isHostedOptionalModel(chosen),
        };
      }

      if (routing.failoverEnabled && candidates.length > 0) {
        const failoverCandidate = candidates[0];
        const isPlaceholder = isPlaceholderOrSynthModel(failoverCandidate);
        return {
          allowed: true,
          selectedModel: failoverCandidate,
          fallbackUsed: true,
          fallbackType: isPlaceholder ? 'local_placeholder' : 'alternate_ai',
          fallbackReason: `Основний обраний провайдер "${chosen.name}" недоступний або в cooldown; виконано резервний перехід на "${failoverCandidate.name}".`,
          usedHostedOptional: isHostedOptionalModel(failoverCandidate),
        };
      }

      if (isProviderInCooldown(chosen.cooldownUntil, nowMs)) {
        return {
          allowed: false,
          selectedModel: null,
          fallbackUsed: false,
          fallbackType: 'none',
          usedHostedOptional: false,
          blockedReason: `Провайдер "${chosen.name}" тимчасово перебуває у cooldown після ліміту квоти (HTTP 429) до ${chosen.cooldownUntil}.`,
        };
      }

      return {
        allowed: false,
        selectedModel: null,
        fallbackUsed: false,
        fallbackType: 'none',
        usedHostedOptional: false,
        blockedReason: `Обраний безкоштовний провайдер "${chosen.name}" недоступний (${chosen.lastError || 'офлайн або не налаштовано'}), а резервний сумісний провайдер недоступний.`,
      };
    }
  }

  // Automatic (or manual without chosen modelId)
  const autoCandidate = candidates[0] || null;
  if (autoCandidate) {
    const isPlaceholder = isPlaceholderOrSynthModel(autoCandidate);
    const usedFallback = excludeModelIds.length > 0 || isPlaceholder;
    return {
      allowed: true,
      selectedModel: autoCandidate,
      fallbackUsed: usedFallback,
      fallbackType: isPlaceholder ? 'local_placeholder' : excludeModelIds.length > 0 ? 'alternate_ai' : 'none',
      fallbackReason: isPlaceholder
        ? `Реальні нейромережеві локальні/хмарні моделі недоступні: обрано локальний синтезатор/плейсхолдер "${autoCandidate.name}".`
        : excludeModelIds.length > 0
          ? `Первинний провайдер виключено через помилку/квоту; використано "${autoCandidate.name}".`
          : undefined,
      usedHostedOptional: isHostedOptionalModel(autoCandidate),
    };
  }

  const cooldownCandidates = operationModels.filter(
    (m) =>
      m.available &&
      !isModelOrProviderDisabled(m, routing) &&
      isProviderInCooldown(m.cooldownUntil, nowMs) &&
      (!isHostedOptionalModel(m) || routing.allowHostedFreeTier)
  );
  if (cooldownCandidates.length > 0) {
    return {
      allowed: false,
      selectedModel: null,
      fallbackUsed: false,
      fallbackType: 'none',
      usedHostedOptional: false,
      blockedReason: `BLOCKED (HTTP 429 Cooldown): Провайдер "${cooldownCandidates[0].name}" для операції "${operation}" тимчасово на паузі до ${cooldownCandidates[0].cooldownUntil}.`,
    };
  }

  const languageMismatchCandidates = operationModels.filter(
    (m) =>
      m.available &&
      !isModelOrProviderDisabled(m, routing) &&
      !excludeModelIds.includes(m.id) &&
      (!isHostedOptionalModel(m) || routing.allowHostedFreeTier) &&
      !isModelLanguageCompatible(m, language)
  );
  if (languageMismatchCandidates.length > 0) {
    return {
      allowed: false,
      selectedModel: null,
      fallbackUsed: false,
      fallbackType: 'none',
      usedHostedOptional: false,
      blockedReason: `BLOCKED (Несумісна мова "${language}"): активний провайдер "${languageMismatchCandidates[0].name}" не підтримує обрану мову (підтримувані: ${languageMismatchCandidates[0].verifiedLanguages.join(', ')}). Підключіть сумісний безкоштовний провайдер (наприклад Piper uk_UA).`,
    };
  }

  const disabledCandidates = operationModels.filter(
    (m) => !isPaidExcludedModel(m) && isModelOrProviderDisabled(m, routing)
  );
  if (disabledCandidates.length > 0 && disabledCandidates.length === operationModels.filter((m) => !isPaidExcludedModel(m)).length) {
    return {
      allowed: false,
      selectedModel: null,
      fallbackUsed: false,
      fallbackType: 'none',
      usedHostedOptional: false,
      blockedReason: `BLOCKED: Усі сумісні безкоштовні провайдери для операції "${operation}" вимкнено користувачем у налаштуваннях.`,
    };
  }

  const hostedAvailableWhenDisabled =
    !routing.allowHostedFreeTier &&
    operationModels.some(
      (m) => isHostedOptionalModel(m) && !isModelOrProviderDisabled(m, routing) && (m.available || m.configured)
    );

  if (hostedAvailableWhenDisabled) {
    return {
      allowed: false,
      selectedModel: null,
      fallbackUsed: false,
      fallbackType: 'none',
      usedHostedOptional: false,
      blockedReason: `BLOCKED/OFFLINE: Для операції "${operation}" локальний AI-провайдер офлайн або не налаштовано, а Hosted Free Tier вимкнено. Запустіть локальний сервер або явно увімкніть Hosted Free Tier в AI Providers.`,
    };
  }

  const paidOnlyExists = operationModels.some((m) => isPaidExcludedModel(m));
  if (paidOnlyExists) {
    return {
      allowed: false,
      selectedModel: null,
      fallbackUsed: false,
      fallbackType: 'none',
      usedHostedOptional: false,
      blockedReason:
        'BLOCKED (Zero-Cost Policy): Для цієї операції немає активного безкоштовного або локального провайдера. Платні API виключено політикою Zero-Cost.',
    };
  }

  return {
    allowed: false,
    selectedModel: null,
    fallbackUsed: false,
    fallbackType: 'none',
    usedHostedOptional: false,
    blockedReason: `BLOCKED/OFFLINE: Не знайдено жодного доступного і сумісного безкоштовного провайдера для операції "${operation}".`,
  };
}
