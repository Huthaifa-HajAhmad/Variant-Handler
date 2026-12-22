import { useState, useEffect, useRef } from 'react';
import { BatchItem } from '../../lib/types';
import { EnrichmentData, clearEnrichmentCache } from '../../hooks/useVariantEnrichment';
import { STORAGE_KEYS, forgetSavedActiveInput, migrateLegacyChromeStorage } from '../../lib/storageKeys';

interface UseSidepanelStateSyncProps {
  activeInput: string;
  setActiveInput: (val: string) => void;
  enrichment: EnrichmentData | null;
  batchQueue: BatchItem[];
  upsertItem: (input: string, patch: Partial<BatchItem>) => void;
}

function hasChromeLocalStorage(): boolean {
  return typeof chrome !== 'undefined' && !!chrome.storage?.local;
}

function isClearOnCloseEnabled(): boolean {
  return localStorage.getItem(STORAGE_KEYS.clearOnClose) === 'true';
}

/** Deletes saved patient data when "Clear data on close" is switched on. */
function clearSavedDataIfEnabled(): void {
  if (!isClearOnCloseEnabled()) return;
  localStorage.removeItem(STORAGE_KEYS.worklist);
  localStorage.removeItem(STORAGE_KEYS.history);
  void forgetSavedActiveInput();
  void clearEnrichmentCache();
}

export function useSidepanelStateSync({
  activeInput,
  setActiveInput,
  enrichment,
  batchQueue,
  upsertItem,
}: UseSidepanelStateSyncProps) {
  const [isStorageLoaded, setIsStorageLoaded] = useState(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 1. Restore the last active variant. The migration first moves a value
  //    saved under the old key name, so it is not lost after an update.
  //    With "Clear data on close" on, nothing is restored: Chrome may close the
  //    page before the async removals on pagehide finish, so leftovers are
  //    deleted here instead.
  useEffect(() => {
    if (!hasChromeLocalStorage()) {
      setIsStorageLoaded(true);
      return;
    }
    if (isClearOnCloseEnabled()) {
      void migrateLegacyChromeStorage()
        .then(() => Promise.all([forgetSavedActiveInput(), clearEnrichmentCache()]))
        .finally(() => setIsStorageLoaded(true));
      return;
    }
    migrateLegacyChromeStorage()
      .then(() => chrome.storage.local.get(STORAGE_KEYS.activeInput))
      .then((data) => {
        const saved = data[STORAGE_KEYS.activeInput];
        if (typeof saved === 'string') setActiveInput(saved);
      })
      .catch((err) => {
        console.warn('[VariantHandler] Failed to load active variant from chrome storage:', err);
      })
      .finally(() => setIsStorageLoaded(true));
  }, [setActiveInput]);

  // 2. Keep a port open to the background worker. When the last panel's port
  //    closes, the worker aborts its in-flight annotation requests.
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime) return;
    let port: chrome.runtime.Port | null = null;
    let isMounted = true;

    const connect = () => {
      if (!isMounted) return;
      try {
        port = chrome.runtime.connect({ name: 'variant-handler-panel' });
        port.onDisconnect.addListener(() => {
          port = null;
          if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = setTimeout(() => {
            if (isMounted && chrome.runtime && chrome.runtime.id) {
              connect();
            }
          }, 1000);
        });
      } catch (err) {
        console.warn('[VariantHandler] Reconnection failed:', err);
      }
    };

    connect();

    return () => {
      isMounted = false;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (port) {
        try {
          port.disconnect();
        } catch {}
      }
    };
  }, []);

  // 3. Save the active variant so the panel can restore it when reopened.
  //    Skipped with "Clear data on close" on: it would be deleted anyway.
  useEffect(() => {
    if (!isStorageLoaded || !hasChromeLocalStorage() || isClearOnCloseEnabled()) return;
    chrome.storage.local.set({ [STORAGE_KEYS.activeInput]: activeInput }).catch((err) => {
      console.warn('[VariantHandler] Failed to save active variant to chrome storage:', err);
    });
  }, [activeInput, isStorageLoaded]);

  // 4. Enrichment snapshot to queue item
  useEffect(() => {
    if (!enrichment || !activeInput.trim()) return;
    const match = batchQueue.find((item) => item.input.trim() === activeInput.trim());
    if (!match) return;
    const existing = match.enrichmentSnapshot;
    if (
      existing &&
      existing.snapshotAt === enrichment.fetchedAt &&
      existing.rsId === enrichment.rsId &&
      existing.gnomadAf === enrichment.gnomadAf &&
      existing.clinvarSignificance === enrichment.clinvarSignificance
    ) {
      return;
    }
    upsertItem(activeInput, {
      enrichmentSnapshot: {
        rsId: enrichment.rsId,
        geneSymbol: enrichment.geneSymbol,
        gnomadAf: enrichment.gnomadAf,
        clinvarSignificance: enrichment.clinvarSignificance,
        clinvarReview: enrichment.clinvarReview,
        snapshotAt: enrichment.fetchedAt,
      },
    });
  }, [batchQueue, enrichment, activeInput, upsertItem]);

  // 5. "Clear data on close". `pagehide` fires when the panel page closes;
  //    React does not run effect clean-ups when a page is closed.
  useEffect(() => {
    window.addEventListener('pagehide', clearSavedDataIfEnabled);
    return () => window.removeEventListener('pagehide', clearSavedDataIfEnabled);
  }, []);

  return { isStorageLoaded };
}
