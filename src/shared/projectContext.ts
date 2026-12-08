import {
  ArtifactRecord,
  MediaFileRecord,
  MetadataArtifactPayload,
  ModuleId,
  ProducerArtifactPayload,
  ProjectRecord,
  SceneIntelligenceUnit,
  ScriptArtifactPayload,
  ScriptScene,
  SharedProjectContext,
  StoryCharacterSpec,
  StoryLocationSpec,
  StyleConsistencyBible,
  SubtitleArtifactPayload,
  ThumbnailArtifactPayload,
  VisualArtifactPayload,
  VoiceArtifactPayload,
} from './contracts';

function getPreferredArtifactRecord(artifacts: ArtifactRecord[], moduleId: ModuleId): ArtifactRecord | undefined {
  return artifacts.find((a) => a.moduleId === moduleId && a.versions.length > 0);
}

function getPreferredPayload<T>(
  artifacts: ArtifactRecord[],
  project: ProjectRecord,
  moduleId: ModuleId
): { payload?: T; versionId?: string; approved: boolean } {
  const art = getPreferredArtifactRecord(artifacts, moduleId);
  if (!art) return { approved: false };
  const approvedVerId = project.stages?.[moduleId]?.approvedVersionId || art.approvedVersionId;
  const targetVerId = approvedVerId || art.activeVersionId;
  const ver = art.versions.find((v) => v.versionId === targetVerId) || art.versions[art.versions.length - 1];
  return {
    payload: ver?.payload as T | undefined,
    versionId: ver?.versionId,
    approved: Boolean(approvedVerId && ver?.versionId === approvedVerId),
  };
}

export function deterministicSeedForProject(projectId: string, sceneIndex = 1): number {
  let hash = 2166136261;
  for (let i = 0; i < projectId.length; i++) {
    hash ^= projectId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const unsigned = (hash >>> 0) % 900_000_000;
  return 100_000_000 + unsigned + sceneIndex;
}

function buildFallbackCharacterFromConcept(script?: ScriptArtifactPayload): StoryCharacterSpec[] {
  if (script?.storyBible?.characters?.length) {
    return script.storyBible.characters;
  }
  if (!script) return [];
  const rawConcept = (script.concept || script.idea || '').trim();
  if (!rawConcept) return [];
  return [
    {
      id: 'char_main',
      name: 'Головний суб’єкт / Оповідач',
      role: 'Ключовий фокус історії',
      visualDescription: rawConcept.slice(0, 140),
      clothingAndFeatures: 'Єдиний послідовний образ відповідно до жанру та концепції проєкту',
    },
  ];
}

function buildFallbackLocationsFromScenes(script?: ScriptArtifactPayload): StoryLocationSpec[] {
  if (script?.storyBible?.locations?.length) {
    return script.storyBible.locations;
  }
  if (!script?.scenes?.length) return [];
  const list: StoryLocationSpec[] = [];
  for (const sc of script.scenes) {
    const locSummary = sc.locationSummary?.trim() || sc.visualPrompt?.trim() || sc.title;
    const locId = sc.locationId || `loc_scene_${sc.index}`;
    if (!list.some((l) => l.id === locId)) {
      list.push({
        id: locId,
        name: sc.title || `Локація сцени #${sc.index}`,
        visualCharacteristics: locSummary.slice(0, 180),
        timeOfDay: sc.timeAndLighting || 'Атмосферне освітлення проєкту',
        lightingAndWeather: sc.timeAndLighting || `${script.genre} · узгоджена світлотінь`,
      });
    }
  }
  return list;
}

export function buildSharedProjectContext(params: {
  project: ProjectRecord;
  artifacts: ArtifactRecord[];
  mediaFiles?: MediaFileRecord[];
}): SharedProjectContext {
  const { project, artifacts } = params;
  const projectArtifacts = artifacts.filter((a) => a.projectId === project.id);

  const storyState = getPreferredPayload<ScriptArtifactPayload>(projectArtifacts, project, 'story_lab');
  const voiceState = getPreferredPayload<VoiceArtifactPayload>(projectArtifacts, project, 'voice_studio');
  const visualState = getPreferredPayload<VisualArtifactPayload>(projectArtifacts, project, 'visual_studio');
  const subtitleState = getPreferredPayload<SubtitleArtifactPayload>(projectArtifacts, project, 'subtitle_studio');
  const producerState = getPreferredPayload<ProducerArtifactPayload>(projectArtifacts, project, 'ai_producer');
  // Touch thumbnail/metadata artifacts so approved summary captures all 10 modules cleanly
  getPreferredPayload<ThumbnailArtifactPayload>(projectArtifacts, project, 'thumbnail_studio');
  getPreferredPayload<MetadataArtifactPayload>(projectArtifacts, project, 'metadata_studio');

  const script = storyState.payload;
  const voice = voiceState.payload;
  const visual = visualState.payload;
  const subtitles = project.stages.subtitle_studio?.status === 'Skipped' ? undefined : subtitleState.payload;
  const producer = producerState.payload;

  const characters = buildFallbackCharacterFromConcept(script);
  const locations = buildFallbackLocationsFromScenes(script);

  // Attach visual reference image IDs if Visual Studio already generated frames referencing characters/locations
  if (visual?.items?.length) {
    for (const char of characters) {
      if (!char.referenceImageFileId) {
        const refItem = visual.items.find(
          (it) =>
            it.mediaFileId &&
            ((it.referenceCharacterIds && it.referenceCharacterIds.includes(char.id)) ||
              (it.charactersNote && it.charactersNote.toLowerCase().includes(char.name.toLowerCase())))
        );
        if (refItem?.mediaFileId) {
          char.referenceImageFileId = refItem.mediaFileId;
          char.referenceSeed = refItem.consistencySeed || deterministicSeedForProject(project.id, refItem.sceneIndex);
        }
      }
    }
    for (const loc of locations) {
      if (!loc.referenceImageFileId) {
        const refItem = visual.items.find(
          (it) =>
            it.mediaFileId &&
            (it.referenceLocationId === loc.id ||
              (it.locationNote && it.locationNote.toLowerCase().includes(loc.name.toLowerCase())))
        );
        if (refItem?.mediaFileId) {
          loc.referenceImageFileId = refItem.mediaFileId;
        }
      }
    }
  }

  const genre = script?.genre || project.settings.defaultGenre || 'Містика';
  const atmosphere =
    script?.storyBible?.atmosphere ||
    script?.narrativeStyle ||
    `${genre} з акцентом на безперервну атмосферу`;

  const visualStyleBible: StyleConsistencyBible = {
    stylePrompt:
      visual?.styleBible?.trim() ||
      script?.storyBible?.visualStyle?.trim() ||
      'Кінематографічне 35mm світло, приглушені холодні тони, глибокі тіні, єдина візуальна атмосфера між сценами',
    atmosphere,
    lightingPalette:
      script?.storyBible?.lightingRules?.trim() ||
      'Узгоджена світлотінь і температура кольору між послідовними сценами',
    cameraRules:
      script?.storyBible?.cameraRules?.trim() ||
      'Цілісна кінематографічна композиція 35mm, без різких випадкових змін стилю',
    negativeRules: 'no watermarks, no random text overlays, no style drift, no unrelated background',
    aspectRatio: visual?.aspectRatio || project.settings.aspectRatio || '16:9',
    consistencyStrategy:
      'Спільна Style Bible + фіксовані описи персонажів/локацій + детермінований project seed + прив’язка referenceImageFileId де підтримується провайдером',
  };

  const scriptScenes = script?.scenes || [];
  let subtitleCursor = 0;
  const scenes: SceneIntelligenceUnit[] = scriptScenes.map((sc, idx) => {
    const prevScene = idx > 0 ? scriptScenes[idx - 1] : undefined;
    const nextScene = idx < scriptScenes.length - 1 ? scriptScenes[idx + 1] : undefined;

    const whoAppears =
      sc.characterIds && sc.characterIds.length > 0
        ? characters.filter((c) => sc.characterIds!.includes(c.id))
        : characters.filter((c) => {
            const hay = `${sc.title} ${sc.narration} ${sc.visualPrompt} ${sc.charactersSummary || ''}`.toLowerCase();
            return hay.includes(c.name.toLowerCase()) || characters.length === 1;
          });

    const whereItHappens =
      (sc.locationId ? locations.find((l) => l.id === sc.locationId) : undefined) ||
      locations.find((l) => {
        const hay = `${sc.title} ${sc.visualPrompt} ${sc.locationSummary || ''}`.toLowerCase();
        return hay.includes(l.name.toLowerCase());
      }) ||
      locations.find((l) => l.id === `loc_scene_${sc.index}`) ||
      null;

    const voiceSeg = voice?.segments?.find((s) => s.sceneId === sc.id || s.sceneIndex === sc.index);
    const visItem = visual?.items?.find((i) => i.sceneId === sc.id || i.sceneIndex === sc.index);
    const effectiveDur = voiceSeg?.durationSec || visItem?.durationSec || sc.estimatedDurationSec || 8;

    const sceneSubCount = subtitles?.enabled
      ? (subtitles.cues || []).filter(
          (c) => c.startSec >= subtitleCursor - 0.15 && c.startSec < subtitleCursor + effectiveDur + 0.15
        ).length
      : 0;
    subtitleCursor += effectiveDur;

    const timelineClipIds = (producer?.clips || [])
      .filter((c) => c.sceneIndex === sc.index || c.label.includes(`Сцена ${sc.index}`))
      .map((c) => c.id);

    const timeAndLighting =
      sc.timeAndLighting?.trim() ||
      whereItHappens?.lightingAndWeather ||
      visualStyleBible.lightingPalette;

    return {
      sceneId: sc.id,
      sceneIndex: sc.index,
      title: sc.title,
      previousSceneId: prevScene?.id,
      nextSceneId: nextScene?.id,
      whatHappens: sc.whatHappens?.trim() || sc.title,
      whoAppears,
      whereItHappens,
      timeAndLighting,
      whatViewerSees: visItem?.directorPrompt?.trim() || sc.visualPrompt || sc.title,
      whatViewerHears: sc.narration,
      audioCue: sc.audioCue,
      continuityFromPrev:
        sc.continuityFromPrev?.trim() ||
        (prevScene ? `Продовження після сцени #${prevScene.index} («${prevScene.title}»)` : 'Початковий гачок історії'),
      continuityToNext:
        sc.continuityToNext?.trim() ||
        (nextScene ? `Перехід до сцени #${nextScene.index} («${nextScene.title}»)` : 'Фінальна розв’язка історії'),
      estimatedDurationSec: sc.estimatedDurationSec,
      actualVoiceDurationSec: voiceSeg?.durationSec,
      voiceoverEnabled: sc.voiceoverEnabled !== false,
      linkedAssets: {
        voiceMediaFileId: voiceSeg?.mediaFileId,
        voiceMediaUrl: voiceSeg?.mediaUrl,
        voiceProviderUsed: voiceSeg?.providerUsed,
        visualMediaFileId: visItem?.mediaFileId,
        visualMediaUrl: visItem?.mediaUrl,
        visualSourceType: visItem?.sourceType,
        visualModelUsed: visItem?.modelUsed,
        consistencySupportLevel: visItem?.consistencySupportLevel,
        subtitleCuesCount: sceneSubCount,
        timelineClipIds,
      },
    };
  });

  const approvedArtifacts = (Object.keys(project.stages) as ModuleId[]).map((mId) => {
    const art = getPreferredArtifactRecord(projectArtifacts, mId);
    const stageState = project.stages[mId];
    return {
      moduleId: mId,
      artifactId: art?.artifactId || '',
      activeVersionId: art?.activeVersionId || '',
      approvedVersionId: stageState?.approvedVersionId || art?.approvedVersionId,
      status: stageState?.status || 'Not Started',
    };
  });

  const totalEstimatedDurationSec = scenes.reduce((sum, s) => sum + (s.estimatedDurationSec || 0), 0);
  const totalActualVoiceDurationSec = scenes.reduce(
    (sum, s) => sum + (s.actualVoiceDurationSec ?? (s.voiceoverEnabled ? s.estimatedDurationSec : 0)),
    0
  );

  return {
    schemaVersion: '1.0.0',
    projectId: project.id,
    projectTitle: project.title,
    generatedAt: new Date().toISOString(),
    sourceOfTruth: {
      storyLabApproved: storyState.approved,
      storyLabVersionId: storyState.versionId,
      voiceApproved: voiceState.approved,
      voiceVersionId: voiceState.versionId,
      visualApproved: visualState.approved,
      visualVersionId: visualState.versionId,
      subtitlesApproved: subtitleState.approved,
      subtitlesSkipped: project.stages.subtitle_studio?.status === 'Skipped',
      producerApproved: producerState.approved,
    },
    story: {
      idea: script?.idea || project.description || project.title,
      concept: script?.concept || project.description || '',
      genre,
      atmosphere,
      audience: script?.audience || 'Широка аудиторія YouTube',
      language: script?.language || project.settings.defaultLanguage || 'Українська',
      narrativeStyle: script?.narrativeStyle || 'Атмосферний оповідач',
      structureNotes: script?.structureNotes || '',
      targetDurationMin: script?.targetDurationMin || project.settings.targetDurationMin || 3,
    },
    characters,
    locations,
    visualStyleBible,
    scenes,
    approvedArtifacts,
    totalEstimatedDurationSec,
    totalActualVoiceDurationSec,
  };
}

export function composeSceneContextNotes(scene: ScriptScene, context?: SharedProjectContext): {
  directorPrompt: string;
  sceneGoal: string;
  charactersNote: string;
  locationNote: string;
  timeAndLightingNote: string;
  atmosphereNote: string;
  continuityNote: string;
  referenceCharacterIds: string[];
  referenceLocationId?: string;
  referenceImageFileId?: string;
  consistencySeed: number;
} {
  const unit = context?.scenes.find((s) => s.sceneId === scene.id || s.sceneIndex === scene.index);
  const chars = unit?.whoAppears || [];
  const loc = unit?.whereItHappens || null;

  const charactersNote =
    chars.length > 0
      ? chars
          .map((c) => `${c.name} (${c.visualDescription}; одяг/деталі: ${c.clothingAndFeatures})`)
          .join(' | ')
      : scene.charactersSummary || `Персонажі відповідно до концепції «${context?.story.concept.slice(0, 70) || scene.title}»`;

  const locationNote = loc
    ? `${loc.name}: ${loc.visualCharacteristics} (${loc.timeOfDay}, ${loc.lightingAndWeather})`
    : scene.locationSummary || scene.visualPrompt || scene.title;

  const timeAndLightingNote =
    unit?.timeAndLighting || scene.timeAndLighting || loc?.lightingAndWeather || context?.visualStyleBible.lightingPalette || '';

  const atmosphereNote = `${context?.story.genre || 'Story'} · ${context?.story.atmosphere || ''} · ${scene.audioCue || ''}`
    .replace(/\s+·\s+$/g, '')
    .trim();

  const continuityNote = unit
    ? `${unit.continuityFromPrev} → ${unit.continuityToNext}`
    : `${scene.continuityFromPrev || ''} ${scene.continuityToNext || ''}`.trim();

  const referenceImageFileId =
    chars.find((c) => c.referenceImageFileId)?.referenceImageFileId || loc?.referenceImageFileId;

  const stylePrefix = context?.visualStyleBible.stylePrompt ? `${context.visualStyleBible.stylePrompt}. ` : '';
  const sceneAction = scene.whatHappens || scene.visualPrompt || scene.title;

  const directorPrompt = [
    `${stylePrefix}Scene ${scene.index} (${scene.title}): ${sceneAction}`,
    `Visual cue: ${scene.visualPrompt || scene.title}`,
    chars.length > 0 ? `Characters: ${charactersNote}` : '',
    loc ? `Location: ${loc.name} — ${loc.visualCharacteristics}` : '',
    timeAndLightingNote ? `Time & lighting: ${timeAndLightingNote}` : '',
    context?.visualStyleBible.cameraRules ? `Camera: ${context.visualStyleBible.cameraRules}` : '',
  ]
    .filter(Boolean)
    .join('. ');

  const projectSeedBase = context ? deterministicSeedForProject(context.projectId, 0) : 420_000_000;
  // Share character/project seed base with slight per-scene offset to stabilize diffusion latent aesthetics
  const consistencySeed = projectSeedBase + scene.index;

  return {
    directorPrompt,
    sceneGoal: unit?.whatHappens || scene.whatHappens || scene.title,
    charactersNote,
    locationNote,
    timeAndLightingNote,
    atmosphereNote,
    continuityNote,
    referenceCharacterIds: chars.map((c) => c.id),
    referenceLocationId: loc?.id,
    referenceImageFileId,
    consistencySeed,
  };
}
