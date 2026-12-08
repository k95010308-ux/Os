import React from 'react';
import { useCreator } from '../context/CreatorContext';
import { PIPELINE_ORDER } from '../shared/workflowLogic';
import { StatusLabel } from './common/ModuleChrome';
import { StoryLabModule } from './modules/StoryLabModule';
import { VoiceStudioModule } from './modules/VoiceStudioModule';
import { VisualStudioModule } from './modules/VisualStudioModule';
import { SubtitleStudioModule } from './modules/SubtitleStudioModule';
import { AiProducerModule } from './modules/AiProducerModule';
import { ThumbnailStudioModule } from './modules/ThumbnailStudioModule';
import { MetadataStudioModule } from './modules/MetadataStudioModule';
import { YouTubeAuditorModule } from './modules/YouTubeAuditorModule';
import { YouTubePublisherModule } from './modules/YouTubePublisherModule';
import { ChannelAnalyticsModule } from './modules/ChannelAnalyticsModule';

export const PipelineWorkspace: React.FC = () => {
  const { data, activeProject, activeModuleId, setActiveModuleId, setSection, t } = useCreator();

  if (!data) return null;
  if (!activeProject) {
    return (
      <div className="max-w-3xl mx-auto px-6 py-16 text-center">
        <p className="text-sm text-slate-600">{t('no_project_selected')}</p>
        <button
          type="button"
          onClick={() => setSection('dashboard')}
          className="mt-4 px-4 py-2 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg cursor-pointer"
        >
          {t('return_dashboard')}
        </button>
      </div>
    );
  }

  const renderModule = () => {
    switch (activeModuleId) {
      case 'story_lab':
        return <StoryLabModule project={activeProject} />;
      case 'voice_studio':
        return <VoiceStudioModule project={activeProject} />;
      case 'visual_studio':
        return <VisualStudioModule project={activeProject} />;
      case 'subtitle_studio':
        return <SubtitleStudioModule project={activeProject} />;
      case 'ai_producer':
        return <AiProducerModule project={activeProject} />;
      case 'thumbnail_studio':
        return <ThumbnailStudioModule project={activeProject} />;
      case 'metadata_studio':
        return <MetadataStudioModule project={activeProject} />;
      case 'youtube_auditor':
        return <YouTubeAuditorModule project={activeProject} />;
      case 'youtube_publisher':
        return <YouTubePublisherModule project={activeProject} />;
      case 'channel_analytics':
        return <ChannelAnalyticsModule project={activeProject} />;
    }
  };

  return (
    <div className="flex flex-col min-h-full">
      {/* 10-Stage Horizontal Workflow Rail */}
      <div className="bg-white border-b border-slate-200 px-4 py-2.5 overflow-x-auto">
        <nav aria-label="Виробничі етапи Workflow" className="flex items-center gap-1.5 min-w-max">
          {PIPELINE_ORDER.map((id) => {
            const contract = data.contracts[id];
            const stage = activeProject.stages[id];
            const isActive = id === activeModuleId;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveModuleId(id)}
                className={`px-3 py-2 rounded-lg border text-left transition-colors cursor-pointer whitespace-nowrap ${
                  isActive
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                }`}
              >
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <span className={`tabular-nums ${isActive ? 'text-slate-300' : 'text-slate-400'}`}>
                    {String(contract.order).padStart(2, '0')}
                  </span>
                  <span>{contract.name}</span>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                  {isActive ? (
                    <span className="text-slate-200">{stage?.status}</span>
                  ) : (
                    <StatusLabel status={stage?.status ?? 'Not Started'} />
                  )}
                  <span className={`uppercase font-mono text-[10px] ${isActive ? 'text-slate-300' : 'text-slate-400'}`}>
                    {stage?.mode}
                  </span>
                </div>
              </button>
            );
          })}
        </nav>
      </div>

      {/* Active Studio Module Surface */}
      <div className="flex-1">{renderModule()}</div>
    </div>
  );
};
