/**
 * Variant Handler — SidepanelView
 *
 * Root view container orchestrating sidepanel state sync, active browser tab messaging,
 * theme management, batch queue, history, and tabbed view navigation.
 */
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  parseVariant,
  PlatformAdapter,
  buildPlatformUrl,
  INITIAL_PLATFORMS,
  getMissingDataReason,
} from '../lib/parser';
import { GenomeBuild, DEFAULT_BUILD } from '../utils/genomeBuild';
import { BatchItem } from '../lib/types';
import { useTheme } from '../hooks/useTheme';
import { useBatchQueue } from '../hooks/useBatchQueue';
import { useHistory, HistoryCap } from '../hooks/useHistory';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { useVariantEnrichment, clearEnrichmentCache } from '../hooks/useVariantEnrichment';
import { clearProviderConfig } from '../lib/enrichment/providerConfig';
import { isSafeUrl } from '../utils/sanitize';
import { hostIs } from '../utils/hostMatch';
import { inferGeneLabel } from '../utils/variantUtils';
import { WHATS_NEW_STORAGE_KEY } from '../lib/version';
import Header from '../components/Header';
import VariantWorkbench from '../components/VariantWorkbench';
import BottomNavBar, { NavTabId } from '../components/BottomNavBar';
import HighlightedCoordinate from '../components/HighlightedCoordinate';
import ErrorBoundary from '../components/ErrorBoundary';

// Code-split secondary views & modal to keep initial sidepanel bundle light
const SettingsModal = React.lazy(() => import('../components/SettingsModal'));
const PlatformLaunchpad = React.lazy(() => import('../components/PlatformLaunchpad'));
const BatchQueuePanel = React.lazy(() => import('../components/BatchQueuePanel'));
const ToolsExportPanel = React.lazy(() => import('../components/ToolsExportPanel'));

import { useSidepanelStateSync } from './hooks/useSidepanelStateSync';
import { useActiveTabIntegration } from './hooks/useActiveTabIntegration';
import SidepanelAlertBanner from '../components/SidepanelAlertBanner';

const ENRICHMENT_ENABLED_KEY = 'variantstream_live_enrichment_enabled';
const GENOME_BUILD_KEY       = 'variantstream_genome_build';
const DEFAULT_BATCH: BatchItem[] = [];

export default function SidepanelView() {
  // ── Hooks ───────────────────────────────────────────────────────────────
  const { themeId, activeTheme, selectTheme, toggleTheme } = useTheme();
  const { batchQueue, addItem, addItems, removeItem, upsertItem, clearQueue }    = useBatchQueue(DEFAULT_BATCH);
  const { history, addToHistory, removeFromHistory, clearHistory, cap, setHistoryCap } = useHistory(DEFAULT_BATCH.map((b) => b.input));

  // ── Navigation & Local state ─────────────────────────────────────────────
  const [activeNavTab,   setActiveNavTab]   = useState<NavTabId>('workbench');
  const [activeInput,    setActiveInput]    = useState('');
  const [microNote,      setMicroNote]      = useState('');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [showWhatsNewBadge, setShowWhatsNewBadge] = useState(() => {
    return localStorage.getItem(WHATS_NEW_STORAGE_KEY) !== 'true';
  });
  const [settingsDefaultTab, setSettingsDefaultTab] = useState<'general' | 'appearance' | 'shortcuts' | 'whatsnew'>('general');
  const [copiedId,       setCopiedId]       = useState<string | null>(null);
  const [alertMsg,       setAlertMsg]       = useState('');
  const [alertVisible,   setAlertVisible]   = useState(false);
  const alertTimerRef      = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alertHideTimerRef  = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alertClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [activeSec3Tab,  setActiveSec3Tab]  = useState<'queue' | 'history'>('queue');

  // Genome build & settings toggles
  const [genomeBuild, setGenomeBuildState] = useState<GenomeBuild>(() => {
    const saved = localStorage.getItem(GENOME_BUILD_KEY);
    return (saved === 'GRCh37' ? 'GRCh37' : DEFAULT_BUILD);
  });

  const [liveEnrichmentEnabled, setLiveEnrichmentEnabledState] = useState<boolean>(() => {
    const saved = localStorage.getItem(ENRICHMENT_ENABLED_KEY);
    return saved === null ? true : saved === 'true';
  });

  const [clearOnCloseEnabled, setClearOnCloseEnabledState] = useState<boolean>(() => {
    return localStorage.getItem('variantstream_clear_on_close') === 'true';
  });

  const clearAlertMessage = useCallback(() => {
    setAlertVisible(false);
    if (alertClearTimerRef.current) clearTimeout(alertClearTimerRef.current);
    alertClearTimerRef.current = setTimeout(() => setAlertMsg(''), 300);
  }, []);

  const triggerAlert = useCallback((msg: string, durationMs?: number) => {
    if (alertTimerRef.current) clearTimeout(alertTimerRef.current);
    if (alertHideTimerRef.current) clearTimeout(alertHideTimerRef.current);
    if (alertClearTimerRef.current) clearTimeout(alertClearTimerRef.current);

    setAlertMsg(msg);
    setAlertVisible(true);

    const isActionable = msg.includes('mismatch') || msg.includes('Did you mean:');
    const duration = durationMs ?? (isActionable ? 30000 : 3000);

    alertTimerRef.current = setTimeout(() => {
      setAlertVisible(false);
      alertHideTimerRef.current = setTimeout(() => {
        setAlertMsg('');
      }, 300);
    }, duration);
  }, []);

  const handleSettingsClick = useCallback((tab: 'general' | 'appearance' | 'shortcuts' | 'whatsnew' = 'general') => {
    setSettingsDefaultTab(tab);
    setIsSettingsOpen(true);
  }, []);

  const handleWhatsNewClick = useCallback(() => {
    localStorage.setItem(WHATS_NEW_STORAGE_KEY, 'true');
    setShowWhatsNewBadge(false);
    handleSettingsClick('whatsnew');
  }, [handleSettingsClick]);

  const onGenomeBuildChange = useCallback((build: GenomeBuild) => {
    setGenomeBuildState(build);
    localStorage.setItem(GENOME_BUILD_KEY, build);
  }, []);

  const onToggleLiveEnrichment = useCallback((value: boolean) => {
    setLiveEnrichmentEnabledState(value);
    localStorage.setItem(ENRICHMENT_ENABLED_KEY, String(value));
  }, []);

  const onToggleClearOnClose = useCallback((value: boolean) => {
    setClearOnCloseEnabledState(value);
    localStorage.setItem('variantstream_clear_on_close', String(value));
  }, []);

  const onClearAllData = useCallback(() => {
    clearQueue();
    clearHistory();
    clearProviderConfig();
    void clearEnrichmentCache();
    triggerAlert('All stored data cleared.');
  }, [clearQueue, clearHistory, triggerAlert]);

  // Derived / memoized
  const parsed = useMemo(() => parseVariant(activeInput), [activeInput]);

  useEffect(() => {
    if (parsed.genomeBuild && parsed.genomeBuild !== genomeBuild) {
      setGenomeBuildState(parsed.genomeBuild);
    }
  }, [parsed.genomeBuild]); // eslint-disable-line react-hooks/exhaustive-deps

  const { enrichment, isLoading: enrichmentLoading, progress: enrichmentProgress, error: enrichmentError, refetch: refetchEnrichment, lookupInstantly } =
    useVariantEnrichment(parsed, liveEnrichmentEnabled, genomeBuild);

  // Custom sidepanel hooks
  const { isStorageLoaded } = useSidepanelStateSync({
    activeInput,
    setActiveInput,
    parsed,
    enrichment,
    liveEnrichmentEnabled,
    genomeBuild,
    batchQueue,
    upsertItem,
  });

  const { activeTabUrl, handleAutofillVariant, handleAutofillGene, handleHighlightInTab } = useActiveTabIntegration({
    parsed,
    activeInput,
    enrichment,
    triggerAlert,
    genomeBuild,
  });

  // Keyboard shortcuts (Alt+V, Alt+1..4, Alt+S, Esc)
  const navTabsOrder: NavTabId[] = ['workbench', 'launchpad', 'worklist', 'tools'];
  useKeyboardShortcuts({
    onToggleSettings: () => setIsSettingsOpen((prev) => !prev),
    onFocusInput: () => {
      setActiveNavTab('workbench');
      setTimeout(() => document.getElementById('variant-input')?.focus(), 50);
    },
    onSwitchTab: (idx) => {
      if (navTabsOrder[idx]) {
        setActiveNavTab(navTabsOrder[idx]);
      }
    },
    onCloseModals: () => {
      setIsSettingsOpen(false);
    },
  });

  // History sync (useHistory already debounces at 600 ms)
  useEffect(() => {
    const trimmed = activeInput.trim();
    if (!trimmed || !parsed.isValid) return;
    addToHistory(trimmed, parsed.isValid);
  }, [activeInput, parsed.isValid, addToHistory]);

  const parsedHistoryItems = useMemo(
    () => history.map((input) => ({ input, parsed: parseVariant(input) })),
    [history]
  );

  const platformUrls = useMemo(() => {
    return INITIAL_PLATFORMS.map((platform) => {
      const url = buildPlatformUrl(parsed, platform, genomeBuild, enrichment);
      let reason = url ? null : getMissingDataReason(parsed, platform, enrichment);
      // A builder can still decline (e.g. Open Targets is GRCh38-only for
      // coordinates). Derive a reason so the UI can explain and offer actions.
      if (!url && !reason) {
        const effectiveBuild = parsed.genomeBuild ?? genomeBuild;
        reason =
          platform.id === 'opentargets' && effectiveBuild === 'GRCh37'
            ? 'GRCh38 required for Open Targets coordinate search'
            : platform.id === 'allofus' && effectiveBuild === 'GRCh37'
            ? 'GRCh38 coordinates, rsID, or gene symbol required for All of Us'
            : platform.id === 'dbnsfp'
            ? effectiveBuild === 'GRCh37'
              ? 'GRCh38 single-nucleotide variant required for dbNSFP'
              : 'Single-nucleotide variant (1-bp SNV) required for dbNSFP'
            : `Missing data for ${platform.name}`;
      }
      return { platform, url, reason };
    });
  }, [parsed, genomeBuild, enrichment]);

  const handleLaunchPlatform = useCallback(
    (platform: PlatformAdapter) => {
      const item = platformUrls.find((p) => p.platform.id === platform.id);
      if (!item || !item.url) return;

      if (!isSafeUrl(item.url)) {
        triggerAlert('Blocked unsafe URL scheme.');
        return;
      }
      // Defence in depth: a builder must stay on its platform's own host.
      try {
        if (!hostIs(new URL(item.url).hostname, platform.domain)) {
          triggerAlert('Blocked unexpected destination host.');
          return;
        }
      } catch {
        triggerAlert('Blocked malformed URL.');
        return;
      }

      if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
        // ClinVar's clear-filters handoff is only honoured for extension-opened
        // navigations; register a nonce + normalised target in session storage
        // and await confirmation before opening the tab to eliminate registration races.
        if (item.url.includes('vh_clear_filters')) {
          try {
            const nonce =
              typeof globalThis.crypto?.randomUUID === 'function'
                ? globalThis.crypto.randomUUID()
                : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
            const launchTarget = new URL(item.url);
            launchTarget.searchParams.set('vh_clear_filters', nonce);
            const cleanTarget = new URL(item.url);
            cleanTarget.searchParams.delete('vh_clear_filters');

            if (chrome.runtime && chrome.runtime.sendMessage) {
              chrome.runtime.sendMessage(
                { type: 'REGISTER_PENDING_NAV', url: cleanTarget.href, token: `nonce:${nonce}` },
                () => {
                  void chrome.runtime?.lastError;
                  chrome.tabs.create({ url: launchTarget.href });
                },
              );
              return;
            }
          } catch { /* malformed URL already rejected above */ }
        }
        chrome.tabs.create({ url: item.url });
      } else {
        window.open(item.url, '_blank', 'noopener,noreferrer');
      }
    },
    [platformUrls, triggerAlert]
  );

  const handleSaveMicroNote = (note: string) => {
    setMicroNote(note);
    if (!activeInput.trim()) return;
    upsertItem(activeInput, { note, gene: inferGeneLabel(activeInput, parsed) });
  };

  const handleExportTSV = useCallback(async () => {
    const { exportTSV } = await import('../utils/exporters');
    exportTSV(batchQueue, history, triggerAlert);
  }, [batchQueue, history, triggerAlert]);

  const handleExportExcel = useCallback(async () => {
    const { exportExcel } = await import('../utils/exporters');
    exportExcel(batchQueue, history, triggerAlert);
  }, [batchQueue, history, triggerAlert]);

  const handleExportPPT = useCallback(async () => {
    const { exportPPT } = await import('../utils/exporters');
    exportPPT(batchQueue, history, triggerAlert);
  }, [batchQueue, history, triggerAlert]);

  const handleInstantLookup = useCallback(
    (text: string) => {
      if (!liveEnrichmentEnabled) return;
      if (lookupInstantly) {
        const nextParsed = parseVariant(text);
        const effectiveBuild = nextParsed.genomeBuild ?? genomeBuild;
        if (nextParsed.genomeBuild && nextParsed.genomeBuild !== genomeBuild) {
          onGenomeBuildChange(nextParsed.genomeBuild);
        }
        lookupInstantly(nextParsed, effectiveBuild);
      }
    },
    [liveEnrichmentEnabled, lookupInstantly, genomeBuild, onGenomeBuildChange]
  );

  const handleCopyValue = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      triggerAlert('Copy failed — clipboard access denied.');
    }
  };

  const handleRemoveQueueItem = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    removeItem(id);
    triggerAlert('Variant removed from queue.');
  };

  if (!isStorageLoaded) {
    return (
      <div className={`w-full h-screen ${activeTheme.primaryBg} flex items-center justify-center`}>
        <svg className="h-8 w-8 text-indigo-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
          <g>
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
            <animateTransform
              attributeName="transform"
              type="rotate"
              from="0 12 12"
              to="360 12 12"
              dur="1s"
              repeatCount="indefinite"
            />
          </g>
        </svg>
      </div>
    );
  }

  const isLight = activeTheme.isLight;

  return (
    <div
      id="sidepanel-viewport"
      className={`w-full h-screen ${activeTheme.primaryBg} flex flex-col relative overflow-hidden transition-all duration-300`}
    >
      {/* Header */}
      <Header
        activeTheme={activeTheme}
        onSettingsClick={() => handleSettingsClick('general')}
        onThemeToggle={toggleTheme}
        showWhatsNewBadge={showWhatsNewBadge}
        onWhatsNewClick={handleWhatsNewClick}
      />

      {/* Main View Area */}
      <main className="flex-grow flex flex-col overflow-y-auto p-3.5 gap-3">
        {/* Notice banner — non-workbench tabs keep it at the top; the workbench
            renders it in the free space below the Active Tab Automation card. */}
        {activeNavTab !== 'workbench' && (
          <SidepanelAlertBanner
            alertMsg={alertMsg}
            alertVisible={alertVisible}
            isLight={isLight}
            onDismiss={clearAlertMessage}
            onSelectSuggestion={(sug) => {
              setActiveInput(sug);
              handleInstantLookup(sug);
              clearAlertMessage();
            }}
            onGenomeBuildChange={onGenomeBuildChange}
            triggerAlert={triggerAlert}
          />
        )}

        {/* TAB 1: WORKBENCH */}
        {activeNavTab === 'workbench' && (
          <VariantWorkbench
            activeInput={activeInput}
            setActiveInput={setActiveInput}
            parsed={parsed}
            handleCopyValue={handleCopyValue}
            copiedId={copiedId}
            activeTheme={activeTheme}
            triggerAlert={triggerAlert}
            genomeBuild={genomeBuild}
            onGenomeBuildChange={onGenomeBuildChange}
            enrichment={enrichment}
            enrichmentLoading={enrichmentLoading}
            enrichmentProgress={enrichmentProgress}
            enrichmentError={enrichmentError}
            liveEnrichmentEnabled={liveEnrichmentEnabled}
            onRefreshEnrichment={refetchEnrichment}
            onAutofillVariant={handleAutofillVariant}
            onAutofillGene={handleAutofillGene}
            onHighlightInTab={handleHighlightInTab}
            activeTabUrl={activeTabUrl}
            onInstantLookup={handleInstantLookup}
            alertMsg={alertMsg}
            alertVisible={alertVisible}
            onDismissAlert={clearAlertMessage}
            onSelectSuggestion={(sug) => {
              setActiveInput(sug);
              handleInstantLookup(sug);
              clearAlertMessage();
            }}
          />
        )}

        {/* TAB 2: LAUNCHPAD */}
        {activeNavTab === 'launchpad' && (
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
                onClick={() => setActiveNavTab('workbench')}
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
                  platformUrls={platformUrls}
                  handleLaunchPlatform={handleLaunchPlatform}
                  activeTheme={activeTheme}
                  parsed={parsed}
                  genomeBuild={genomeBuild}
                  onNavigateToWorkbench={() => {
                    setActiveNavTab('workbench');
                    setTimeout(() => document.getElementById('variant-input')?.focus(), 50);
                  }}
                  onOpenSettings={handleSettingsClick}
                  onGenomeBuildChange={onGenomeBuildChange}
                  onToggleLiveEnrichment={onToggleLiveEnrichment}
                  liveEnrichmentEnabled={liveEnrichmentEnabled}
                  enrichment={enrichment}
                />
              </React.Suspense>
            </ErrorBoundary>
          </div>
        )}

        {/* TAB 3: WORKLIST */}
        {activeNavTab === 'worklist' && (
          <div className="animate-fade-in">
            <ErrorBoundary>
              <React.Suspense fallback={<div className="p-6 text-center text-xs opacity-60">Loading Worklist...</div>}>
                <BatchQueuePanel
                  batchQueue={batchQueue}
                  history={history}
                  activeInput={activeInput}
                  setActiveInput={(val) => {
                    setActiveInput(val);
                    handleInstantLookup(val);
                    setActiveNavTab('workbench');
                  }}
                  removeFromHistory={removeFromHistory}
                  handleRemoveQueueItem={handleRemoveQueueItem}
                  parsedHistoryItems={parsedHistoryItems}
                  activeSec3Tab={activeSec3Tab}
                  setActiveSec3Tab={setActiveSec3Tab}
                  activeTheme={activeTheme}
                  onExportTSV={handleExportTSV}
                  onExportExcel={handleExportExcel}
                  onExportPPT={handleExportPPT}
                  triggerAlert={triggerAlert}
                  addItem={addItem}
                  addItems={addItems}
                  clearQueue={clearQueue}
                  clearHistory={clearHistory}
                />
              </React.Suspense>
            </ErrorBoundary>
          </div>
        )}

        {/* TAB 4: EXPORT */}
        {activeNavTab === 'tools' && (
          <ErrorBoundary>
            <React.Suspense fallback={<div className="p-6 text-center text-xs opacity-60">Loading Tools...</div>}>
              <ToolsExportPanel
                activeTheme={activeTheme}
                batchQueue={batchQueue}
                history={history}
                onExportTSV={handleExportTSV}
                onExportExcel={handleExportExcel}
                onExportPPT={handleExportPPT}
                triggerAlert={triggerAlert}
              />
            </React.Suspense>
          </ErrorBoundary>
        )}
      </main>

      {/* Fixed Bottom Navigation Bar */}
      <BottomNavBar
        activeTab={activeNavTab}
        onSelectTab={setActiveNavTab}
        activeTheme={activeTheme}
        queueCount={batchQueue.length}
      />

      {/* Settings Modal */}
      {isSettingsOpen && (
        <ErrorBoundary>
          <React.Suspense fallback={null}>
            <SettingsModal
              activeTheme={activeTheme}
              themeId={themeId}
              onSelectTheme={selectTheme}
              onClose={() => setIsSettingsOpen(false)}
              liveEnrichmentEnabled={liveEnrichmentEnabled}
              onToggleLiveEnrichment={onToggleLiveEnrichment}
              clearOnCloseEnabled={clearOnCloseEnabled}
              onToggleClearOnClose={onToggleClearOnClose}
              onClearAllData={onClearAllData}
              historyCap={cap as HistoryCap}
              onSetHistoryCap={setHistoryCap}
              triggerAlert={triggerAlert}
              initialTab={settingsDefaultTab}
            />
          </React.Suspense>
        </ErrorBoundary>
      )}
    </div>
  );
}
