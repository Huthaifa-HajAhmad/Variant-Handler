import { useCallback, useMemo } from 'react';
import { ParsedVariant, PlatformAdapter, buildPlatformUrl, INITIAL_PLATFORMS, getMissingDataReason } from '../../lib/parser';
import { GenomeBuild } from '../../utils/genomeBuild';
import { EnrichmentData } from '../../lib/enrichment/types';
import { isSafeUrl } from '../../utils/sanitize';
import { hostIs } from '../../utils/hostMatch';

export interface PlatformLink {
  platform: PlatformAdapter;
  url: string | null;
  reason: string | null;
}

/** Explains why a builder returned no URL when the generic check found nothing missing. */
function builderDeclinedReason(platform: PlatformAdapter, effectiveBuild: GenomeBuild): string {
  if (platform.id === 'opentargets' && effectiveBuild === 'GRCh37') return 'GRCh38 required for Open Targets coordinate search';
  if (platform.id === 'allofus' && effectiveBuild === 'GRCh37') return 'GRCh38 coordinates, rsID, or gene symbol required for All of Us';
  if (platform.id === 'dbnsfp') {
    return effectiveBuild === 'GRCh37'
      ? 'GRCh38 single-nucleotide variant required for dbNSFP'
      : 'Single-nucleotide variant (1-bp SNV) required for dbNSFP';
  }
  return `Missing data for ${platform.name}`;
}

/** Returns the reason a URL is unsafe to open, or null when it is fine. */
function launchBlockReason(url: string, platform: PlatformAdapter): string | null {
  if (!isSafeUrl(url)) return 'Blocked unsafe URL scheme.';
  // Defence in depth: a builder must stay on its platform's own host.
  try {
    return hostIs(new URL(url).hostname, platform.domain) ? null : 'Blocked unexpected destination host.';
  } catch {
    return 'Blocked malformed URL.';
  }
}

/**
 * ClinVar's clear-filters handoff is only honoured for navigations the
 * extension opened. Registers a one-time nonce with the background worker
 * and opens the tab once it confirms. Returns false when that is not possible.
 */
function openWithClearFiltersHandoff(url: string): boolean {
  if (!chrome.runtime?.sendMessage) return false;
  try {
    const nonce =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const launchTarget = new URL(url);
    launchTarget.searchParams.set('vh_clear_filters', nonce);
    const cleanTarget = new URL(url);
    cleanTarget.searchParams.delete('vh_clear_filters');
    chrome.runtime.sendMessage({ type: 'REGISTER_PENDING_NAV', url: cleanTarget.href, token: `nonce:${nonce}` }, () => {
      void chrome.runtime?.lastError;
      chrome.tabs.create({ url: launchTarget.href });
    });
    return true;
  } catch {
    return false;
  }
}

/** Builds every platform's link for the current variant and opens them safely. */
export function usePlatformLinks(
  parsed: ParsedVariant,
  genomeBuild: GenomeBuild,
  enrichment: EnrichmentData | null,
  triggerAlert: (msg: string) => void,
) {
  const platformUrls: PlatformLink[] = useMemo(
    () =>
      INITIAL_PLATFORMS.map((platform) => {
        const url = buildPlatformUrl(parsed, platform, genomeBuild, enrichment);
        const reason = url
          ? null
          : getMissingDataReason(parsed, platform, enrichment) ?? builderDeclinedReason(platform, parsed.genomeBuild ?? genomeBuild);
        return { platform, url, reason };
      }),
    [parsed, genomeBuild, enrichment],
  );

  const handleLaunchPlatform = useCallback(
    (platform: PlatformAdapter) => {
      const url = platformUrls.find((p) => p.platform.id === platform.id)?.url;
      if (!url) return;
      const blocked = launchBlockReason(url, platform);
      if (blocked) {
        triggerAlert(blocked);
        return;
      }
      if (typeof chrome === 'undefined' || typeof chrome.tabs?.create !== 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
        return;
      }
      if (url.includes('vh_clear_filters') && openWithClearFiltersHandoff(url)) return;
      chrome.tabs.create({ url });
    },
    [platformUrls, triggerAlert],
  );

  return { platformUrls, handleLaunchPlatform };
}
