import React, { useEffect, useRef, useState } from 'react';
import { Download, Image as ImageIcon, Save, Upload } from 'lucide-react';
import {
  ProjectRecord,
  ScriptArtifactPayload,
  ThumbnailArtifactPayload,
  VisualArtifactPayload,
} from '../../shared/contracts';
import { useCreator } from '../../context/CreatorContext';
import { ModuleHeaderBar } from '../common/ModuleChrome';

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

function computeContrast(hex1: string, hex2: string): number {
  try {
    const l1 = relativeLuminance(hex1);
    const l2 = relativeLuminance(hex2);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
  } catch {
    return 1;
  }
}

export const ThumbnailStudioModule: React.FC<{ project: ProjectRecord }> = ({ project }) => {
  const { getArtifact, getApprovedPayload, getActivePayload, saveModuleVersion, uploadMediaFile, notify } = useCreator();
  const stage = project.stages.thumbnail_studio;
  const script = getApprovedPayload<ScriptArtifactPayload>(project.id, 'story_lab');
  const visual = getApprovedPayload<VisualArtifactPayload>(project.id, 'visual_studio');
  const thumbArtifact = getArtifact<ThumbnailArtifactPayload>(project.id, 'thumbnail_studio');
  const existing = getActivePayload<ThumbnailArtifactPayload>(project.id, 'thumbnail_studio');

  const [concept, setConcept] = useState(
    existing?.concept || script?.concept || project.title
  );
  const [titleText, setTitleText] = useState(
    existing?.titleText || project.title.toUpperCase().slice(0, 28)
  );
  const [subtitleText, setSubtitleText] = useState(
    existing?.subtitleText || script?.genre || 'ДОКУМЕНТАЛЬНА ІСТОРІЯ'
  );
  const [bgColor, setBgColor] = useState(existing?.bgColor || '#0F172A');
  const [accentColor, setAccentColor] = useState(existing?.accentColor || '#C81E1E');
  const [textColor, setTextColor] = useState(existing?.textColor || '#FFFFFF');
  const [sourceImageUrl, setSourceImageUrl] = useState<string | undefined>(
    existing?.sourceImageUrl || visual?.items.find((i) => i.mediaUrl)?.mediaUrl
  );
  const [mediaFileId, setMediaFileId] = useState<string | undefined>(existing?.mediaFileId);
  const [mediaUrl, setMediaUrl] = useState<string | undefined>(existing?.mediaUrl);
  const [previewDataUrl, setPreviewDataUrl] = useState<string>('');
  const [savingPng, setSavingPng] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    setErrorBanner(null);
    if (existing) {
      setConcept(existing.concept || script?.concept || project.title);
      setTitleText(existing.titleText || project.title.toUpperCase().slice(0, 28));
      setSubtitleText(existing.subtitleText || script?.genre || 'ДОКУМЕНТАЛЬНА ІСТОРІЯ');
      setBgColor(existing.bgColor || '#0F172A');
      setAccentColor(existing.accentColor || '#C81E1E');
      setTextColor(existing.textColor || '#FFFFFF');
      setSourceImageUrl(existing.sourceImageUrl || visual?.items.find((i) => i.mediaUrl)?.mediaUrl);
      setMediaFileId(existing.mediaFileId);
      setMediaUrl(existing.mediaUrl);
      return;
    }
    setConcept(script?.concept || project.title);
    setTitleText(project.title.toUpperCase().slice(0, 28));
    setSubtitleText(script?.genre || 'ДОКУМЕНТАЛЬНА ІСТОРІЯ');
    setBgColor('#0F172A');
    setAccentColor('#C81E1E');
    setTextColor('#FFFFFF');
    setSourceImageUrl(visual?.items.find((i) => i.mediaUrl)?.mediaUrl);
    setMediaFileId(undefined);
    setMediaUrl(undefined);
  }, [
    existing,
    project.id,
    project.title,
    script?.concept,
    script?.genre,
    thumbArtifact?.activeVersionId,
    visual?.items,
  ]);

  const contrastRatio = computeContrast(textColor, bgColor);
  const readabilityNotes =
    contrastRatio >= 4.5
      ? `Контраст ${contrastRatio}:1 — добра читабельність у малому розмірі.`
      : `Низький контраст (${contrastRatio}:1). Збільште контраст між текстом і фоном.`;

  // Render live 1280x720 composition onto canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const drawOverlay = () => {
      // Scrim for legibility
      const grad = ctx.createLinearGradient(0, 0, canvas.width, 0);
      grad.addColorStop(0, 'rgba(0,0,0,0.78)');
      grad.addColorStop(0.6, 'rgba(0,0,0,0.45)');
      grad.addColorStop(1, 'rgba(0,0,0,0.15)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Accent stripe
      ctx.fillStyle = accentColor;
      ctx.fillRect(64, 165, 110, 10);

      // Subtitle
      ctx.fillStyle = '#E2E8F0';
      ctx.font = '700 32px "Plus Jakarta Sans", sans-serif';
      ctx.fillText(subtitleText.slice(0, 40), 64, 225);

      // Main Title wrapped cleanly
      ctx.fillStyle = textColor;
      ctx.font = '800 78px "Plus Jakarta Sans", sans-serif';
      const words = titleText.split(/\s+/);
      const lines: string[] = [];
      let cur = '';
      for (const w of words) {
        const cand = cur ? `${cur} ${w}` : w;
        if (ctx.measureText(cand).width < 820) cur = cand;
        else {
          if (cur) lines.push(cur);
          cur = w;
        }
      }
      if (cur) lines.push(cur);

      lines.slice(0, 3).forEach((line, i) => {
        ctx.strokeStyle = 'rgba(0,0,0,0.85)';
        ctx.lineWidth = 10;
        ctx.strokeText(line, 64, 330 + i * 94);
        ctx.fillText(line, 64, 330 + i * 94);
      });

      setPreviewDataUrl(canvas.toDataURL('image/png'));
    };

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (sourceImageUrl) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const scale = Math.max(canvas.width / img.width, canvas.height / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        ctx.drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
        drawOverlay();
      };
      img.onerror = drawOverlay;
      img.src = sourceImageUrl;
    } else {
      drawOverlay();
    }
  }, [accentColor, bgColor, sourceImageUrl, subtitleText, textColor, titleText]);

  const exportPngToServer = async (): Promise<{ id: string; url: string } | null> => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    setSavingPng(true);
    try {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('Не вдалося сформувати PNG');
      const mediaFile = await uploadMediaFile(
        project.id,
        'thumbnail',
        blob,
        `thumbnail_${project.id}.png`
      );
      setMediaFileId(mediaFile.id);
      setMediaUrl(mediaFile.url);
      notify('success', 'Обкладинку (1280×720 PNG) збережено у сховище.');
      return { id: mediaFile.id, url: mediaFile.url };
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Помилка експорту');
      return null;
    } finally {
      setSavingPng(false);
    }
  };

  const handleSaveOrApprove = async (approve: boolean) => {
    setErrorBanner(null);
    let fId = mediaFileId;
    let fUrl = mediaUrl;
    if (!fId) {
      const saved = await exportPngToServer();
      if (!saved) return;
      fId = saved.id;
      fUrl = saved.url;
    }
    const res = await saveModuleVersion<ThumbnailArtifactPayload>({
      projectId: project.id,
      moduleId: 'thumbnail_studio',
      type: 'thumbnail',
      label: titleText.slice(0, 24) || 'Обкладинка',
      payload: {
        concept,
        titleText,
        subtitleText,
        bgColor,
        accentColor,
        textColor,
        sourceImageUrl,
        mediaFileId: fId,
        mediaUrl: fUrl,
        contrastRatio,
        readabilityNotes,
        modelUsed: 'Local 2D Canvas Composer + Visual Studio Assets (Zero-Cost)',
      },
      approve,
      providerId: 'local_media',
      modelId: 'local-canvas-composer',
      modelUsed: 'Local 2D Canvas Composer + Visual Studio Assets',
      modelVersion: 'html5-canvas-1280x720',
      operation: 'thumbnail_composition',
      generationParams: { contrastRatio, width: 1280, height: 720 },
    });
    if (!res.ok) {
      setErrorBanner(res.validation?.errors?.join(' ') || res.error || 'Помилка збереження обкладинки');
    }
  };

  const visualChoices = visual?.items.filter((i) => i.mediaUrl) || [];

  return (
    <div>
      <ModuleHeaderBar
        projectId={project.id}
        moduleId="thumbnail_studio"
        title="06. Thumbnail Studio"
        subtitle="Композитор обкладинок YouTube (1280×720), перевірка контрасту та читабельності у малому розмірі."
        currentMode={stage.mode}
        onSaveCandidate={() => void handleSaveOrApprove(false)}
        onApprove={() => void handleSaveOrApprove(true)}
        disableSave={savingPng}
        disableApprove={savingPng}
      />

      {errorBanner && (
        <div className="max-w-7xl mx-auto px-6 pt-4">
          <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">{errorBanner}</div>
        </div>
      )}

      <div className="max-w-7xl mx-auto p-6 grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900">Композиція та текст</h3>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Заголовок на обкладинці</label>
            <input
              value={titleText}
              onChange={(e) => setTitleText(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Підзаголовок / рубрика</label>
            <input
              value={subtitleText}
              onChange={(e) => setSubtitleText(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Концепція обкладинки</label>
            <input
              value={concept}
              onChange={(e) => setConcept(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
            />
          </div>

          <div className="grid grid-cols-3 gap-2 text-xs">
            <div>
              <label className="block text-slate-600 mb-1">Фон</label>
              <input
                type="color"
                value={bgColor}
                onChange={(e) => setBgColor(e.target.value)}
                className="w-full h-8 border border-slate-300 rounded cursor-pointer"
              />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Текст</label>
              <input
                type="color"
                value={textColor}
                onChange={(e) => setTextColor(e.target.value)}
                className="w-full h-8 border border-slate-300 rounded cursor-pointer"
              />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Акцент</label>
              <input
                type="color"
                value={accentColor}
                onChange={(e) => setAccentColor(e.target.value)}
                className="w-full h-8 border border-slate-300 rounded cursor-pointer"
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-slate-700">Фонове зображення:</div>
            <div className="flex flex-wrap gap-2">
              {visualChoices.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => setSourceImageUrl(v.mediaUrl)}
                  className={`px-2 py-1 text-xs rounded border cursor-pointer ${
                    sourceImageUrl === v.mediaUrl
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-700 border-slate-200'
                  }`}
                >
                  Сцена #{v.sceneIndex}
                </button>
              ))}
              <label className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50 cursor-pointer">
                <Upload className="w-3 h-3" /> Завантажити
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      const m = await uploadMediaFile(project.id, 'image', f, f.name);
                      setSourceImageUrl(m.url);
                    }
                  }}
                />
              </label>
            </div>
          </div>

          <div className="pt-2 flex gap-2">
            <button
              type="button"
              disabled={savingPng}
              onClick={() => void exportPngToServer()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" /> Зберегти PNG
            </button>
            {previewDataUrl && (
              <a
                href={previewDataUrl}
                download={`thumbnail_${project.id}.png`}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                <Download className="w-3.5 h-3.5" /> Експорт
              </a>
            )}
          </div>
        </div>

        {/* Canvas + Small YouTube Feed Preview */}
        <div className="lg:col-span-2 space-y-5">
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-900">Полотно 1280×720</h3>
              <span className={`text-xs ${contrastRatio >= 4.5 ? 'text-emerald-700' : 'text-amber-700'}`}>
                {readabilityNotes}
              </span>
            </div>
            <canvas
              ref={canvasRef}
              width={1280}
              height={720}
              className="w-full h-auto rounded-lg border border-slate-200 bg-slate-900"
            />
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <h3 className="text-sm font-semibold text-slate-900 mb-3">
              Перевірка читабельності у малому розмірі (стрічка YouTube 168×94)
            </h3>
            <div className="flex items-start gap-3 max-w-md">
              <div className="w-[168px] h-[94px] shrink-0 rounded-md overflow-hidden bg-slate-900 border border-slate-200">
                {previewDataUrl ? (
                  <img src={previewDataUrl} alt="Мале прев’ю" className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-slate-400">
                    <ImageIcon className="w-5 h-5" />
                  </div>
                )}
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-900 line-clamp-2">{project.title}</div>
                <div className="text-xs text-slate-500 mt-1">Ваш канал · 0 переглядів</div>
                <div className="text-[11px] text-slate-500 mt-1.5">
                  Zero-Cost режим: повторне використання зображень Visual Studio та локального 2D-композитора 1280×720 без окремих платних API.
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
