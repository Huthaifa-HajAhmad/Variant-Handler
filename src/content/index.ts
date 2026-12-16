/**
 * Variant Handler — Content Script
 * Exposes page actions (Autofill, Highlight) to the side panel without cluttering
 * host page DOMs with visual buttons.
 */
import { hostIs, isMobiDetailsHost } from '../utils/hostMatch';
import { fillIntervarForm } from './intervarForm';
import { fillNCBIForm, setNativeInputValue, submitFormSafely } from './clinvarForm';
import { highlightRow, findMatchingVariantElement } from './highlight';

let isClearFiltersPending = false;

function isContextValid(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;
  } catch {
    return false;
  }
}

/**
 * Robust visibility check. `offsetParent` returns null for elements inside
 * `position: fixed` containers (e.g. OncoKB's header search), so client
 * rects are used instead.
 */
function isElementVisible(el: HTMLElement): boolean {
  if ((el as HTMLInputElement).type === 'hidden') return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || style.pointerEvents === 'none') return false;
  if (el.getClientRects().length === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** Text-entry inputs only — never password, login, newsletter or hidden fields. */
function isTextEntryInput(el: HTMLInputElement): boolean {
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  if (!['text', 'search', 'url', ''].includes(type)) return false;
  const haystack = `${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') ?? ''}`.toLowerCase();
  return !/password|login|sign-?in|email|newsletter|subscri/.test(haystack);
}

function findVisibleInput(selector: string): HTMLElement | null {
  const elements = Array.from(document.querySelectorAll(selector)) as HTMLElement[];
  if (elements.length === 0) return null;
  return elements.find(isElementVisible) ?? null;
}

function findClinVarClearAllFiltersButton(): HTMLElement | null {
  const container = document.querySelector('#activated-filters, .activated-filters, .filters-activated, .active-filters');
  if (container) {
    const clearBtn = Array.from(container.querySelectorAll<HTMLElement>('a, button')).find(el => {
      const txt = el.textContent?.trim().toLowerCase() || '';
      return txt.includes('clear') || txt.includes('reset');
    });
    if (clearBtn) return clearBtn;
    
    const firstBtn = container.querySelector<HTMLElement>('a, button');
    if (firstBtn) return firstBtn;
  }

  // Modern `/clinvar/search/` URLs encode facet filters directly in query params
  // and always render an inert "Clear filters" sidebar link even with 0 active filters.
  if (window.location.pathname.toLowerCase().startsWith('/clinvar/search')) {
    return null;
  }

  const hasFacets = document.querySelector('.facet, .facets, .facet-list, .filter-list, #sidebar') !== null;
  if (!hasFacets) return null;

  return Array.from(document.querySelectorAll<HTMLElement>('a, button')).find(el => {
    const txt = el.textContent?.trim().toLowerCase() || '';
    return (txt === 'clear all' || txt === 'clear all filters' || txt === 'clear filters') && 
           el.closest('#maincontent, #sidebar, .facet-list, .filter-list') !== null;
  }) ?? null;
}

interface PendingClinVarAutofill {
  type: 'variant' | 'gene';
  value: string;
  genomeBuild?: string;
}

function clearFiltersAndTriggerAutofill(
  clearBtn: HTMLElement,
  pendingPayload: PendingClinVarAutofill | null,
): void {
  if (pendingPayload?.value) {
    try {
      sessionStorage.setItem('vh_pending_autofill', JSON.stringify({
        type: pendingPayload.type,
        value: pendingPayload.value,
        genomeBuild: pendingPayload.genomeBuild,
        timestamp: Date.now(),
      }));
    } catch { /* sessionStorage unavailable */ }
  }
  clearBtn.click();
  // Fallback for XHR/soft filter clears that do not reload the page: consume the
  // pending payload in-place so it cannot linger as stale sessionStorage state.
  setTimeout(() => {
    try {
      if (sessionStorage.getItem('vh_pending_autofill')) {
        handlePendingClinVarAutofill();
      }
    } catch { /* sessionStorage unavailable */ }
  }, 800);
}

function handleClinVarClearFiltersUrl(pendingPayload: PendingClinVarAutofill | null) {
  if (!isClearFiltersPending) return;

  if (
    window.location.pathname.toLowerCase().startsWith('/clinvar/search') &&
    document.querySelector('#activated-filters, .activated-filters, .filters-activated, .active-filters') === null
  ) {
    isClearFiltersPending = false;
    return;
  }

  const tryClear = (): boolean => {
    const clearBtn = findClinVarClearAllFiltersButton();
    if (clearBtn) {
      clearFiltersAndTriggerAutofill(clearBtn, pendingPayload);
      isClearFiltersPending = false;
      return true;
    }
    return false;
  };

  if (!tryClear()) {
    let attempts = 0;
    const interval = setInterval(() => {
      attempts++;
      if (tryClear() || attempts >= 10) {
        isClearFiltersPending = false;
        clearInterval(interval);
      }
    }, 300);
  }
}

function handlePendingClinVarAutofill() {
  try {
    const pendingStr = sessionStorage.getItem('vh_pending_autofill');
    if (pendingStr) {
      sessionStorage.removeItem('vh_pending_autofill');
      const pending = JSON.parse(pendingStr);
      if (pending && Date.now() - pending.timestamp < 10000 && pending.value) {
        const mode = pending.type === 'gene' ? 'gene' : 'variant';
        const res = fillNCBIForm({
          mode,
          value: String(pending.value),
          genomeBuild: pending.genomeBuild,
        });
        if (res.submitForm) {
          submitFormSafely(res.submitForm);
        } else if (res.navigateUrl) {
          window.location.assign(res.navigateUrl);
        }
      }
    }
  } catch (err) {
    console.warn('[VariantHandler] Error handling pending autofill:', err);
    try { sessionStorage.removeItem('vh_pending_autofill'); } catch { /* ignore */ }
  }
}

type SearchInputElement = HTMLInputElement | HTMLTextAreaElement;

function findSearchInputs(): SearchInputElement[] {
  const hostname = window.location.hostname;

  if (hostIs(hostname, 'gnomad.broadinstitute.org')) {
    const elements = Array.from(document.querySelectorAll('input[placeholder*="Search"]')) as HTMLInputElement[];
    return elements.filter(el => isElementVisible(el) && el.getBoundingClientRect().width > 50);
  }
  if (hostIs(hostname, 'genome.ucsc.edu')) {
    const el = (document.getElementById('positionInput') as HTMLInputElement | null)
      ?? document.querySelector<HTMLInputElement>('input[name="hgt.positionInput"]')
      ?? document.querySelector<HTMLInputElement>('input[name="position"]');
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'spliceailookup.broadinstitute.org')) {
    const el = findVisibleInput('input[id="search-box"]') as SearchInputElement | null;
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'alphamissense.hegelab.org')) {
    const el = (findVisibleInput('input[id="search_input"]') ||
               findVisibleInput('input[id="identifier"]') ||
               findVisibleInput('input[id="uniprot_id"]')) as SearchInputElement | null;
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'franklin.genoox.com')) {
    const selectors = [
      'input[placeholder*="Search"]',
      'input[placeholder*="search"]',
      'input[placeholder*="variant"]',
      'input[placeholder*="Variant"]',
      'input[placeholder*="gene"]',
      'input[type="search"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }
  if (hostIs(hostname, 'oncokb.org')) {
    const selectors = [
      'input[placeholder*="Search"]',
      'input[placeholder*="search"]',
      'input[id*="search" i]',
      'input[placeholder*="gene"]',
      'input[placeholder*="alteration"]',
      'input.form-control',
      'input[type="search"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
    // OncoKB's search is a react-select: its <input> carries no `type` and no
    // `placeholder` attribute (the placeholder is a sibling div), so none of
    // the selectors above match it. Fall back to a visible text-entry input,
    // excluding login/newsletter fields.
    const anyInput = Array.from(document.querySelectorAll('input'))
      .find(el => isElementVisible(el) && isTextEntryInput(el) && el.getBoundingClientRect().width > 50);
    return anyInput ? [anyInput] : [];
  }
  if (hostIs(hostname, 'variantvalidator.org')) {
    const el = (findVisibleInput('#variant_id') ||
               findVisibleInput('textarea#variant_id') ||
               findVisibleInput('input[name="variant_id"]') ||
               findVisibleInput('textarea[name="variant_id"]') ||
               findVisibleInput('input#variant_description') ||
               findVisibleInput('textarea#variant_description')) as SearchInputElement | null;
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'mutalyzer.nl')) {
    const selectors = [
      'input#description',
      'textarea#description',
      'input[name="description"]',
      'textarea[name="description"]',
      'input[placeholder*="HGVS" i]',
      'input[placeholder*="variant" i]',
      'input[placeholder*="description" i]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }
  if (hostIs(hostname, 'platform.opentargets.org')) {
    const selectors = [
      'input[placeholder*="Search" i]',
      'input[aria-label*="Search" i]',
      'input[type="search"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }
  if (hostIs(hostname, 'wintervar.wglab.org')) {
    const el = findVisibleInput('input[name="pos"]') as SearchInputElement | null;
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'varsome.com')) {
    const el = (findVisibleInput('input#search') ||
               findVisibleInput('input[name="query"]') ||
               findVisibleInput('input[type="text"]')) as SearchInputElement | null;
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'varchat.engenome.com')) {
    const el = (findVisibleInput('input[placeholder*="variant" i]') ||
               findVisibleInput('input[placeholder*="HGVS" i]') ||
               findVisibleInput('input[type="text"]') ||
               Array.from(document.querySelectorAll('input')).find(el => isElementVisible(el) && isTextEntryInput(el))) as SearchInputElement | null;
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'genebe.net')) {
    const el = (findVisibleInput('input[placeholder*="Search" i]') ||
               findVisibleInput('input[placeholder*="variant" i]') ||
               findVisibleInput('input[name*="search" i]') ||
               findVisibleInput('input[type="text"]')) as SearchInputElement | null;
    return el ? [el] : [];
  }
  if (hostIs(hostname, 'ncbi.nlm.nih.gov')) {
    const selectors = [
      'input#query',
      'input[name="term"]',
      'input[id="term"]',
      'input[placeholder*="ClinVar"]',
      'input[placeholder*="Search"]',
      '.ncbi-searchform input',
      '.search-form input[type="text"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }
  if (isMobiDetailsHost(hostname)) {
    const selectors = [
      'input[placeholder*="Ask MobiDetails" i]',
      'input[placeholder*="MobiDetails" i]',
      'input#search-input',
      'input[name="query"]',
      'input[type="search"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }
  if (hostIs(hostname, 'databrowser.researchallofus.org')) {
    const selectors = [
      'input[placeholder*="Search" i]',
      'input[aria-label*="Search" i]',
      'input[type="search"]',
      'input[type="text"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }
  if (hostIs(hostname, 'ebi.ac.uk') && window.location.pathname.toLowerCase().includes('/protvar')) {
    const selectors = [
      'textarea[placeholder*="variant" i]',
      'textarea',
      'input[placeholder*="Search" i]',
      'input[placeholder*="variant" i]',
      'input[type="search"]',
      'input[type="text"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }
  if (hostIs(hostname, 'query.dbnsfp.org')) {
    const selectors = [
      'textarea',
      'input[placeholder*="variant" i]',
      'input[placeholder*="Search" i]',
      'input[type="search"]',
      'input[type="text"]',
    ];
    for (const selector of selectors) {
      const el = findVisibleInput(selector) as SearchInputElement | null;
      if (el) return [el];
    }
  }

  const inputs = Array.from(document.querySelectorAll('input, textarea')) as SearchInputElement[];
  const visible = inputs.find(el =>
    isElementVisible(el) &&
    el.getBoundingClientRect().width > 50 &&
    (el.tagName === 'TEXTAREA' || isTextEntryInput(el as HTMLInputElement)),
  );
  return visible ? [visible] : [];
}



/** Reports autofill progress to the sidepanel (shown as a notice-banner). */
function notifyAutofillProgress(message: string): void {
  try {
    chrome.runtime.sendMessage({ type: 'AUTOFILL_PROGRESS', message });
  } catch { /* sidepanel closed — progress is best-effort */ }
}

function siteLabel(): string {
  const host = window.location.hostname;
  if (hostIs(host, 'oncokb.org')) return 'OncoKB';
  if (hostIs(host, 'franklin.genoox.com')) return 'Franklin';
  if (hostIs(host, 'gnomad.broadinstitute.org')) return 'gnomAD';
  if (hostIs(host, 'genome.ucsc.edu')) return 'UCSC';
  if (hostIs(host, 'mutalyzer.nl')) return 'Mutalyzer';
  if (hostIs(host, 'variantvalidator.org')) return 'VariantValidator';
  if (hostIs(host, 'platform.opentargets.org')) return 'Open Targets';
  if (isMobiDetailsHost(host)) return 'MobiDetails';
  if (hostIs(host, 'databrowser.researchallofus.org')) return 'All of Us';
  if (hostIs(host, 'query.dbnsfp.org')) return 'dbNSFP';
  if (hostIs(host, 'ebi.ac.uk') && window.location.pathname.toLowerCase().includes('/protvar')) return 'ProtVar';
  return host;
}

/**
 * Runs `onSuccess` with the first matching search input, retrying for up to
 * ~9 s while SPAs (OncoKB, Franklin) render their search box. Reports progress
 * to the sidepanel so the user is never left waiting without feedback.
 */
function withSearchInput(
  pick: () => SearchInputElement | undefined | null,
  onSuccess: (inputEl: SearchInputElement) => void,
  onFailure: () => void,
  attemptNo = 0,
): void {
  const inputEl = pick();
  if (inputEl) {
    onSuccess(inputEl);
    return;
  }
  if (attemptNo === 1) {
    notifyAutofillProgress(`Looking for the ${siteLabel()} search box…`);
  } else if (attemptNo === 9) {
    notifyAutofillProgress(`Still waiting for ${siteLabel()} to finish loading…`);
  }
  if (attemptNo < 29) {
    setTimeout(() => withSearchInput(pick, onSuccess, onFailure, attemptNo + 1), 300);
    return;
  }
  onFailure();
}

/** Domain-aware failure message when no search input could be found at all. */
function noSearchInputError(): string {
  if (hostIs(window.location.hostname, 'oncokb.org') && window.location.pathname.startsWith('/gene/')) {
    return 'OncoKB gene pages have no search box — use the Launchpad button to open this variant directly.';
  }
  return 'No active search input box found on the page.';
}

/**
 * Franklin keeps its reference-build dropdown (an Angular Material
 * `mat-select` with hg19/hg38 options) and reads the last choice from
 * localStorage (`lastHGValue`) at page init. Persist the variant's build,
 * then try to switch the open dropdown live.
 */
function setFranklinAssembly(genomeBuild: string): void {
  const target = genomeBuild === 'GRCh37' ? 'hg19' : 'hg38';
  try {
    localStorage.setItem('lastHGValue', target);
  } catch { /* storage unavailable — fall through to the live switch */ }

  try {
    const trigger = Array.from(document.querySelectorAll<HTMLElement>('mat-select, [role="combobox"]'))
      .find(el => /hg19|hg38/i.test(el.textContent ?? ''));
    if (!trigger) return;

    trigger.click();
    const pickOption = (attempts: number): void => {
      const options = Array.from(document.querySelectorAll<HTMLElement>('mat-option, [role="option"]'));
      const match = options.find(o => (o.textContent ?? '').trim().toLowerCase() === target);
      if (match) {
        match.click();
        return;
      }
      if (attempts >= 12) {
        // Panel never opened (or option missing) — close it if it did.
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return;
      }
      setTimeout(() => pickOption(attempts + 1), 150);
    };
    setTimeout(() => pickOption(0), 150);
  } catch (err) {
    console.warn('[VariantHandler] Franklin reference-build switch failed:', err);
  }
}

function maybeSetFranklinAssembly(genomeBuild?: string): void {
  if (!genomeBuild) return;
  if (!hostIs(window.location.hostname, 'franklin.genoox.com')) return;
  setFranklinAssembly(genomeBuild);
}

function findAndHighlightProteinChange(proteinChange: string, fallbackTerms?: string[]): boolean {
  const root = document.body || document.documentElement;
  if (!root) return false;

  const matchElement = findMatchingVariantElement(root, proteinChange, fallbackTerms);
  if (matchElement) {
    matchElement.scrollIntoView({ behavior: 'smooth', block: 'center' });

    const row = (matchElement.closest('tr') || matchElement) as HTMLElement;
    highlightRow(row);

    return true;
  }

  return false;
}

function submitUcscPositionForm(posInput: HTMLInputElement | null): void {
  const goById = document.getElementById('hgtGoButton') ?? document.getElementById('gbtGoButton');
  if (goById) { (goById as HTMLElement).click(); return; }

  const form = posInput?.form ?? document.querySelector<HTMLFormElement>('form[action*="hgTracks"]');
  const goByName = form?.querySelector<HTMLElement>('input[name="hgt.goButton"]');
  if (goByName) { goByName.click(); return; }

  const goByAttr = form?.querySelector<HTMLElement>(
    'input[name*="goButton"], input[value="go" i]'
  );
  if (goByAttr) { goByAttr.click(); return; }

  submitFormSafely(form);
}

// ── Message Listener ─────────────────────────────────────────────────────────

if (isContextValid()) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'AUTOFILL_VARIANT') {
      const formatted = String(message.value ?? '');

      if (hostIs(window.location.hostname, 'wintervar.wglab.org')) {
        try {
          if (fillIntervarForm(message.genomeBuild, message.coordinates)) {
            sendResponse({ success: true });
          } else {
            sendResponse({ success: false, error: 'InterVar needs chromosome, position, ref and alt alleles.' });
          }
        } catch (err) {
          sendResponse({ success: false, error: String(err) });
        }
        return false;
      }

      if (hostIs(window.location.hostname, 'ncbi.nlm.nih.gov')) {
        try {
          const hasTerm = new URLSearchParams(window.location.search).has('term');
          if (hasTerm) {
            const clearBtn = findClinVarClearAllFiltersButton();
            if (clearBtn) {
              clearFiltersAndTriggerAutofill(clearBtn, {
                type: 'variant',
                value: formatted,
                genomeBuild: message.genomeBuild,
              });
              sendResponse({ success: true });
              return false;
            }
          }

          const ncbiRes = fillNCBIForm({
            mode: 'variant',
            value: formatted,
            genomeBuild: message.genomeBuild,
            clinvarFields: message.clinvarFields,
          });
          if (ncbiRes.handled) {
            sendResponse({ success: ncbiRes.success });
            if (ncbiRes.submitForm || ncbiRes.navigateUrl) {
              setTimeout(() => {
                if (ncbiRes.submitForm) submitFormSafely(ncbiRes.submitForm);
                else if (ncbiRes.navigateUrl) window.location.assign(ncbiRes.navigateUrl);
              }, 20);
            }
            return false;
          }
        } catch (err) {
          console.error('[VariantHandler] ClinVar autofill failed:', err);
          sendResponse({ success: false, error: String(err) });
          return false;
        }
      }

      withSearchInput(
        () => findSearchInputs()[0],
        (inputEl) => {
          try {
            const isUCSC = hostIs(window.location.hostname, 'genome.ucsc.edu');
            if (isUCSC) {
              const posInput = (
                document.getElementById('positionInput') ??
                document.querySelector<HTMLInputElement>('input[name="hgt.positionInput"]')
              ) as HTMLInputElement | null;

              if (posInput) {
                setNativeInputValue(posInput, formatted);
              }
              setTimeout(() => submitUcscPositionForm(posInput), 80);
            } else {
              setNativeInputValue(inputEl, formatted);
              maybeSetFranklinAssembly(message.genomeBuild);
            }
            sendResponse({ success: true });
          } catch (err) {
            console.error('[VariantHandler] Autofill failed:', err);
            sendResponse({ success: false, error: String(err) });
          }
        },
        () => sendResponse({ success: false, error: noSearchInputError() }),
      );
      return true; // sendResponse may fire after the SPA-render retry window
    } else if (message.type === 'AUTOFILL_GENE') {
      const geneSymbol = String(message.value ?? '');

      if (hostIs(window.location.hostname, 'ncbi.nlm.nih.gov')) {
        try {
          const hasTerm = new URLSearchParams(window.location.search).has('term');
          if (hasTerm) {
            const clearBtn = findClinVarClearAllFiltersButton();
            if (clearBtn) {
              clearFiltersAndTriggerAutofill(clearBtn, {
                type: 'gene',
                value: geneSymbol,
                genomeBuild: message.genomeBuild,
              });
              sendResponse({ success: true });
              return false;
            }
          }

          const ncbiRes = fillNCBIForm({
            mode: 'gene',
            value: geneSymbol,
            genomeBuild: message.genomeBuild,
          });
          if (ncbiRes.handled) {
            sendResponse({ success: ncbiRes.success });
            if (ncbiRes.submitForm || ncbiRes.navigateUrl) {
              setTimeout(() => {
                if (ncbiRes.submitForm) submitFormSafely(ncbiRes.submitForm);
                else if (ncbiRes.navigateUrl) window.location.assign(ncbiRes.navigateUrl);
              }, 20);
            }
            return false;
          }
        } catch (err) {
          console.error('[VariantHandler] ClinVar gene autofill failed:', err);
          sendResponse({ success: false, error: String(err) });
          return false;
        }
      }

      withSearchInput(
        () => findSearchInputs()[0],
        (inputEl) => {
          try {
            const isUCSC = hostIs(window.location.hostname, 'genome.ucsc.edu');
            if (isUCSC) {
              let primaryPosInput: HTMLInputElement | null = null;
              const related = document.querySelectorAll('input[name="position"], input[name="hgt.positionInput"], #positionInput');
              related.forEach((el) => {
                const input = el as HTMLInputElement;
                if (!primaryPosInput) primaryPosInput = input;
                input.focus();
                setNativeInputValue(input, geneSymbol);
                input.blur();
              });
              setTimeout(() => submitUcscPositionForm(primaryPosInput), 80);
            } else {
              setNativeInputValue(inputEl, geneSymbol);
              maybeSetFranklinAssembly(message.genomeBuild);
            }
            sendResponse({ success: true });
          } catch (err) {
            console.error('[VariantHandler] Autofill gene failed:', err);
            sendResponse({ success: false, error: String(err) });
          }
        },
        () => sendResponse({ success: false, error: noSearchInputError() }),
      );
      return true; // sendResponse may fire after the SPA-render retry window
    } else if (message.type === 'FIND_VARIANT') {
      const proteinChange = typeof message.value === 'string' ? message.value : '';
      const fallbackTerms = Array.isArray(message.fallbackTerms)
        ? message.fallbackTerms.filter((t: unknown): t is string => typeof t === 'string')
        : undefined;
      try {
        const found = findAndHighlightProteinChange(proteinChange, fallbackTerms);
        sendResponse({ success: found });
      } catch (err) {
        sendResponse({ success: false, error: String(err) });
      }
    }
  });

  // The `vh_clear_filters` trigger is only honoured when the extension itself
  // opened this navigation: it stores the exact target URL in session storage
  // before opening the tab, so arbitrary page links cannot spoof the handoff.
  void handleExtensionInitiatedClinVarNavigation();

  async function handleExtensionInitiatedClinVarNavigation(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('vh_clear_filters')) return;

    const variantParam = params.get('variant') || '';
    const geneParam = params.get('gene') || '';
    const termParam = params.get('term') || '';
    const assemblyParam = params.get('assembly') || undefined;
    const pendingPayload: PendingClinVarAutofill | null = geneParam
      ? { type: 'gene', value: geneParam, genomeBuild: assemblyParam }
      : (variantParam || termParam)
      ? { type: 'variant', value: variantParam || termParam, genomeBuild: assemblyParam }
      : null;

    const clearFilterToken = params.get('vh_clear_filters') || '';
    const token =
      clearFilterToken && clearFilterToken !== 'true' ? `nonce:${clearFilterToken}` : undefined;

    let authorised = false;
    try {
      // Ask the background (trusted context) whether the extension itself
      // opened this navigation; content scripts cannot read session storage.
      const current = new URL(window.location.href);
      current.searchParams.delete('vh_clear_filters');
      const response = await chrome.runtime.sendMessage({
        type: 'CONSUME_PENDING_NAV',
        url: current.href,
        ...(token ? { token } : {}),
      }) as { authorised?: boolean } | undefined;
      authorised = !!response?.authorised;
    } catch { /* background unavailable — treat as unauthorised */ }

    // Strip the trigger parameter regardless of origin.
    params.delete('vh_clear_filters');
    const newSearch = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (newSearch ? '?' + newSearch : ''));

    if (!authorised) return;

    if (hostIs(window.location.hostname, 'ncbi.nlm.nih.gov')) {
      isClearFiltersPending = true;
      handleClinVarClearFiltersUrl(pendingPayload);
    }
  }

  if (hostIs(window.location.hostname, 'ncbi.nlm.nih.gov')) {
    handlePendingClinVarAutofill();
  }
}
