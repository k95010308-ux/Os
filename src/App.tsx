import React, { useState } from 'react';
import {
  Activity,
  Cpu,
  Film,
  FolderKanban,
  LayoutDashboard,
  Library,
  Menu,
  Settings,
  X,
} from 'lucide-react';
import { AppSection, CreatorProvider, useCreator } from './context/CreatorContext';
import { DashboardView } from './components/DashboardView';
import { PipelineWorkspace } from './components/PipelineWorkspace';
import { LibraryView } from './components/LibraryView';
import { ProvidersView } from './components/ProvidersView';
import { SystemAuditView } from './components/SystemAuditView';
import { SettingsView } from './components/SettingsView';

const CreatorOsShell: React.FC = () => {
  const {
    loading,
    data,
    section,
    setSection,
    activeProject,
    toasts,
    dismissToast,
    t,
  } = useCreator();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const navItems: Array<{ id: AppSection; label: string; icon: React.ReactNode }> = [
    { id: 'dashboard', label: t('nav_dashboard'), icon: <LayoutDashboard className="w-4 h-4" /> },
    { id: 'workspace', label: t('nav_workspace'), icon: <Film className="w-4 h-4" /> },
    { id: 'library', label: t('nav_library'), icon: <Library className="w-4 h-4" /> },
    { id: 'providers', label: t('nav_providers'), icon: <Cpu className="w-4 h-4" /> },
    { id: 'infrastructure', label: t('nav_infrastructure'), icon: <Activity className="w-4 h-4" /> },
    { id: 'settings', label: t('nav_settings'), icon: <Settings className="w-4 h-4" /> },
  ];

  const renderSection = () => {
    if (loading && !data) {
      return (
        <div className="p-12 text-center text-sm text-slate-500">
          {t('loading_infra')}
        </div>
      );
    }
    switch (section) {
      case 'dashboard':
        return <DashboardView />;
      case 'workspace':
        return <PipelineWorkspace />;
      case 'library':
        return <LibraryView />;
      case 'providers':
        return <ProvidersView />;
      case 'infrastructure':
        return <SystemAuditView />;
      case 'settings':
        return <SettingsView />;
    }
  };

  return (
    <div className="min-h-screen flex bg-[#F6F7F9] text-slate-900">
      {/* Desktop Sidebar (256px) */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col bg-white border-r border-slate-200 shrink-0">
        <div className="h-14 px-5 border-b border-slate-200 flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-md bg-[#C81E1E] text-white flex items-center justify-center font-display font-extrabold text-sm">
            C
          </div>
          <span className="font-display font-bold text-base tracking-tight text-slate-900 whitespace-nowrap">
            {t('brand')}
          </span>
        </div>

        <nav aria-label="Основна навігація" className="flex-1 p-3 space-y-1">
          {navItems.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {activeProject && (
          <div className="p-4 border-t border-slate-200 text-xs space-y-1">
            <div className="text-slate-400">{t('active_project_label')}</div>
            <div className="font-semibold text-slate-900 truncate flex items-center gap-1.5">
              <FolderKanban className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span className="truncate">{activeProject.title}</span>
            </div>
            <div className="text-slate-500">
              {activeProject.settings.defaultGenre} · {activeProject.settings.aspectRatio}
            </div>
          </div>
        )}
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileNavOpen(false)} />
          <div className="relative w-64 bg-white h-full border-r border-slate-200 p-4 flex flex-col">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200">
              <span className="font-display font-bold text-base">{t('brand')}</span>
              <button
                type="button"
                aria-label="Закрити меню"
                onClick={() => setMobileNavOpen(false)}
                className="p-1 text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="mt-4 space-y-1">
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSection(item.id);
                    setMobileNavOpen(false);
                  }}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium cursor-pointer ${
                    section === item.id ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Clean Contextual Top Header */}
        <header className="h-14 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              aria-label="Відкрити навігацію"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 -ml-1 text-slate-600 hover:text-slate-900"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-xs sm:text-sm text-slate-500 truncate flex items-center gap-2">
              <span className="font-medium text-slate-900 whitespace-nowrap">
                {navItems.find((i) => i.id === section)?.label}
              </span>
              {activeProject && section === 'workspace' && (
                <>
                  <span aria-hidden="true">/</span>
                  <span className="truncate text-slate-700 font-medium">{activeProject.title}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {section !== 'workspace' && activeProject && (
              <button
                type="button"
                onClick={() => setSection('workspace')}
                className="px-3.5 py-1.5 text-xs font-semibold text-white bg-[#C81E1E] rounded-lg hover:bg-[#991B1B] whitespace-nowrap cursor-pointer"
              >
                {t('go_to_workspace')}
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">{renderSection()}</main>
      </div>

      {/* Toast Notifications */}
      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 space-y-2 max-w-xs w-full px-4 sm:px-0 pointer-events-none">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              role="status"
              className={`pointer-events-auto px-3.5 py-2.5 rounded-lg border shadow-md text-xs flex items-center justify-between gap-2.5 ${
                toast.kind === 'error'
                  ? 'bg-red-50 border-red-200 text-red-900'
                  : toast.kind === 'success'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-white border-slate-200 text-slate-800'
              }`}
            >
              <span>{toast.message}</span>
              <button
                type="button"
                aria-label="Закрити сповіщення"
                onClick={() => dismissToast(toast.id)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default function App() {
  return (
    <CreatorProvider>
      <CreatorOsShell />
    </CreatorProvider>
  );
}
