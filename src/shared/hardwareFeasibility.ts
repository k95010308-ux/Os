import { HardwareProfile, ProviderModelInfo } from './contracts';

export type FeasibilityVerdict = 'can_run' | 'needs_quantized' | 'insufficient_hardware' | 'hosted_or_excluded';

export interface ModelFeasibilityResult {
  modelId: string;
  modelName: string;
  verdict: FeasibilityVerdict;
  summary: string;
  recommendation?: string;
  cpuAlternativeId?: string;
  meetsRecommended?: boolean;
}

export function evaluateModelFeasibility(
  model: ProviderModelInfo,
  hardware: HardwareProfile
): ModelFeasibilityResult {
  if (model.execution === 'excluded_paid' || model.tier === 'paid') {
    return {
      modelId: model.id,
      modelName: model.name,
      verdict: 'hosted_or_excluded',
      summary: 'Виключено політикою Zero-Cost (платний API).',
    };
  }

  if (model.execution === 'hosted_optional') {
    return {
      modelId: model.id,
      modelName: model.name,
      verdict: 'hosted_or_excluded',
      summary: 'Виконується на зовнішньому сервері (опційний free tier, залежить від квоти й інтернету).',
      cpuAlternativeId: model.cpuAlternativeId,
    };
  }

  // Mobile devices cannot realistically run heavy local LLMs, image diffusion, or heavy TTS
  if (hardware.deviceClass === 'mobile' && (model.minVramGb > 0 || model.minRamGb >= 4)) {
    return {
      modelId: model.id,
      modelName: model.name,
      verdict: 'insufficient_hardware',
      summary: 'Мобільний пристрій не підходить для стабільного локального запуску великих ваг.',
      recommendation:
        model.quantizedAlternative ||
        'Використовуйте ПК/ноутбук або CPU-альтернативу на сервері.',
      cpuAlternativeId: model.cpuAlternativeId,
    };
  }

  const hasEnoughStorage = hardware.freeStorageGb >= model.minStorageGb;
  const hasEnoughRam = hardware.ramGb >= model.minRamGb;
  const hasEnoughVram = model.minVramGb === 0 || hardware.vramGb >= model.minVramGb;
  const recRam = model.recommendedRamGb ?? model.minRamGb;
  const recVram = model.recommendedVramGb ?? model.minVramGb;
  const meetsRecommended =
    hardware.ramGb >= recRam &&
    (recVram === 0 || hardware.vramGb >= recVram) &&
    hasEnoughStorage;

  if (hasEnoughRam && hasEnoughVram && hasEnoughStorage) {
    return {
      modelId: model.id,
      modelName: model.name,
      verdict: 'can_run',
      meetsRecommended,
      summary: meetsRecommended
        ? `Повністю відповідає рекомендованим вимогам (${hardware.ramGb} GB RAM, ${hardware.vramGb} GB VRAM, ${hardware.freeStorageGb} GB диска).`
        : `Відповідає мінімальним вимогам (${hardware.ramGb}/${recRam} GB RAM, ${hardware.vramGb}/${recVram} GB VRAM).`,
      recommendation: !meetsRecommended
        ? `Для комфортної швидкості рекомендовано ${recRam} GB RAM${recVram > 0 ? ` та ${recVram} GB VRAM` : ''}.`
        : undefined,
      cpuAlternativeId: model.cpuAlternativeId,
    };
  }

  // Check if CPU/RAM fallback or quantized smaller model is realistic
  const canRunQuantizedOnCpu =
    model.minVramGb > 0 &&
    hardware.ramGb >= Math.max(8, model.minRamGb) &&
    hardware.freeStorageGb >= Math.max(2, Math.round(model.minStorageGb * 0.6)) &&
    Boolean(model.quantizedAlternative);

  if (canRunQuantizedOnCpu) {
    return {
      modelId: model.id,
      modelName: model.name,
      verdict: 'needs_quantized',
      meetsRecommended: false,
      summary: `Бракує VRAM (${hardware.vramGb} GB vs мін. ${model.minVramGb} GB). Базові ваги будуть надто повільні або не помістяться.`,
      recommendation: model.quantizedAlternative,
      cpuAlternativeId: model.cpuAlternativeId,
    };
  }

  const reasons: string[] = [];
  if (!hasEnoughRam) reasons.push(`RAM ${hardware.ramGb}GB < мін. ${model.minRamGb}GB`);
  if (!hasEnoughVram) reasons.push(`VRAM ${hardware.vramGb}GB < мін. ${model.minVramGb}GB`);
  if (!hasEnoughStorage) reasons.push(`Диск ${hardware.freeStorageGb}GB < мін. ${model.minStorageGb}GB`);

  return {
    modelId: model.id,
    modelName: model.name,
    verdict: 'insufficient_hardware',
    meetsRecommended: false,
    summary: `Недостатньо ресурсів (${reasons.join(', ')}).`,
    recommendation:
      model.quantizedAlternative ||
      'Використайте легшу квантовану модель, вбудований CPU-режим або опційний безкоштовний рівень.',
    cpuAlternativeId: model.cpuAlternativeId,
  };
}
