import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { resolveTempMediaPath } from '../core/storage';
import { MediaProbeResult, probeMediaFile } from './mediaProcessor';

const execFileAsync = promisify(execFile);

export interface WavHeaderInfo {
  validWav: boolean;
  audioFormat?: number;
  channels?: number;
  sampleRate?: number;
  bitsPerSample?: number;
  dataOffset?: number;
  dataSize?: number;
  error?: string;
}

export interface PcmMimeInfo {
  isRawPcm: boolean;
  sampleRate: number;
  channels: number;
  bitDepth: number;
  bigEndian: boolean;
}

export interface NormalizedTtsAudioResult {
  wavBuffer: Buffer;
  probe: MediaProbeResult;
  headerInfo: WavHeaderInfo;
  inputMimeType: string;
  wasWrappedFromPcm: boolean;
  wasTranscodedOrResampled: boolean;
}

export function detectUnexpectedPayloadType(buffer: Buffer, mimeType?: string): string | null {
  if (!buffer || buffer.length === 0) {
    return 'EMPTY_BUFFER: Провайдер повернув порожню аудіовідповідь (0 байт).';
  }
  const lowMime = String(mimeType || '').toLowerCase();
  if (lowMime.includes('text/html') || lowMime.includes('application/xhtml')) {
    return `UNEXPECTED_CONTENT_TYPE: Очікувалося аудіо, але отримано HTML (${mimeType}).`;
  }
  if (lowMime.includes('application/json') || lowMime.includes('text/plain')) {
    const snippet = buffer.toString('utf8', 0, Math.min(200, buffer.length)).replace(/\s+/g, ' ').trim();
    return `UNEXPECTED_CONTENT_TYPE: Очікувалося аудіо, але отримано ${mimeType}: ${snippet}`;
  }

  const headUtf8 = buffer.toString('utf8', 0, Math.min(128, buffer.length)).trimStart();
  if (/^<!doctype\s+html/i.test(headUtf8) || /^<html[\s>]/i.test(headUtf8)) {
    const snippet = headUtf8.replace(/\s+/g, ' ').slice(0, 120);
    return `UNEXPECTED_CONTENT_TYPE: Тіло відповіді є HTML-сторінкою замість аудіо: ${snippet}`;
  }
  if (headUtf8.startsWith('{') && headUtf8.includes('"error"')) {
    const snippet = headUtf8.replace(/\s+/g, ' ').slice(0, 140);
    return `UNEXPECTED_CONTENT_TYPE: Отримано JSON-помилку замість аудіоданих: ${snippet}`;
  }
  return null;
}

export function parsePcmMimeType(mimeType?: string): PcmMimeInfo {
  const raw = String(mimeType || '').trim();
  const low = raw.toLowerCase();
  const isRawPcm =
    low.startsWith('audio/pcm') ||
    low.startsWith('audio/l16') ||
    low.startsWith('audio/l24') ||
    low.includes('codec=pcm');

  let sampleRate = 24000;
  const rateMatch = low.match(/(?:rate|samplerate)\s*=\s*(\d+)/);
  if (rateMatch) {
    const parsedRate = Number(rateMatch[1]);
    if (parsedRate >= 8000 && parsedRate <= 192000) {
      sampleRate = parsedRate;
    }
  }

  let channels = 1;
  const chMatch = low.match(/channels\s*=\s*(\d+)/);
  if (chMatch) {
    const parsedCh = Number(chMatch[1]);
    if (parsedCh >= 1 && parsedCh <= 8) {
      channels = parsedCh;
    }
  }

  let bitDepth = 16;
  if (low.includes('audio/l24')) bitDepth = 24;
  if (low.includes('audio/l8') || low.includes('audio/u8')) bitDepth = 8;

  // Gemini GenAI API uses `audio/L16;codec=pcm;rate=24000` with little-endian s16le samples.
  // Swap only when endianness=big is explicitly declared.
  const bigEndian = /endianness\s*=\s*big/i.test(low);

  return { isRawPcm, sampleRate, channels, bitDepth, bigEndian };
}

export function inspectWavHeader(buf: Buffer): WavHeaderInfo {
  if (!buf || buf.length < 44) {
    return {
      validWav: false,
      error: `Файл замалий для RIFF/WAVE заголовка (${buf?.length ?? 0} байт).`,
    };
  }
  const riff = buf.toString('ascii', 0, 4);
  const wave = buf.toString('ascii', 8, 12);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    return {
      validWav: false,
      error: `Відсутній RIFF/WAVE заголовок (отримано "${riff}" / "${wave}").`,
    };
  }

  let offset = 12;
  let audioFormat: number | undefined;
  let channels: number | undefined;
  let sampleRate: number | undefined;
  let bitsPerSample: number | undefined;
  let dataOffset: number | undefined;
  let dataSize: number | undefined;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;

    if (chunkId === 'fmt ' && payloadOffset + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(payloadOffset);
      channels = buf.readUInt16LE(payloadOffset + 2);
      sampleRate = buf.readUInt32LE(payloadOffset + 4);
      bitsPerSample = buf.readUInt16LE(payloadOffset + 14);
    } else if (chunkId === 'data') {
      dataOffset = payloadOffset;
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - payloadOffset));
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize <= 0 && chunkSize === 0 && payloadOffset >= buf.length) break;
    offset = payloadOffset + paddedSize;
  }

  if (audioFormat === undefined || sampleRate === undefined || channels === undefined || bitsPerSample === undefined) {
    return { validWav: false, error: 'У WAV-контейнері відсутній fmt-чанк.' };
  }
  if (dataOffset === undefined || dataSize === undefined || dataSize <= 0) {
    return {
      validWav: false,
      audioFormat,
      channels,
      sampleRate,
      bitsPerSample,
      error: 'У WAV-контейнері відсутній або порожній data-чанк.',
    };
  }
  if (sampleRate < 8000 || sampleRate > 192000 || channels < 1 || channels > 8) {
    return {
      validWav: false,
      audioFormat,
      channels,
      sampleRate,
      bitsPerSample,
      dataOffset,
      dataSize,
      error: `Підозрілі параметри WAV: ${sampleRate} Hz, ${channels} ch.`,
    };
  }

  return {
    validWav: true,
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    dataOffset,
    dataSize,
  };
}

export function wrapPcmInWavHeader(
  pcmBuffer: Buffer,
  opts: { sampleRate?: number; channels?: number; bitDepth?: number; bigEndian?: boolean } = {}
): Buffer {
  const sampleRate = opts.sampleRate || 24000;
  const channels = opts.channels || 1;
  const bitDepth = opts.bitDepth || 16;

  let payload = pcmBuffer;
  if (opts.bigEndian && bitDepth === 16) {
    payload = Buffer.from(pcmBuffer);
    for (let i = 0; i + 1 < payload.length; i += 2) {
      const b0 = payload[i];
      payload[i] = payload[i + 1];
      payload[i + 1] = b0;
    }
  }

  const byteRate = sampleRate * channels * (bitDepth / 8);
  const blockAlign = channels * (bitDepth / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payload.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM linear
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(payload.length, 40);
  return Buffer.concat([header, payload]);
}

function guessTempExtension(buffer: Buffer, mimeType?: string): string {
  const header = inspectWavHeader(buffer);
  if (header.validWav) return 'wav';
  const low = String(mimeType || '').toLowerCase();
  if (low.includes('mp3') || low.includes('mpeg')) return 'mp3';
  if (low.includes('ogg') || low.includes('opus')) return 'ogg';
  if (low.includes('flac')) return 'flac';
  if (low.includes('webm')) return 'webm';
  if (low.includes('aac') || low.includes('mp4') || low.includes('m4a')) return 'm4a';
  if (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'fLaC') return 'flac';
  if (buffer.length >= 3 && buffer.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'mp3';
  return 'wav';
}

/**
 * Validates raw TTS audio bytes against MIME & container headers, wraps headerless PCM
 * (such as Gemini `audio/L16;codec=pcm;rate=24000`) into a canonical RIFF/WAVE container,
 * normalizes non-canonical sample-rate/channels/codecs via FFmpeg to 24kHz mono pcm_s16le WAV,
 * and verifies the output with FFprobe.
 */
export async function normalizeTtsAudioBuffer(params: {
  buffer: Buffer;
  mimeType?: string;
  sourceLabel?: string;
}): Promise<NormalizedTtsAudioResult> {
  const sourceLabel = params.sourceLabel || 'TTS provider';
  const inputMimeType = String(params.mimeType || 'audio/wav').trim();

  const unexpectedErr = detectUnexpectedPayloadType(params.buffer, inputMimeType);
  if (unexpectedErr) {
    throw new Error(`${sourceLabel}: ${unexpectedErr}`);
  }

  let workingBuffer = params.buffer;
  let wasWrappedFromPcm = false;
  let headerInfo = inspectWavHeader(workingBuffer);

  if (!headerInfo.validWav) {
    const pcmInfo = parsePcmMimeType(inputMimeType);
    if (pcmInfo.isRawPcm) {
      workingBuffer = wrapPcmInWavHeader(params.buffer, pcmInfo);
      wasWrappedFromPcm = true;
      headerInfo = inspectWavHeader(workingBuffer);
    }
  }

  const ext = headerInfo.validWav ? 'wav' : guessTempExtension(workingBuffer, inputMimeType);
  const uid = crypto.randomUUID().slice(0, 8);
  const rawTempPath = resolveTempMediaPath(`tts_raw_${Date.now()}_${uid}.${ext}`);
  const canonicalTempPath = resolveTempMediaPath(`tts_norm_${Date.now()}_${uid}.wav`);

  try {
    fs.writeFileSync(rawTempPath, workingBuffer);

    const isAlreadyCanonicalWav =
      headerInfo.validWav &&
      headerInfo.audioFormat === 1 &&
      headerInfo.channels === 1 &&
      headerInfo.sampleRate === 24000 &&
      headerInfo.bitsPerSample === 16;

    if (isAlreadyCanonicalWav) {
      const probe = await probeMediaFile(rawTempPath);
      if (!probe.hasAudio || probe.durationSec <= 0) {
        throw new Error(`${sourceLabel}: DECODING_ERROR — WAV-файл не містить аудіопотоку або має тривалість 0с.`);
      }
      return {
        wavBuffer: workingBuffer,
        probe,
        headerInfo,
        inputMimeType,
        wasWrappedFromPcm,
        wasTranscodedOrResampled: false,
      };
    }

    try {
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        rawTempPath,
        '-vn',
        '-ar',
        '24000',
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        canonicalTempPath,
      ]);
    } catch (err) {
      const detail = err instanceof Error ? err.message.split('\n').slice(-2).join(' ').trim() : String(err);
      throw new Error(
        `${sourceLabel}: DECODING_ERROR — не вдалося декодувати або нормалізувати аудіопотік (${detail}).`
      );
    }

    const normalizedBytes = fs.readFileSync(canonicalTempPath);
    const normalizedHeader = inspectWavHeader(normalizedBytes);
    if (!normalizedHeader.validWav) {
      throw new Error(
        `${sourceLabel}: DECODING_ERROR — нормалізація FFmpeg не дала валідного WAV (${normalizedHeader.error}).`
      );
    }
    const probe = await probeMediaFile(canonicalTempPath);
    if (!probe.hasAudio || probe.durationSec <= 0) {
      throw new Error(
        `${sourceLabel}: DECODING_ERROR — нормалізований WAV не пройшов FFprobe перевірку (відсутній аудіопотік або 0с).`
      );
    }

    return {
      wavBuffer: normalizedBytes,
      probe,
      headerInfo: normalizedHeader,
      inputMimeType,
      wasWrappedFromPcm,
      wasTranscodedOrResampled: true,
    };
  } finally {
    if (fs.existsSync(rawTempPath)) fs.unlinkSync(rawTempPath);
    if (fs.existsSync(canonicalTempPath)) fs.unlinkSync(canonicalTempPath);
  }
}
