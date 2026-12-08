import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { selectModelForOperation } from '../../src/shared/costRouter';
import { resetDbCache, loadDb, saveDb } from '../core/storage';
import {
  recordProviderTestOutcome,
  resetProviderRuntimeStatesForTests,
  runWithProviderQuotaRetry,
} from './providerQueue';
import { getProviderCatalog } from './providerRegistry';
import { cleanBaseUrl, parseJsonSafely } from './localEndpointAdapter';
import { parseGeminiJsonSafely } from './geminiAdapter';

function makeIsolatedRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creatoros-stage2-'));
  process.env.CREATOR_OS_DATA_ROOT = dir;
  resetDbCache();
  resetProviderRuntimeStatesForTests();
  return dir;
}

test('Stage 2: hosted models report quotaStatus=unknown before testing and isolate per-model test & 429 states', async () => {
  const dir = makeIsolatedRoot();
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-fake-key-for-catalog-check';

  try {
    const db = loadDb();
    db.settings.routing.allowHostedFreeTier = true;
    saveDb(db);

    // 1. Before any test: all 3 hosted models must be quotaStatus='unknown' and modelAvailable=false
    const before = getProviderCatalog([]);
    const hBefore = before.models.find((m) => m.id === 'gemini-4-hydrogen')!;
    const ttsBefore = before.models.find((m) => m.id === 'gemini-3.8-flash-lite-tts')!;
    const sttBefore = before.models.find((m) => m.id === 'gemini-3.5-transcribe')!;
    const paidModel = before.models.find((m) => m.id === 'gemini-3.1-flash-lite-image')!;

    assert.equal(hBefore.quotaStatus, 'unknown');
    assert.equal(hBefore.modelAvailable, false);
    assert.equal(ttsBefore.quotaStatus, 'unknown');
    assert.equal(ttsBefore.modelAvailable, false);
    assert.equal(sttBefore.quotaStatus, 'unknown');
    assert.equal(sttBefore.modelAvailable, false);
    assert.equal(paidModel.execution, 'excluded_paid');
    assert.equal(paidModel.available, false);

    // 2. Test LLM ONLY: must NOT mark TTS or STT ready/ok
    recordProviderTestOutcome({
      providerId: 'google_gemini_optional',
      modelId: 'gemini-4-hydrogen',
      ok: true,
      httpStatus: 200,
    });

    const afterLlm = getProviderCatalog([]);
    const hAfterLlm = afterLlm.models.find((m) => m.id === 'gemini-4-hydrogen')!;
    const ttsAfterLlm = afterLlm.models.find((m) => m.id === 'gemini-3.8-flash-lite-tts')!;
    const sttAfterLlm = afterLlm.models.find((m) => m.id === 'gemini-3.5-transcribe')!;

    assert.equal(hAfterLlm.quotaStatus, 'ok');
    assert.equal(hAfterLlm.modelAvailable, true);
    assert.ok(hAfterLlm.lastSuccessfulTestAt);
    assert.equal(ttsAfterLlm.quotaStatus, 'unknown');
    assert.equal(ttsAfterLlm.modelAvailable, false);
    assert.equal(ttsAfterLlm.lastSuccessfulTestAt, undefined);
    assert.equal(sttAfterLlm.quotaStatus, 'unknown');
    assert.equal(sttAfterLlm.modelAvailable, false);

    // 3. Simulate 429 rate-limit ONLY on TTS model: LLM must remain healthy, TTS enters cooldown
    await assert.rejects(
      () =>
        runWithProviderQuotaRetry({
          providerId: 'google_gemini_optional',
          modelId: 'gemini-3.8-flash-lite-tts',
          maxRetries: 0,
          fn: async () => {
            throw new Error('429 RESOURCE_EXHAUSTED retryDelay: "42s"');
          },
        }),
      /429/
    );

    const after429 = getProviderCatalog([]);
    const hAfter429 = after429.models.find((m) => m.id === 'gemini-4-hydrogen')!;
    const ttsAfter429 = after429.models.find((m) => m.id === 'gemini-3.8-flash-lite-tts')!;

    assert.equal(hAfter429.quotaStatus, 'ok');
    assert.equal(hAfter429.healthStatus, 'ready');
    assert.equal(ttsAfter429.quotaStatus, 'cooldown');
    assert.equal(ttsAfter429.healthStatus, 'cooldown');
    assert.equal(ttsAfter429.available, false);
    assert.ok(ttsAfter429.cooldownUntil);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    delete process.env.CREATOR_OS_DATA_ROOT;
    resetDbCache();
    resetProviderRuntimeStatesForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 2: language-aware router prevents Kokoro-82M from being selected for Ukrainian narration', () => {
  const dir = makeIsolatedRoot();
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  try {
    const db = loadDb();
    db.settings.routing.allowHostedFreeTier = false;
    db.settings.routing.localEndpoints.ttsBackend = 'kokoro_http';
    db.settings.routing.localEndpoints.ttsBaseUrl = 'http://127.0.0.1:5000';
    saveDb(db);

    const { models } = getProviderCatalog([
      {
        key: 'tts',
        backend: 'kokoro_http',
        url: 'http://127.0.0.1:5000',
        configured: true,
        online: true,
        capable: true,
        statusText: 'Kokoro active',
        checkedAt: new Date().toISOString(),
      },
    ]);

    const ukRoute = selectModelForOperation({
      operation: 'voice_tts',
      models,
      routing: db.settings.routing,
      language: 'Українська',
    });
    assert.equal(ukRoute.allowed, false);
    assert.match(ukRoute.blockedReason || '', /Несумісна мова/);

    const enRoute = selectModelForOperation({
      operation: 'voice_tts',
      models,
      routing: db.settings.routing,
      language: 'English',
    });
    assert.equal(enRoute.allowed, true);
    assert.equal(enRoute.selectedModel?.id, 'local-kokoro-tts');
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    delete process.env.CREATOR_OS_DATA_ROOT;
    resetDbCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 6: cleanBaseUrl and Story Lab JSON parsers handle malformed URLs, markdown fences, and non-JSON cleanly', () => {
  assert.equal(cleanBaseUrl(' http://127.0.0.1:11434/// '), 'http://127.0.0.1:11434');
  assert.equal(cleanBaseUrl(''), '');
  assert.throws(() => cleanBaseUrl('localhost:11434'), /Некоректний URL|Непідтримуваний протокол/);
  assert.throws(() => cleanBaseUrl('ftp://127.0.0.1:11434'), /Непідтримуваний протокол/);

  const fenced = 'Ось ваш сценарій:\n```json\n{"concept":"Test","scenes":[{"title":"S1","narration":"N1"}]}\n```\nКінець.';
  const parsedLocal = parseJsonSafely<{ concept: string; scenes: Array<{ title: string }> }>(fenced);
  assert.equal(parsedLocal.concept, 'Test');
  assert.equal(parsedLocal.scenes[0].title, 'S1');

  const parsedGemini = parseGeminiJsonSafely<{ concept: string }>(fenced, 'Story Lab');
  assert.equal(parsedGemini.concept, 'Test');

  assert.throws(() => parseJsonSafely('<html>502 Bad Gateway</html>'), /некоректний JSON/);
  assert.throws(() => parseGeminiJsonSafely('', 'Story Lab'), /порожню відповідь/);
});
