import { useState, useEffect, useCallback, useRef } from 'react';
import { ParsedVariant, INITIAL_PLATFORMS, buildPlatformUrl, findPlatformForUrl, formatAutofillVariantForPlatform } from '../../lib/parser';
import { mergeResolvedGenomic } from '../../lib/platforms';
import { GenomeBuild } from '../../utils/genomeBuild';
import { EnrichmentData } from '../../hooks/useVariantEnrichment';
import { resolveActualGeneSymbol, formatMobiDetailsPayload } from '../../utils/variantUtils';
import { hostIs, isMobiDetailsHost } from '../../utils/hostMatch';

/**
 * Normalises an OncoKB-style tab URL for comparison: OncoKB redirects
 * `/gene/X/Y` → `/gene/X/somatic/Y`, so the routing segment is dropped.
 */
function normaliseTabUrl(url?: string): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/somatic\//, '/').replace(/\/+$/, '');
    return `${parsed.hostname}${path}${parsed.search}`.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

function navigateTabToSafeHost(
  tabId: number,
  currentTabUrl: string | undefined,
  targetUrl: string,
  expectedDomain: string,
  alreadyMsg: string,
  openedMsg: string,
  triggerAlert: (msg: string, durationMs?: number) => void,
): boolean {
  try {
    if (!hostIs(new URL(targetUrl).hostname, expectedDomain)) {
      triggerAlert('Blocked unexpected destination host.');
      return false;
    }
  } catch {
    triggerAlert('Blocked malformed URL.');
    return false;
  }
  if (normaliseTabUrl(currentTabUrl) === normaliseTabUrl(targetUrl)) {
    triggerAlert(alreadyMsg);
    return true;
  }
  chrome.tabs.update(tabId, { url: targetUrl }, () => {
    triggerAlert(openedMsg);
  });
  return true;
}

interface UseActiveTabIntegrationProps {
  parsed: ParsedVariant;
  activeInput: string;
  enrichment: EnrichmentData | null;
  triggerAlert: (msg: string, durationMs?: number) => void;
  /** Preferred genome build — forwarded so sites like Franklin can follow the assembly. */
  genomeBuild: GenomeBuild;
}

export function useActiveTabIntegration({
  parsed,
  activeInput,
  enrichment,
  triggerAlert,
  genomeBuild,
}: UseActiveTabIntegrationProps) {
  const [activeTabUrl, setActiveTabUrl] = useState('');

  // Keeps the latest enrichment available to timers (gene lookup may still be
  // in flight when the user clicks Autofill).
  const enrichmentRef = useRef(enrichment);
  useEffect(() => {
    enrichmentRef.current = enrichment;
  }, [enrichment]);

  const updateActiveTabUrl = useCallback(() => {
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.query) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const activeTab = tabs[0];
        if (activeTab && activeTab.url) {
          setActiveTabUrl(activeTab.url);
        } else {
          setActiveTabUrl('');
        }
      });
    }
  }, []);

  useEffect(() => {
    updateActiveTabUrl();

    if (typeof chrome !== 'undefined' && chrome.tabs) {
      const handleActivated = () => updateActiveTabUrl();
      const handleUpdated = (_tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, _tab: chrome.tabs.Tab) => {
        if (changeInfo.url) {
          updateActiveTabUrl();
        }
      };

      chrome.tabs.onActivated.addListener(handleActivated);
      chrome.tabs.onUpdated.addListener(handleUpdated);

      return () => {
        chrome.tabs.onActivated.removeListener(handleActivated);
        chrome.tabs.onUpdated.removeListener(handleUpdated);
      };
    }
  }, [updateActiveTabUrl]);

  // Content scripts report autofill progress (SPA search boxes render late);
  // surface it in the notice banner so the user isn't left waiting silently.
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) return;
    const listener = (msg: { type?: string; message?: string }) => {
      if (msg && msg.type === 'AUTOFILL_PROGRESS' && msg.message) {
        triggerAlert(msg.message, 11000);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [triggerAlert]);

  const handleAutofillVariant = useCallback(() => {
    if (!parsed.isValid) return;
    if (typeof chrome === 'undefined' || !chrome.tabs) {
      triggerAlert('Active tab actions only available in extension mode.');
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (!activeTab || !activeTab.id || !activeTab.url) {
        triggerAlert('No active genomic portal tab found.');
        return;
      }
      try {
        const parsedUrl = new URL(activeTab.url);
        const adapter = findPlatformForUrl(parsedUrl, INITIAL_PLATFORMS);
        const currentEnrichment = enrichmentRef.current;
        const {
          formatted,
          effectiveParsed,
          effectiveBuild,
          autofillMode,
          clinvarFields,
          directUrl,
        } = formatAutofillVariantForPlatform(
          parsed,
          adapter,
          genomeBuild,
          currentEnrichment,
          activeInput,
          parsedUrl.hostname,
        );
        const coordinates = {
          chromosome: effectiveParsed.chromosome,
          position: effectiveParsed.position,
          ref: effectiveParsed.ref,
          alt: effectiveParsed.alt,
        };

        // OncoKB's search box is an opaque react-select widget, so try the
        // in-page fill first; if the page has no scriptable search box, fall
        // back to navigating to the canonical gene/alteration page.
        if (adapter?.id === 'oncokb') {
          const openCanonicalPage = (): void => {
            let attempts = 0;
            const attempt = (): void => {
              const target = buildPlatformUrl(parsed, adapter, effectiveBuild, enrichmentRef.current);
              if (target) {
                navigateTabToSafeHost(
                  activeTab.id!,
                  activeTab.url,
                  target,
                  'oncokb.org',
                  'Already showing this variant in OncoKB.',
                  'Opened variant page in OncoKB.',
                  triggerAlert,
                );
                return;
              }
              // Live lookup may still be resolving the gene — wait briefly.
              if (attempts < 8) {
                attempts++;
                triggerAlert('Waiting for live lookup to resolve the gene for OncoKB…', 12000);
                setTimeout(attempt, 600);
                return;
              }
              triggerAlert('No gene resolved for this variant — OncoKB requires a gene symbol.');
            };
            attempt();
          };

          chrome.tabs.sendMessage(
            activeTab.id!,
            { type: 'AUTOFILL_VARIANT', value: formatted, genomeBuild: effectiveBuild, coordinates },
            (response) => {
              const lastError = chrome.runtime.lastError;
              if (!lastError && response && response.success) {
                triggerAlert('Variant autofilled in OncoKB search box!');
                return;
              }
              openCanonicalPage();
            },
          );
          return;
        }

        // Open Targets only mounts its search input when the header modal is open;
        // fall back to opening the direct search URL when the input is closed.
        if (adapter?.id === 'opentargets') {
          chrome.tabs.sendMessage(
            activeTab.id!,
            { type: 'AUTOFILL_VARIANT', value: formatted, genomeBuild: effectiveBuild, coordinates },
            (response) => {
              const lastError = chrome.runtime.lastError;
              if (!lastError && response && response.success) {
                triggerAlert('Variant autofilled in Open Targets search box!');
                return;
              }
              const target = buildPlatformUrl(parsed, adapter, effectiveBuild, enrichmentRef.current);
              if (target) {
                navigateTabToSafeHost(
                  activeTab.id!,
                  activeTab.url,
                  target,
                  'platform.opentargets.org',
                  'Already showing this variant in Open Targets.',
                  'Opened variant search in Open Targets.',
                  triggerAlert,
                );
              } else {
                triggerAlert('Open Targets requires GRCh38 coordinates or a resolved gene symbol.');
              }
            },
          );
          return;
        }

        // MobiDetails strictly requires versioned RefSeq (e.g. NM_015506.3:c.364C>A)
        // or a pure gene symbol. Unversioned or raw GENE:c.XXX triggers portal errors.
        const isMobiDetails = adapter?.id === 'mobidetails' || isMobiDetailsHost(parsedUrl.hostname);
        if (isMobiDetails) {
          const currentTx = currentEnrichment?.transcript || effectiveParsed.transcript;
          const currentCoding = currentEnrichment?.codingChange || effectiveParsed.codingChange;
          const currentGene = resolveActualGeneSymbol(effectiveParsed, currentEnrichment);
          const payload = formatMobiDetailsPayload(currentTx, currentCoding, currentGene, activeInput);

          if (payload.isVersionedRefSeq) {
            chrome.tabs.sendMessage(
              activeTab.id,
              { type: 'AUTOFILL_VARIANT', value: payload.value, genomeBuild: effectiveBuild, coordinates },
              (response) => {
                const lastError = chrome.runtime.lastError;
                if (lastError) {
                  triggerAlert('Could not communicate with MobiDetails tab. Please refresh the active tab.');
                } else if (response && !response.success) {
                  triggerAlert(response.error || 'Autofill failed.');
                } else {
                  triggerAlert(`Injected ${payload.value} into MobiDetails search box!`);
                }
              }
            );
            return;
          }

          if (payload.isFallbackGene) {
            chrome.tabs.sendMessage(
              activeTab.id,
              { type: 'AUTOFILL_VARIANT', value: payload.value, genomeBuild: effectiveBuild, coordinates },
              (response) => {
                const lastError = chrome.runtime.lastError;
                const destHost = isMobiDetailsHost(parsedUrl.hostname) ? parsedUrl.hostname : 'mobidetails.chu-montpellier.fr';
                if (lastError || (response && !response.success)) {
                  chrome.tabs.update(activeTab.id!, { url: `https://${destHost}/vars/${encodeURIComponent(payload.value)}` }, () => {
                    triggerAlert(`MobiDetails requires versioned RefSeq. Navigated to ${payload.value} gene page.`);
                  });
                } else {
                  triggerAlert(`MobiDetails requires RefSeq. Autofilled gene '${payload.value}' to prevent portal error.`);
                }
              }
            );
            return;
          }

          triggerAlert('MobiDetails requires a versioned RefSeq transcript or gene symbol.');
          return;
        }

        if (adapter?.id === 'clinvar' && directUrl) {
          navigateTabToSafeHost(
            activeTab.id!,
            activeTab.url,
            directUrl,
            'ncbi.nlm.nih.gov',
            'Already showing this variant in ClinVar.',
            currentEnrichment?.clinvarVariationId
              ? 'Opened matched ClinVar variation record.'
              : 'Searched variant in ClinVar.',
            triggerAlert,
          );
          return;
        }

        const msgPayload =
          autofillMode === 'gene'
            ? { type: 'AUTOFILL_GENE', value: formatted, genomeBuild: effectiveBuild }
            : {
                type: 'AUTOFILL_VARIANT',
                value: formatted,
                genomeBuild: effectiveBuild,
                coordinates,
                ...(clinvarFields ? { clinvarFields } : {}),
              };

        chrome.tabs.sendMessage(activeTab.id, msgPayload, (response) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            triggerAlert('Could not communicate with tab search input. Please refresh the active tab and try again.');
          } else if (response && !response.success) {
            triggerAlert(response.error || 'Autofill failed.');
          } else {
            triggerAlert(
              autofillMode === 'gene'
                ? 'Gene symbol autofilled in tab search box!'
                : 'Variant autofilled in tab search box!',
            );
          }
        });
      } catch (err) {
        console.error(err);
      }
    });
  }, [parsed, activeInput, genomeBuild, triggerAlert]);

  const handleAutofillGene = useCallback(() => {
    const currentEnrichment = enrichmentRef.current;
    const geneSymbol = resolveActualGeneSymbol(parsed, currentEnrichment);
    if (!geneSymbol) {
      triggerAlert('No gene symbol resolved.');
      return;
    }
    const effectiveBuild = mergeResolvedGenomic(parsed, currentEnrichment).genomeBuild ?? genomeBuild;
    if (typeof chrome === 'undefined' || !chrome.tabs) {
      triggerAlert('Active tab actions only available in extension mode.');
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (!activeTab || !activeTab.id) {
        triggerAlert('No active tab found.');
        return;
      }

      // OncoKB: navigate to the canonical gene page (its search widget is not
      // reliably scriptable); the page is deterministic and always valid.
      if (activeTab.url) {
        try {
          const host = new URL(activeTab.url).hostname;
          if (hostIs(host, 'oncokb.org')) {
            chrome.tabs.update(activeTab.id, { url: `https://www.oncokb.org/gene/${encodeURIComponent(geneSymbol)}` }, () => {
              triggerAlert('Opened gene page in OncoKB.');
            });
            return;
          }
          if (isMobiDetailsHost(host)) {
            chrome.tabs.update(activeTab.id, { url: `https://${host}/vars/${encodeURIComponent(geneSymbol)}` }, () => {
              triggerAlert(`Opened ${geneSymbol} variant list in MobiDetails.`);
            });
            return;
          }
        } catch { /* malformed tab URL — fall back to DOM autofill */ }
      }

      chrome.tabs.sendMessage(activeTab.id, { type: 'AUTOFILL_GENE', value: geneSymbol, genomeBuild: effectiveBuild }, (response) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          triggerAlert('Could not communicate with tab search input. Please refresh the active tab and try again.');
        } else if (response && !response.success) {
          triggerAlert(response.error || 'Autofill failed.');
        } else {
          triggerAlert('Gene symbol autofilled in tab search box!');
        }
      });
    });
  }, [parsed, genomeBuild, triggerAlert]);

  const handleHighlightInTab = useCallback(() => {
    const currentEnrichment = enrichmentRef.current;
    const pChange = currentEnrichment?.proteinChange || parsed.proteinChange || '';
    const tx = currentEnrichment?.transcript || parsed.transcript;
    const cChange = currentEnrichment?.codingChange || parsed.codingChange;
    const rsId = currentEnrichment?.rsId || parsed.rsId;
    const fallbackTerms = [
      tx && cChange ? `${tx}:${cChange}` : '',
      cChange || '',
      rsId || '',
    ].filter(Boolean);

    if (!pChange && fallbackTerms.length === 0) {
      triggerAlert('No protein alteration or coding variant mapped.');
      return;
    }
    if (typeof chrome === 'undefined' || !chrome.tabs) {
      triggerAlert('Active tab actions only available in extension mode.');
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (!activeTab || !activeTab.id) {
        triggerAlert('No active tab found.');
        return;
      }
      chrome.tabs.sendMessage(activeTab.id, { type: 'FIND_VARIANT', value: pChange, fallbackTerms }, (response) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          triggerAlert('Could not communicate with tab table. Please refresh the active tab and try again.');
        } else if (response && !response.success) {
          triggerAlert('Variant not found in visible table rows.');
        } else {
          triggerAlert('Variant highlighted in table!');
        }
      });
    });
  }, [parsed, triggerAlert]);

  return {
    activeTabUrl,
    handleAutofillVariant,
    handleAutofillGene,
    handleHighlightInTab,
  };
}
