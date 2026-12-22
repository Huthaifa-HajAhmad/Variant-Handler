import React from 'react';
import { ParsedVariant, PlatformAdapter } from '../lib/parser';
import { GenomeBuild } from '../utils/genomeBuild';
import { ColorTheme } from '../lib/themes';
import { EnrichmentData } from '../lib/enrichment/types';
import HighlightedCoordinate from '../components/HighlightedCoordinate';
import ErrorBoundary from '../components/ErrorBoundary';
import { PlatformLink } from './hooks/usePlatformLinks';

// Code-split: the launchpad grid only loads when this tab opens
const PlatformLaunchpad = React.lazy(() => import('../components/PlatformLaunchpad'));

interface LaunchpadTabProps {
  activeInput: string;
  activeTheme: ColorTheme;
  parsed: ParsedVariant;
  genomeBuild: GenomeBuild;
  enrichment: EnrichmentData | null;
  platformUrls: PlatformLink[];
  handleLaunchPlatform: (platform: PlatformAdapter) => void;
  onEditInWorkbench: () => void;
  onFocusVariantInput: () => void;
  onOpenSettings: (tab?: 'general' | 'appearance' | 'shortcuts' | 'whatsnew') => void;
  onGenomeBuildChange: (build: GenomeBuild) => void;
  onToggleLiveEnrichment: (value: boolean) => void;
  liveEnrichmentEnabled: boolean;
}

export default function LaunchpadTab(props: LaunchpadTabProps) {
  const { activeInput, activeTheme, genomeBuild } = props;
  const isLight = activeTheme.isLight;
  return (
    <div className="space-y-3.5 animate-fade-in">
      {/* Active Variant Context Card */}
      <div className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 ${
        isLight
          ? 'bg-white border-slate-200/80 shadow-[0_2px_8px_rgba(0,0,0,0.03)]'
          : `${activeTheme.cardBg} ${activeTheme.border} shadow-[0_4px_12px_rgba(0,0,0,0.2)]`
      }`}>
        <div className="min-w-0 flex-grow">
          <span className="text-[9px] font-bold uppercase tracking-wider text-indigo-500 font-mono">
            ACTIVE VARIANT ({genomeBuild})
          </span>
          <div className="mt-1 truncate">
            <HighlightedCoordinate input={activeInput || 'No variant selected'} isLight={isLight} />
          </div>
        </div>
        <button
          type="button"
          onClick={props.onEditInWorkbench}
          className={`px-3 py-1 rounded-full text-[10px] font-bold shrink-0 transition-all cursor-pointer ${
            isLight
              ? 'bg-indigo-50 hover:bg-indigo-100 text-indigo-600 border border-indigo-100'
              : 'bg-indigo-950/60 hover:bg-indigo-900/60 text-indigo-300 border border-indigo-900/60'
          }`}
        >
          Edit in Workbench
        </button>
      </div>

      <ErrorBoundary>
        <React.Suspense fallback={<div className="p-6 text-center text-xs opacity-60">Loading Launchpad...</div>}>
          <PlatformLaunchpad
            platformUrls={props.platformUrls}
            handleLaunchPlatform={props.handleLaunchPlatform}
            activeTheme={activeTheme}
            parsed={props.parsed}
            genomeBuild={genomeBuild}
            onNavigateToWorkbench={props.onFocusVariantInput}
            onOpenSettings={props.onOpenSettings}
            onGenomeBuildChange={props.onGenomeBuildChange}
            onToggleLiveEnrichment={props.onToggleLiveEnrichment}
            liveEnrichmentEnabled={props.liveEnrichmentEnabled}
            enrichment={props.enrichment}
          />
        </React.Suspense>
      </ErrorBoundary>
    </div>
  );
}
