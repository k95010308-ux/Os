import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProviderDiagnosticReport,
  maskEndpointUrl,
  maskSecretValue,
  recordProviderDiagnosticEvent,
} from './providerDiagnosticReport';
import { normalizeRoutingPreferences } from '../core/storage';

test('maskSecretValue and maskEndpointUrl never expose raw API keys or credentials', () => {
  const fakeKey = 'AIzaSyTestFakeSecretKey1234567890ABCD';
  const masked = maskSecretValue(fakeKey);
  assert.ok(!masked.includes(fakeKey));
  assert.ok(masked.includes('masked'));

  const maskedUrl = maskEndpointUrl('https://admin:superpass@local.example.com:8188/?token=secret123&api_key=AIzaSyTestFakeSecretKey1234567890ABCD');
  assert.ok(!maskedUrl.includes('superpass'));
  assert.ok(!maskedUrl.includes('secret123'));
  assert.ok(!maskedUrl.includes(fakeKey));
});

test('buildProviderDiagnosticReport produces masked TXT report and accurate routing decisions', () => {
  const fakeSecret = 'AIzaSyFakeDiagTestKey998877665544332211';
  recordProviderDiagnosticEvent({
    timestamp: new Date().toISOString(),
    providerId: 'google_gemini_optional',
    modelId: 'gemini-3.8-flash-lite-tts',
    operation: 'voice_tts',
    ok: true,
    liveTest: true,
    httpStatus: 200,
    latencyMs: 320,
    contentType: 'audio/L16;codec=pcm;rate=24000',
    parsingStatus: 'ok',
    decodingStatus: 'wrapped_pcm',
    storageVerified: true,
    summary: `Verified audio with key ${fakeSecret}`,
  });

  const report = buildProviderDiagnosticReport({
    probeResults: [
      {
        key: 'llm',
        backend: 'ollama',
        url: 'http://127.0.0.1:11434',
        configured: true,
        online: false,
        capable: false,
        statusText: 'Offline',
        checkedAt: new Date().toISOString(),
      },
    ],
    routingOverride: {
      ...normalizeRoutingPreferences(undefined),
      allowHostedFreeTier: false,
      paidApiOptIn: false,
    },
    geminiKeyOverride: fakeSecret,
  });

  assert.equal(report.environment.paidApiOptIn, false);
  assert.equal(report.environment.geminiKeyConfigured, true);
  assert.ok(!report.reportText.includes(fakeSecret));
  assert.ok(!JSON.stringify(report).includes(fakeSecret));
  assert.ok(report.reportText.includes('CREATOROS — AI PROVIDERS DIAGNOSTIC REPORT'));
  assert.ok(report.routingDecisions.some((r) => r.operation === 'video_rendering' && r.allowed));
  assert.ok(report.routingDecisions.some((r) => r.operation === 'story_generation' && !r.allowed));
});
