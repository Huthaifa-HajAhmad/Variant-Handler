import { useCallback, useState } from 'react';
import { GenomeBuild, DEFAULT_BUILD } from '../../utils/genomeBuild';
import { STORAGE_KEYS, forgetSavedActiveInput } from '../../lib/storageKeys';
import { WHATS_NEW_STORAGE_KEY } from '../../lib/version';
import { clearProviderConfig } from '../../lib/enrichment/providerConfig';
import { clearEnrichmentCache } from '../../lib/enrichment/cache';

/**
 * "Clear all stored data": the worklist, history, provider credentials,
 * annotation cache and the saved active variant.
 */
export async function clearAllSavedData(lists: { clearQueue: () => void; clearHistory: () => void }): Promise<void> {
  lists.clearQueue();
  lists.clearHistory();
  clearProviderConfig();
  await Promise.all([clearEnrichmentCache(), forgetSavedActiveInput()]);
}

function readFlag(key: string, fallback: boolean): boolean {
  const saved = localStorage.getItem(key);
  return saved === null ? fallback : saved === 'true';
}

/** Settings the side panel saves between sessions. */
export function useSidepanelPreferences() {
  const [genomeBuild, setGenomeBuildState] = useState<GenomeBuild>(() =>
    localStorage.getItem(STORAGE_KEYS.genomeBuild) === 'GRCh37' ? 'GRCh37' : DEFAULT_BUILD,
  );
  const [liveEnrichmentEnabled, setLiveEnrichmentEnabledState] = useState(() =>
    readFlag(STORAGE_KEYS.liveEnrichmentEnabled, true),
  );
  const [clearOnCloseEnabled, setClearOnCloseEnabledState] = useState(() => readFlag(STORAGE_KEYS.clearOnClose, false));
  const [showWhatsNewBadge, setShowWhatsNewBadge] = useState(() => localStorage.getItem(WHATS_NEW_STORAGE_KEY) !== 'true');

  const onGenomeBuildChange = useCallback((build: GenomeBuild) => {
    setGenomeBuildState(build);
    localStorage.setItem(STORAGE_KEYS.genomeBuild, build);
  }, []);

  const onToggleLiveEnrichment = useCallback((value: boolean) => {
    setLiveEnrichmentEnabledState(value);
    localStorage.setItem(STORAGE_KEYS.liveEnrichmentEnabled, String(value));
  }, []);

  const onToggleClearOnClose = useCallback((value: boolean) => {
    setClearOnCloseEnabledState(value);
    localStorage.setItem(STORAGE_KEYS.clearOnClose, String(value));
  }, []);

  const markWhatsNewSeen = useCallback(() => {
    localStorage.setItem(WHATS_NEW_STORAGE_KEY, 'true');
    setShowWhatsNewBadge(false);
  }, []);

  return {
    genomeBuild,
    /** Switches the build for this session only (used when the input names its build). */
    setGenomeBuildForSession: setGenomeBuildState,
    onGenomeBuildChange,
    liveEnrichmentEnabled,
    onToggleLiveEnrichment,
    clearOnCloseEnabled,
    onToggleClearOnClose,
    showWhatsNewBadge,
    markWhatsNewSeen,
  };
}
