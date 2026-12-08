import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectUnexpectedPayloadType,
  inspectWavHeader,
  normalizeTtsAudioBuffer,
  parsePcmMimeType,
  wrapPcmInWavHeader,
} from './audioNormalizer';

function makeSinePcm16Le(sampleRate: number, freqHz: number, durationSec: number): Buffer {
  const numSamples = Math.round(sampleRate * durationSec);
  const buf = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

test('parsePcmMimeType parses Gemini audio/L16;codec=pcm;rate=24000 cleanly', () => {
  const parsed = parsePcmMimeType('audio/L16;codec=pcm;rate=24000');
  assert.equal(parsed.isRawPcm, true);
  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.bitDepth, 16);
  assert.equal(parsed.bigEndian, false);

  const custom = parsePcmMimeType('audio/pcm;rate=16000;channels=2');
  assert.equal(custom.isRawPcm, true);
  assert.equal(custom.sampleRate, 16000);
  assert.equal(custom.channels, 2);
});

test('wrapPcmInWavHeader produces valid canonical RIFF/WAVE header and preserves duration', () => {
  const pcm = makeSinePcm16Le(24000, 440, 0.5);
  const wav = wrapPcmInWavHeader(pcm, { sampleRate: 24000, channels: 1, bitDepth: 16 });
  assert.equal(wav.length, 44 + pcm.length);
  const info = inspectWavHeader(wav);
  assert.equal(info.validWav, true);
  assert.equal(info.audioFormat, 1);
  assert.equal(info.channels, 1);
  assert.equal(info.sampleRate, 24000);
  assert.equal(info.bitsPerSample, 16);
  assert.equal(info.dataSize, pcm.length);
});

test('detectUnexpectedPayloadType rejects HTML error pages and JSON errors masquerading as audio', () => {
  const htmlErr = detectUnexpectedPayloadType(Buffer.from('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'), 'text/html');
  assert.ok(htmlErr && htmlErr.includes('UNEXPECTED_CONTENT_TYPE'));

  const jsonErr = detectUnexpectedPayloadType(Buffer.from('{"error":{"code":429,"message":"quota"}}'), 'application/json');
  assert.ok(jsonErr && jsonErr.includes('UNEXPECTED_CONTENT_TYPE'));

  const emptyErr = detectUnexpectedPayloadType(Buffer.alloc(0), 'audio/wav');
  assert.ok(emptyErr && emptyErr.includes('EMPTY_BUFFER'));
});

test('normalizeTtsAudioBuffer wraps raw PCM L16 16kHz and resamples to canonical 24kHz mono s16le WAV via FFmpeg', async () => {
  const rawPcm16k = makeSinePcm16Le(16000, 330, 0.5);
  const res = await normalizeTtsAudioBuffer({
    buffer: rawPcm16k,
    mimeType: 'audio/L16;codec=pcm;rate=16000',
    sourceLabel: 'UnitTest Gemini L16',
  });

  assert.equal(res.wasWrappedFromPcm, true);
  assert.equal(res.wasTranscodedOrResampled, true);
  assert.equal(res.headerInfo.validWav, true);
  assert.equal(res.headerInfo.sampleRate, 24000);
  assert.equal(res.headerInfo.channels, 1);
  assert.equal(res.probe.hasAudio, true);
  assert.ok(res.probe.durationSec >= 0.45 && res.probe.durationSec <= 0.65);
});

test('normalizeTtsAudioBuffer passes canonical 24kHz mono WAV without double corruption and fails cleanly on corrupt bytes', async () => {
  const pcm24k = makeSinePcm16Le(24000, 300, 0.4);
  const wav24k = wrapPcmInWavHeader(pcm24k, { sampleRate: 24000, channels: 1, bitDepth: 16 });
  const res = await normalizeTtsAudioBuffer({
    buffer: wav24k,
    mimeType: 'audio/wav',
    sourceLabel: 'UnitTest Canonical WAV',
  });
  assert.equal(res.wasWrappedFromPcm, false);
  assert.equal(res.wasTranscodedOrResampled, false);
  assert.equal(res.probe.hasAudio, true);

  await assert.rejects(
    () =>
      normalizeTtsAudioBuffer({
        buffer: Buffer.from('not-a-valid-wav-or-audio-stream-garbage'),
        mimeType: 'audio/wav',
        sourceLabel: 'CorruptAudio',
      }),
    /CorruptAudio/
  );
});
