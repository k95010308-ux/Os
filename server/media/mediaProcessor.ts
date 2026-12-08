import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AudioMixSettings,
  AudioSourceAttribution,
  MediaFileRecord,
  RenderConfig,
  TimelineClip,
} from '../../src/shared/contracts';
import { loadDb, resolveSafeMediaPath, resolveTempMediaPath, saveMediaBuffer, saveMediaFileFromTemp } from '../core/storage';

const execFileAsync = promisify(execFile);

export interface MediaProbeResult {
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
  width?: number;
  height?: number;
  fps?: number;
  formatName?: string;
  sizeBytes: number;
  meanVolumeDb?: number;
  maxVolumeDb?: number;
}

export async function probeMediaFile(filePath: string): Promise<MediaProbeResult> {
  const stat = fs.statSync(filePath);
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);

  const data = JSON.parse(stdout) as {
    format?: { duration?: string; format_name?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
    }>;
  };

  const streams = data.streams ?? [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');

  let fps: number | undefined;
  if (vStream?.r_frame_rate && vStream.r_frame_rate.includes('/')) {
    const [num, den] = vStream.r_frame_rate.split('/').map(Number);
    if (den > 0) fps = Math.round((num / den) * 100) / 100;
  }

  let meanVolumeDb: number | undefined;
  let maxVolumeDb: number | undefined;
  if (aStream) {
    try {
      const { stderr } = await execFileAsync('ffmpeg', [
        '-i',
        filePath,
        '-af',
        'volumedetect',
        '-f',
        'null',
        '-',
      ]);
      const meanMatch = stderr.match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
      const maxMatch = stderr.match(/max_volume:\s*(-?[\d.]+)\s*dB/);
      if (meanMatch) meanVolumeDb = Number(meanMatch[1]);
      if (maxMatch) maxVolumeDb = Number(maxMatch[1]);
    } catch {
      // Non-fatal if volumedetect fails on short/corrupt stream
    }
  }

  return {
    durationSec: Number(data.format?.duration || 0),
    hasVideo: Boolean(vStream),
    hasAudio: Boolean(aStream),
    videoCodec: vStream?.codec_name,
    audioCodec: aStream?.codec_name,
    width: vStream?.width,
    height: vStream?.height,
    fps,
    formatName: data.format?.format_name,
    sizeBytes: stat.size,
    meanVolumeDb,
    maxVolumeDb,
  };
}

export async function generateAmbientAudioWav(params: {
  projectId: string;
  preset: 'dark_drone' | 'rain_mist' | 'warm_pad' | 'voice_tone' | 'sfx_whoosh';
  durationSec: number;
  label: string;
}): Promise<MediaFileRecord> {
  const dur = Math.max(1, Math.min(180, params.durationSec));
  const outName = `synth_${params.preset}_${Date.now()}.wav`;
  const outPath = resolveTempMediaPath(outName);

  let filterInput = '';
  if (params.preset === 'dark_drone') {
    filterInput = `sine=frequency=73.4:duration=${dur},volume=0.25[a];sine=frequency=110:duration=${dur},volume=0.14[b];[a][b]amix=inputs=2,lowpass=f=420,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0, dur - 1.5)}:d=1.5`;
  } else if (params.preset === 'rain_mist') {
    filterInput = `anoisesrc=color=pink:duration=${dur}:amplitude=0.18,bandpass=f=900:width_type=h:w=1200,afade=t=in:st=0:d=1,afade=t=out:st=${Math.max(0, dur - 1)}:d=1`;
  } else if (params.preset === 'warm_pad') {
    filterInput = `sine=frequency=196:duration=${dur},volume=0.16[a];sine=frequency=293.66:duration=${dur},volume=0.12[b];[a][b]amix=inputs=2,lowpass=f=700,afade=t=in:st=0:d=1,afade=t=out:st=${Math.max(0, dur - 1)}:d=1`;
  } else if (params.preset === 'sfx_whoosh') {
    filterInput = `anoisesrc=color=white:duration=${dur}:amplitude=0.28,lowpass=f=1800,afade=t=in:st=0:d=${Math.min(0.4, dur / 2)},afade=t=out:st=${Math.max(0, dur - 0.5)}:d=${Math.min(0.5, dur / 2)}`;
  } else {
    filterInput = `sine=frequency=220:duration=${dur},volume=0.18,tremolo=f=4:d=0.4,afade=t=in:st=0:d=0.2,afade=t=out:st=${Math.max(0, dur - 0.3)}:d=0.3`;
  }

  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      filterInput,
      '-ar',
      '24000',
      '-ac',
      '1',
      outPath,
    ]);

    const probe = await probeMediaFile(outPath);
    if (!probe.hasAudio || probe.durationSec <= 0) {
      throw new Error('Згенерований WAV-файл не містить валідного аудіопотоку.');
    }
    const attribution: AudioSourceAttribution = {
      source: 'Creator OS Local FFmpeg Audio Synthesizer',
      licence: 'Zero-Cost Self-Generated (LGPL/GPL FFmpeg)',
      commercialUseAllowed: true,
      originType: 'generated_local',
      notes: `Пресет: ${params.preset}`,
    };
    return saveMediaFileFromTemp({
      tempFilePath: outPath,
      projectId: params.projectId,
      kind: 'audio',
      originalName: `${params.label.replace(/\s+/g, '_')}.wav`,
      mimeType: 'audio/wav',
      durationSec: probe.durationSec || dur,
      audioAttribution: attribution,
      modelUsed: 'local-ffmpeg-audio-synth',
    });
  } finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  }
}

export async function processAudioClip(params: {
  projectId: string;
  inputFilename: string;
  startSec?: number;
  durationSec?: number;
  volume?: number;
  outputLabel: string;
}): Promise<MediaFileRecord> {
  const inputPath = resolveSafeMediaPath(params.inputFilename);
  const outName = `proc_${Date.now()}.wav`;
  const outPath = resolveTempMediaPath(outName);

  const args: string[] = ['-y'];
  if (params.startSec !== undefined && params.startSec > 0) {
    args.push('-ss', String(params.startSec));
  }
  args.push('-i', inputPath);
  if (params.durationSec !== undefined && params.durationSec > 0) {
    args.push('-t', String(params.durationSec));
  }
  if (params.volume !== undefined && params.volume !== 1) {
    args.push('-af', `volume=${Math.max(0.05, Math.min(3, params.volume))}`);
  }
  args.push('-ar', '24000', '-ac', '1', outPath);

  try {
    await execFileAsync('ffmpeg', args);
    const probe = await probeMediaFile(outPath);
    if (!probe.hasAudio || probe.durationSec <= 0) {
      throw new Error('Оброблений аудіофайл не пройшов FFprobe перевірку.');
    }
    return saveMediaFileFromTemp({
      tempFilePath: outPath,
      projectId: params.projectId,
      kind: 'audio',
      originalName: `${params.outputLabel}.wav`,
      mimeType: 'audio/wav',
      durationSec: probe.durationSec,
      modelUsed: 'local-ffmpeg-engine',
    });
  } finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  }
}

export async function mergeAudioFiles(params: {
  projectId: string;
  filenames: string[];
  outputLabel: string;
}): Promise<MediaFileRecord> {
  if (params.filenames.length === 0) {
    throw new Error('Не вибрано аудіофайлів для об’єднання.');
  }
  const inputs = params.filenames.map((f) => resolveSafeMediaPath(f));
  const outName = `merged_${Date.now()}.wav`;
  const outPath = resolveTempMediaPath(outName);

  const args: string[] = ['-y'];
  for (const p of inputs) {
    args.push('-i', p);
  }
  const filterInputs = inputs
    .map((_, i) => `[${i}:a]aresample=24000,aformat=sample_fmts=s16:channel_layouts=mono[a${i}]`)
    .join(';');
  const concatLabels = inputs.map((_, i) => `[a${i}]`).join('');
  const filterComplex = `${filterInputs};${concatLabels}concat=n=${inputs.length}:v=0:a=1[outa]`;

  args.push('-filter_complex', filterComplex, '-map', '[outa]', outPath);
  try {
    await execFileAsync('ffmpeg', args);
    const probe = await probeMediaFile(outPath);
    if (!probe.hasAudio || probe.durationSec <= 0) {
      throw new Error('Об’єднаний аудіофайл не пройшов FFprobe перевірку.');
    }
    return saveMediaFileFromTemp({
      tempFilePath: outPath,
      projectId: params.projectId,
      kind: 'audio',
      originalName: `${params.outputLabel}.wav`,
      mimeType: 'audio/wav',
      durationSec: probe.durationSec,
      modelUsed: 'local-ffmpeg-engine',
    });
  } finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  }
}

export async function generateProceduralScenePng(params: {
  projectId: string;
  sceneIndex: number;
  title: string;
  genre: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  locationNote?: string;
  charactersNote?: string;
  timeAndLightingNote?: string;
}): Promise<MediaFileRecord> {
  const size =
    params.aspectRatio === '9:16'
      ? '720x1280'
      : params.aspectRatio === '1:1'
        ? '720x720'
        : '1280x720';

  const paletteMap: Record<string, { bg: string; box: string }> = {
    Містика: { bg: '#0E1726', box: '#1E293B' },
    Жахи: { bg: '#160B10', box: '#2D1219' },
    Детектив: { bg: '#15181C', box: '#282E38' },
    'Документальні відео': { bg: '#18181B', box: '#27272A' },
    'Освітній контент': { bg: '#0F172A', box: '#1E3A5F' },
  };
  const colors = paletteMap[params.genre] ?? { bg: '#111827', box: '#1F2937' };

  const outName = `scene_${params.sceneIndex}_${Date.now()}.png`;
  const outPath = resolveTempMediaPath(outName);
  const [w, h] = size.split('x').map(Number);

  const sanitizeDrawtext = (raw?: string, max = 56) =>
    String(raw || '')
      .replace(/[':%\\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);

  const safeTitle = sanitizeDrawtext(params.title, 48) || `Scene ${params.sceneIndex}`;
  const safeLocation = sanitizeDrawtext(params.locationNote, 58);
  const safeChars = sanitizeDrawtext(params.charactersNote, 58);
  const safeLighting = sanitizeDrawtext(params.timeAndLightingNote, 52);

  const drawParts: string[] = [
    `color=c=${colors.bg}:s=${size}:d=1`,
    `drawbox=x=${Math.round(w * 0.06)}:y=${Math.round(h * 0.1)}:w=${Math.round(w * 0.88)}:h=${Math.round(h * 0.8)}:color=${colors.box}@0.65:t=fill`,
    `vignette=PI/3.5`,
    `drawtext=text='SCENE ${params.sceneIndex}  ${safeTitle}':fontcolor=white@0.95:fontsize=${Math.round(h * 0.044)}:x=(w-text_w)/2:y=${Math.round(h * 0.34)}`,
  ];
  if (safeLocation) {
    drawParts.push(
      `drawtext=text='LOC ${safeLocation}':fontcolor=#CBD5E1@0.9:fontsize=${Math.round(h * 0.028)}:x=(w-text_w)/2:y=${Math.round(h * 0.48)}`
    );
  }
  if (safeChars) {
    drawParts.push(
      `drawtext=text='CAST ${safeChars}':fontcolor=#94A3B8@0.9:fontsize=${Math.round(h * 0.025)}:x=(w-text_w)/2:y=${Math.round(h * 0.56)}`
    );
  }
  if (safeLighting) {
    drawParts.push(
      `drawtext=text='LIGHT ${safeLighting}':fontcolor=#FCD34D@0.85:fontsize=${Math.round(h * 0.023)}:x=(w-text_w)/2:y=${Math.round(h * 0.64)}`
    );
  }
  const filter = drawParts.join(',');

  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      filter,
      '-frames:v',
      '1',
      outPath,
    ]);

    return saveMediaFileFromTemp({
      tempFilePath: outPath,
      projectId: params.projectId,
      kind: 'image',
      originalName: `scene_${params.sceneIndex}.png`,
      mimeType: 'image/png',
      width: w,
      height: h,
      modelUsed: 'local-procedural-visual',
    });
  } finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  }
}

function getMediaFileByClip(clip: TimelineClip): MediaFileRecord | undefined {
  const db = loadDb();
  if (clip.mediaFileId) {
    return db.mediaFiles.find((m) => m.id === clip.mediaFileId);
  }
  if (clip.mediaUrl) {
    const base = path.basename(clip.mediaUrl);
    return db.mediaFiles.find((m) => m.filename === base);
  }
  return undefined;
}

function buildMotionFilter(
  clip: TimelineClip,
  isImage: boolean,
  targetW: number,
  targetH: number,
  fps: number,
  dur: number
): string {
  const baseScale = `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=#0B0F19,setsar=1`;
  if (!isImage || !clip.motionTreatment || clip.motionTreatment === 'static') {
    return `${baseScale},fps=${fps},format=yuv420p`;
  }

  const frames = Math.max(24, Math.round(dur * fps));
  let zoomExpr = '1.0';
  let xExpr = 'iw/2-(iw/zoom/2)';
  let yExpr = 'ih/2-(ih/zoom/2)';

  if (clip.motionTreatment === 'zoom_in') {
    zoomExpr = `min(1.12,1+0.12*on/${frames})`;
  } else if (clip.motionTreatment === 'zoom_out') {
    zoomExpr = `max(1.0,1.12-0.12*on/${frames})`;
  } else if (clip.motionTreatment === 'pan_right') {
    zoomExpr = '1.08';
    xExpr = `(iw-iw/zoom)*on/${frames}`;
  } else if (clip.motionTreatment === 'pan_left') {
    zoomExpr = '1.08';
    xExpr = `(iw-iw/zoom)*(1-on/${frames})`;
  }

  return `${baseScale},zoompan=z='${zoomExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${targetW}x${targetH}:fps=${fps},format=yuv420p`;
}

export async function renderProjectVideo(params: {
  projectId: string;
  clips: TimelineClip[];
  mix: AudioMixSettings;
  renderConfig: RenderConfig;
  subtitlesSrtContent?: string;
  onProgress: (pct: number) => void;
}): Promise<{ mediaFile: MediaFileRecord; probe: MediaProbeResult }> {
  const visualClips = params.clips
    .filter((c) => c.track === 'video' || c.track === 'images')
    .sort((a, b) => a.startSec - b.startSec);

  if (visualClips.length === 0) {
    throw new Error('На монтажній шкалі немає жодного візуального фрагмента (доріжка Video або Images).');
  }

  const audioClips = params.clips.filter(
    (c) => c.track === 'voice' || c.track === 'music' || c.track === 'ambience' || c.track === 'sfx'
  );

  const [targetW, targetH] = params.renderConfig.resolution.split('x').map(Number);
  const fps = params.renderConfig.fps || 24;

  const args: string[] = ['-y'];
  const filterParts: string[] = [];
  const visualLabels: string[] = [];
  let inputIdx = 0;

  let totalVisualDur = 0;
  for (let i = 0; i < visualClips.length; i++) {
    const clip = visualClips[i];
    const media = getMediaFileByClip(clip);
    if (!media) {
      throw new Error(`Візуальний файл для фрагмента "${clip.label}" не знайдено у сховищі.`);
    }
    const mediaPath = resolveSafeMediaPath(media.filename);
    if (!fs.existsSync(mediaPath) || fs.statSync(mediaPath).size <= 0) {
      throw new Error(
        `Візуальний файл "${media.filename}" для фрагмента "${clip.label}" відсутній або порожній на диску.`
      );
    }
    const dur = Math.max(1, Number(clip.durationSec || 4));
    totalVisualDur += dur;

    const isImage = media.kind === 'image' || media.mimeType.startsWith('image/');
    if (isImage) {
      if (clip.motionTreatment && clip.motionTreatment !== 'static') {
        args.push('-i', mediaPath);
      } else {
        args.push('-loop', '1', '-t', String(dur), '-i', mediaPath);
      }
    } else {
      if (clip.trimStartSec > 0) args.push('-ss', String(clip.trimStartSec));
      args.push('-t', String(dur), '-i', mediaPath);
    }

    const nextClip = visualClips[i + 1];
    const effectiveFadeIn =
      clip.fadeInSec > 0
        ? clip.fadeInSec
        : clip.transition === 'fade' || clip.transition === 'crossfade'
          ? Math.min(0.4, dur / 4)
          : 0;
    const effectiveFadeOut =
      clip.fadeOutSec > 0
        ? clip.fadeOutSec
        : nextClip && (nextClip.transition === 'fade' || nextClip.transition === 'crossfade')
          ? Math.min(0.4, dur / 4)
          : 0;

    const fadeFilters: string[] = [];
    if (effectiveFadeIn > 0) {
      fadeFilters.push(`fade=t=in:st=0:d=${Math.min(dur / 2, effectiveFadeIn)}`);
    }
    if (effectiveFadeOut > 0) {
      const fadeStart = Math.max(0, dur - Math.min(dur / 2, effectiveFadeOut));
      fadeFilters.push(`fade=t=out:st=${fadeStart}:d=${Math.min(dur / 2, effectiveFadeOut)}`);
    }
    const fadeChain = fadeFilters.length > 0 ? `,${fadeFilters.join(',')}` : '';
    const motionChain = buildMotionFilter(clip, isImage, targetW, targetH, fps, dur);

    filterParts.push(`[${inputIdx}:v]${motionChain},setpts=PTS-STARTPTS${fadeChain}[v${i}]`);
    visualLabels.push(`[v${i}]`);
    inputIdx += 1;
  }

  filterParts.push(`${visualLabels.join('')}concat=n=${visualClips.length}:v=1:a=0[vconcat]`);

  let tempSrtPath: string | null = null;
  let finalVideoLabel = '[vconcat]';
  if (params.renderConfig.includeSubtitles && params.subtitlesSrtContent && params.subtitlesSrtContent.trim()) {
    const srtFilename = `render_sub_${Date.now()}.srt`;
    tempSrtPath = resolveTempMediaPath(srtFilename);
    fs.writeFileSync(tempSrtPath, params.subtitlesSrtContent, 'utf-8');
    const escapedPath = tempSrtPath
      .replace(/\\/g, '/')
      .replace(/:/g, '\\:')
      .replace(/'/g, "\\'");
    filterParts.push(
      `[vconcat]subtitles='${escapedPath}':force_style='FontSize=20,PrimaryColour=&H00FFFFFF,BackColour=&H80000000,BorderStyle=3'[vout]`
    );
    finalVideoLabel = '[vout]';
  }

  const audioLabels: string[] = [];
  for (let i = 0; i < audioClips.length; i++) {
    const clip = audioClips[i];
    const media = getMediaFileByClip(clip);
    if (!media) {
      throw new Error(
        `Аудіофайл для кліпу [${clip.track}] "${clip.label}" (${clip.mediaFileId || clip.mediaUrl || 'unknown'}) не знайдено у сховищі.`
      );
    }
    const mediaPath = resolveSafeMediaPath(media.filename);
    if (!fs.existsSync(mediaPath) || fs.statSync(mediaPath).size <= 0) {
      throw new Error(
        `Аудіофайл "${media.filename}" для кліпу [${clip.track}] "${clip.label}" відсутній або порожній на диску.`
      );
    }
    const trackGain =
      clip.track === 'voice'
        ? params.mix.voiceGain
        : clip.track === 'music'
          ? params.mix.musicGain
          : clip.track === 'ambience'
            ? params.mix.ambienceGain
            : params.mix.sfxGain;
    const combinedVol = Math.max(0, Math.min(2.5, (clip.volume ?? 1) * (trackGain ?? 1)));
    const delayMs = Math.max(0, Math.round((clip.startSec || 0) * 1000));
    const dur = Math.max(0.5, Number(clip.durationSec || 5));

    if (clip.trimStartSec > 0) args.push('-ss', String(clip.trimStartSec));
    args.push('-i', mediaPath);

    const aFilters = [
      `atrim=0:${dur}`,
      `asetpts=PTS-STARTPTS`,
      `aresample=44100`,
      `aformat=sample_fmts=fltp:channel_layouts=stereo`,
      `volume=${combinedVol.toFixed(2)}`,
    ];
    if (clip.fadeInSec > 0) {
      aFilters.push(`afade=t=in:st=0:d=${Math.min(dur / 2, clip.fadeInSec)}`);
    }
    if (clip.fadeOutSec > 0) {
      aFilters.push(`afade=t=out:st=${Math.max(0, dur - clip.fadeOutSec)}:d=${Math.min(dur / 2, clip.fadeOutSec)}`);
    }
    if (delayMs > 0) {
      aFilters.push(`adelay=${delayMs}|${delayMs}`);
    }

    filterParts.push(`[${inputIdx}:a]${aFilters.join(',')}[a${i}]`);
    audioLabels.push(`[a${i}]`);
    inputIdx += 1;
  }

  const hasAudioOut = audioLabels.length > 0;
  if (audioLabels.length === 1) {
    filterParts.push(`${audioLabels[0]}apad=whole_dur=${totalVisualDur},atrim=0:${totalVisualDur}[aout]`);
  } else if (audioLabels.length > 1) {
    filterParts.push(
      `${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${totalVisualDur},atrim=0:${totalVisualDur}[aout]`
    );
  }

  const ext = params.renderConfig.format === 'webm' ? 'webm' : 'mp4';
  const mimeType = ext === 'webm' ? 'video/webm' : 'video/mp4';
  const outFilename = `render_${Date.now()}.${ext}`;
  const outPath = resolveTempMediaPath(outFilename);

  args.push('-filter_complex', filterParts.join(';'));
  args.push('-map', finalVideoLabel);
  if (hasAudioOut) {
    args.push('-map', '[aout]');
  }

  if (ext === 'mp4') {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    if (hasAudioOut) args.push('-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-c:v', 'libvpx', '-b:v', '1.5M');
    if (hasAudioOut) args.push('-c:a', 'libvorbis');
  }
  args.push('-progress', 'pipe:1', '-nostats', outPath);

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('ffmpeg', args, { shell: false });
      let stderrText = '';

      child.stdout.on('data', (chunk: Buffer) => {
        const str = chunk.toString();
        const match = str.match(/out_time_ms=(\d+)/);
        if (match && totalVisualDur > 0) {
          const outSec = Number(match[1]) / 1_000_000;
          const pct = Math.min(98, Math.max(5, Math.round((outSec / totalVisualDur) * 100)));
          params.onProgress(pct);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString();
      });

      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          params.onProgress(100);
          resolve();
        } else {
          reject(new Error(`FFmpeg завершився з кодом ${code}: ${stderrText.slice(-450)}`));
        }
      });
    });

    const probe = await probeMediaFile(outPath);
    if (!probe.hasVideo || probe.durationSec <= 0 || probe.sizeBytes <= 0) {
      throw new Error('FFmpeg створив невалідний або порожній відеофайл.');
    }
    if (hasAudioOut && !probe.hasAudio) {
      throw new Error('FFmpeg створив відео без аудіодоріжки, попри наявність аудіокліпів на шкалі.');
    }

    const mediaFile = saveMediaFileFromTemp({
      tempFilePath: outPath,
      projectId: params.projectId,
      kind: 'video',
      originalName: `creator_os_final_${Date.now()}.${ext}`,
      mimeType,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      modelUsed: 'local-ffmpeg-engine',
    });

    return { mediaFile, probe };
  } finally {
    if (tempSrtPath && fs.existsSync(tempSrtPath)) {
      fs.unlinkSync(tempSrtPath);
    }
    if (fs.existsSync(outPath)) {
      fs.unlinkSync(outPath);
    }
  }
}
