/**
 * Variant Handler — SidepanelView
 *
 * Root view: wires the side panel's hooks (preferences, worklist, history,
 * enrichment, active-tab messaging) to the four tab views.
 */
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { parseVariant } from '../lib/parser';
import { BatchItem } from '../lib/types';
import { useTheme } from '../hooks/useTheme';
import { useBatchQueue } from '../hooks/useBatchQueue';
import { useHistory, HistoryCap } from '../hooks/useHistory';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { useVariantEnrichment } from '../hooks/useVariantEnrichment';
import Header from '../components/Header';
import VariantWorkbench from '../components/VariantWorkbench';
import BottomNavBar, { NavTabId } from '../components/BottomNavBar';
import ErrorBoundary from '../components/ErrorBoundary';
import SidepanelAlertBanner from '../components/SidepanelAlertBanner';
import LaunchpadTab from './LaunchpadTab';
import LoadingScreen from './LoadingScreen';
import { WorklistTab, ToolsTab } from './SecondaryTabs';
import { useCopyFeedback } from './hooks/useCopyFeedback';
import { useSidepanelStateSync } from './hooks/useSidepanelStateSync';
import { useActiveTabIntegration } from './hooks/useActiveTabIntegration';
import { useAlert } from './hooks/useAlert';
import { useSidepanelPreferences, clearAllSavedData } from './hooks/useSidepanelPreferences';
import { usePlatformLinks } from './hooks/usePlatformLinks';

// Code-split the settings modal to keep the initial side panel bundle light
const SettingsModal = React.lazy(() => import('../components/SettingsModal'));

type SettingsTab = 'general' | 'appearance' | 'shortcuts' | 'whatsnew';
type ExportKind = 'exportTSV' | 'exportExcel' | 'exportPPT';

const DEFAULT_BATCH: BatchItem[] = [];
const NAV_TABS_ORDER: NavTabId[] = ['workbench', 'launchpad', 'worklist', 'tools'];

export default function SidepanelView() {
  const { themeId, activeTheme, selectTheme, toggleTheme } = useTheme();
  const { batchQueue, addItem, addItems, removeItem, upsertItem, clearQueue } = useBatchQueue(DEFAULT_BATCH);
  const { history, addToHistory, removeFromHistory, clearHistory, cap, setHistoryCap } = useHistory(DEFAULT_BATCH.map((b) => b.input));
  const prefs = useSidepanelPreferences();
  const { genomeBuild, onGenomeBuildChange, setGenomeBuildForSession, liveEnrichmentEnabled, markWhatsNewSeen } = prefs;
  const { alertMsg, alertVisible, triggerAlert, clearAlertMessage } = useAlert();

  const [activeNavTab, setActiveNavTab] = useState<NavTabId>('workbench');
  const [activeInput, setActiveInput] = useState('');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsDefaultTab, setSettingsDefaultTab] = useState<SettingsTab>('general');
  const [activeSec3Tab, setActiveSec3Tab] = useState<'queue' | 'history'>('queue');

  const handleSettingsClick = useCallback((tab: SettingsTab = 'general') => {
    setSettingsDefaultTab(tab);
    setIsSettingsOpen(true);
  }, []);

  const handleWhatsNewClick = useCallback(() => {
    markWhatsNewSeen();
    handleSettingsClick('whatsnew');
  }, [markWhatsNewSeen, handleSettingsClick]);

  const onClearAllData = useCallback(() => {
    void clearAllSavedData({ clearQueue, clearHistory }).then(() => triggerAlert('All stored data cleared.'));
  }, [clearQueue, clearHistory, triggerAlert]);

  const parsed = useMemo(() => parseVariant(activeInput), [activeInput]);

  // A build named in the input applies for this session, re-checked on every new
  // input; genomeBuild is left out so a manual switch on the same input stays.
  useEffect(() => {
    if (parsed.genomeBuild && parsed.genomeBuild !== genomeBuild) {
      setGenomeBuildForSession(parsed.genomeBuild);
    }
  }, [parsed]); // eslint-disable-line react-hooks/exhaustive-deps

  const { enrichment, isLoading: enrichmentLoading, progress: enrichmentProgress, error: enrichmentError, refetch: refetchEnrichment, lookupInstantly } =
    useVariantEnrichment(parsed, liveEnrichmentEnabled, genomeBuild);

  const { isStorageLoaded } = useSidepanelStateSync({ activeInput, setActiveInput, enrichment, batchQueue, upsertItem });

  const { activeTabUrl, handleAutofillVariant, handleAutofillGene, handleHighlightInTab } = useActiveTabIntegration({
    parsed,
    activeInput,
    enrichment,
    triggerAlert,
    genomeBuild,
  });

  const focusVariantInput = useCallback(() => {
    setActiveNavTab('workbench');
    setTimeout(() => document.getElementById('variant-input')?.focus(), 50);
  }, []);

  // Keyboard shortcuts (Alt+F/N, Alt+1..4, Alt+S, Esc)
  useKeyboardShortcuts({
    onToggleSettings: () => setIsSettingsOpen((prev) => !prev),
    onFocusInput: focusVariantInput,
    onSwitchTab: (idx) => {
      if (NAV_TABS_ORDER[idx]) setActiveNavTab(NAV_TABS_ORDER[idx]);
    },
    onCloseModals: () => setIsSettingsOpen(false),
  });

  // History sync (useHistory already debounces at 600 ms)
  useEffect(() => {
    const trimmed = activeInput.trim();
    if (!trimmed || !parsed.isValid) return;
    addToHistory(trimmed, parsed.isValid);
  }, [activeInput, parsed.isValid, addToHistory]);

  const parsedHistoryItems = useMemo(
    () => history.map((input) => ({ input, parsed: parseVariant(input) })),
    [history],
  );

  const { platformUrls, handleLaunchPlatform } = usePlatformLinks(parsed, genomeBuild, enrichment, triggerAlert);

  const runExport = useCallback(
    async (kind: ExportKind) => {
      const exporters = await import('../utils/exporters');
      exporters[kind](batchQueue, history, triggerAlert);
    },
    [batchQueue, history, triggerAlert],
  );
  const exportHandlers = {
    onExportTSV: () => runExport('exportTSV'),
    onExportExcel: () => runExport('exportExcel'),
    onExportPPT: () => runExport('exportPPT'),
  };

  const handleInstantLookup = useCallback(
    (text: string) => {
      if (!liveEnrichmentEnabled) return;
      const nextParsed = parseVariant(text);
      // A build named in the input applies to this session only, like typed input.
      if (nextParsed.genomeBuild && nextParsed.genomeBuild !== genomeBuild) {
        setGenomeBuildForSession(nextParsed.genomeBuild);
      }
      lookupInstantly(nextParsed, nextParsed.genomeBuild ?? genomeBuild);
    },
    [liveEnrichmentEnabled, lookupInstantly, genomeBuild, setGenomeBuildForSession],
  );

  const handleSelectSuggestion = (suggestion: string) => {
    setActiveInput(suggestion);
    handleInstantLookup(suggestion);
    clearAlertMessage();
  };

  const { copiedId, handleCopyValue } = useCopyFeedback(triggerAlert);

  const handleRemoveQueueItem = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    removeItem(id);
    triggerAlert('Variant removed from queue.');
  };

  if (!isStorageLoaded) return <LoadingScreen background={activeTheme.primaryBg} />;

  return (
    <div
      id="sidepanel-viewport"
      className={`w-full h-screen ${activeTheme.primaryBg} flex flex-col relative overflow-hidden transition-all duration-300`}
    >
      <Header
        activeTheme={activeTheme}
        onSettingsClick={() => handleSettingsClick('general')}
        onThemeToggle={toggleTheme}
        showWhatsNewBadge={prefs.showWhatsNewBadge}
        onWhatsNewClick={handleWhatsNewClick}
      />

      <main className="flex-grow flex flex-col overflow-y-auto p-3.5 gap-3">
        {/* Notice banner — non-workbench tabs keep it at the top; the workbench
            renders it in the free space below the Active Tab Automation card. */}
        {activeNavTab !== 'workbench' && (
          <SidepanelAlertBanner
            alertMsg={alertMsg}
            alertVisible={alertVisible}
            isLight={activeTheme.isLight}
            onDismiss={clearAlertMessage}
            onSelectSuggestion={handleSelectSuggestion}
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
            onSelectSuggestion={handleSelectSuggestion}
          />
        )}

        {/* TAB 2: LAUNCHPAD */}
        {activeNavTab === 'launchpad' && (
          <LaunchpadTab
            activeInput={activeInput}
            activeTheme={activeTheme}
            parsed={parsed}
            genomeBuild={genomeBuild}
            enrichment={enrichment}
            platformUrls={platformUrls}
            handleLaunchPlatform={handleLaunchPlatform}
            onEditInWorkbench={() => setActiveNavTab('workbench')}
            onFocusVariantInput={focusVariantInput}
            onOpenSettings={handleSettingsClick}
            onGenomeBuildChange={onGenomeBuildChange}
            onToggleLiveEnrichment={prefs.onToggleLiveEnrichment}
            liveEnrichmentEnabled={liveEnrichmentEnabled}
          />
        )}

        {/* TAB 3: WORKLIST */}
        {activeNavTab === 'worklist' && (
          <WorklistTab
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
            {...exportHandlers}
            triggerAlert={triggerAlert}
            addItem={addItem}
            addItems={addItems}
            clearQueue={clearQueue}
            clearHistory={clearHistory}
          />
        )}

        {/* TAB 4: EXPORT */}
        {activeNavTab === 'tools' && (
          <ToolsTab activeTheme={activeTheme} batchQueue={batchQueue} history={history} {...exportHandlers} triggerAlert={triggerAlert} />
        )}
      </main>

      <BottomNavBar
        activeTab={activeNavTab}
        onSelectTab={setActiveNavTab}
        activeTheme={activeTheme}
        queueCount={batchQueue.length}
      />

      {isSettingsOpen && (
        <ErrorBoundary>
          <React.Suspense fallback={null}>
            <SettingsModal
              activeTheme={activeTheme}
              themeId={themeId}
              onSelectTheme={selectTheme}
              onClose={() => setIsSettingsOpen(false)}
              liveEnrichmentEnabled={liveEnrichmentEnabled}
              onToggleLiveEnrichment={prefs.onToggleLiveEnrichment}
              clearOnCloseEnabled={prefs.clearOnCloseEnabled}
              onToggleClearOnClose={prefs.onToggleClearOnClose}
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
