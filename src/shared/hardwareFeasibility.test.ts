import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateModelFeasibility } from './hardwareFeasibility';
import { HardwareProfile, ProviderModelInfo } from './contracts';

const FLUX_MODEL: ProviderModelInfo = {
  id: 'local-comfyui-flux',
  name: 'FLUX.1-schnell (ComfyUI)',
  exactVersion: '1.0-schnell',
  providerId: 'local_image',
  operations: ['image_generation'],
  interfaces: ['ImageGenerationProvider'],
  execution: 'local',
  downloadableWeights: true,
  licence: 'Apache-2.0',
  commercialUseNote: 'Apache 2.0',
  languages: ['English', 'Universal prompts'],
  verifiedLanguages: ['en'],
  languageNotes: 'Visual model',
  hardwareRequirements: 'NVIDIA GPU 12GB VRAM (або Q4 GGUF на 8GB VRAM)',
  memoryStorageRequirements: '16GB RAM, 24GB disk',
  minRamGb: 16,
  minVramGb: 12,
  minStorageGb: 24,
  quantizedAlternative: 'FLUX.1-schnell Q4_K_S або SDXL-Turbo FP16 (6–8 GB VRAM)',
  qualitySpeedNotes: 'High quality',
  tier: 'local',
  estimatedCostLabel: '0 $ (Локально)',
  limits: 'Requires GPU',
  connectionRequirement: 'ComfyUI HTTP',
  available: true,
  healthStatus: 'ready',
};

test('flags heavy diffusion model as insufficient on mobile hardware', () => {
  const mobile: HardwareProfile = {
    os: 'android',
    deviceClass: 'mobile',
    cpuCores: 8,
    ramGb: 8,
    gpuName: 'Mobile Adreno',
    vramGb: 0,
    freeStorageGb: 20,
  };
  const res = evaluateModelFeasibility(FLUX_MODEL, mobile);
  assert.equal(res.verdict, 'insufficient_hardware');
  assert.ok(res.recommendation?.length);
});

test('suggests quantized alternative when RAM/storage exist but VRAM is lower than base weights', () => {
  const laptop: HardwareProfile = {
    os: 'windows',
    deviceClass: 'laptop',
    cpuCores: 8,
    ramGb: 16,
    gpuName: 'RTX 4060 Laptop',
    vramGb: 8,
    freeStorageGb: 60,
  };
  const res = evaluateModelFeasibility(FLUX_MODEL, laptop);
  assert.equal(res.verdict, 'needs_quantized');
  assert.ok(res.recommendation?.includes('Q4'));
});

test('marks model as compatible on 16GB RAM + 12GB VRAM + 80GB disk', () => {
  const desktop: HardwareProfile = {
    os: 'linux',
    deviceClass: 'desktop_gpu',
    cpuCores: 12,
    ramGb: 32,
    gpuName: 'RTX 3060 12GB',
    vramGb: 12,
    freeStorageGb: 80,
  };
  const res = evaluateModelFeasibility(FLUX_MODEL, desktop);
  assert.equal(res.verdict, 'can_run');
});
