/**
 * Variant Handler — useVariantEnrichment
 *
 * Live variant annotation hook backed by the MyVariant.info public API,
 * Ensembl VEP, ClinVar direct, gnomAD v4, and NCBI ALFA.
 *
 * Acts as the L2 enrichment layer: the local parser (L1) runs synchronously
 * and instantly; this hook fires asynchronously after a 300 ms debounce (or
 * immediately via lookupInstantly) and fans out independent providers
 * concurrently at t = 0 while streaming partial annotations into the UI.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { ParsedVariant, GenomeBuild, hasRealAllele } from '../lib/parser';
import { resolveClinVarDirect, ClinVarDirectResult } from '../lib/clinvarDirect';
import { resolveGnomadV4 } from '../lib/ucscGnomad';
import { resolveNcbiAlfa } from '../lib/ncbiAlfa';

import { EnrichmentData, EnrichmentProvider, EnrichmentSourceProvider, UseVariantEnrichmentResult, InFlightEntry } from '../lib/enrichment/types';
import {
  memoryCache,
  cacheReady,
  clearEnrichmentCache,
  savePersistentCache,
  deriveQueryKey,
  isValidCacheEntry,
  DEBOUNCE_MS,
} from '../lib/enrichment/cache';
import { resolveUcscSequence, validateRefAllele, suggestBuildForRefMismatch } from '../lib/enrichment/ucscSequence';
import { parseApiResponse, API_BASE, FIELDS } from '../lib/enrichment/responseParsers';
import { abortableSleep, fetchAlternativeSuggestions, parseRetryAfterSeconds } from '../lib/enrichment/networkServices';

// Re-export public utilities & types for backward compatibility & testing
export type { EnrichmentData, UseVariantEnrichmentResult, InFlightEntry } from '../lib/enrichment/types';
export { deriveQueryKey, clearEnrichmentCache } from '../lib/enrichment/cache';
export { resolveUcscSequence, validateRefAllele, suggestBuildForRefMismatch } from '../lib/enrichment/ucscSequence';
export { parseApiResponse } from '../lib/enrichment/responseParsers';

const GENOMIC_KEY_REGEX =
  /^chr(2[0-2]|1[0-9]|[1-9]|X|Y|MT|M):g\.([0-9]+)(?:[_-]([0-9]+))?(?:([ACGTN\-]+)>([ACGTN\-]+)|(delins|del|ins|dup|inv)([ACGTN]*))$/i;

const inFlightRequests = new Map<string, InFlightEntry>();
let rateLimitResetTime = 0;
const fallbackContextPrefix = Math.random().toString(36).slice(2, 10);
let requestCounter = 0;

function nextRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `vh_${globalThis.crypto.randomUUID()}`;
  }
  return `vh_${fallbackContextPrefix}_${++requestCounter}`;
}

export function _resetRateLimits(): void {
  rateLimitResetTime = 0;
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError';
}

const COMPLEMENT_MAP: Record<string, string> = {
  A: 'T',
  T: 'A',
  C: 'G',
  G: 'C',
  N: 'N',
};

/** Reverse-complements a DNA allele so minus-strand VEP transcript alleles map to forward genomic strand. */
export function reverseComplementDna(seq: string): string {
  let out = '';
  for (let i = seq.length - 1; i >= 0; i--) {
    const ch = seq[i].toUpperCase();
    out += COMPLEMENT_MAP[ch] ?? ch;
  }
  return out;
}

/** Formats a single Ensembl VEP record into a forward-strand genomic HGVSg key (`chrN:g....`). */
export function extractHgvsgFromVepRecord(v: any): string | null {
  const chrom = v?.seq_region_name;
  const start = v?.start;
  const end = v?.end;
  if (!chrom || !start) return null;

  if (typeof v?.hgvsg === 'string' && v.hgvsg.includes(':g.')) {
    const gIdx = v.hgvsg.indexOf(':g.');
    return `chr${chrom}${v.hgvsg.slice(gIdx)}`;
  }

  // Ensembl `vcf_string=1` always uses forward genomic strand coordinates and alleles.
  // Use it directly for concrete single-nucleotide substitutions so minus-strand genes
  // never leak inverted transcript-strand alleles.
  if (typeof v?.vcf_string === 'string') {
    const vcfMatch = v.vcf_string.trim().match(/^([^-]+)-(\d+)-([ACGTN]+)-([ACGTN]+)$/i);
    if (vcfMatch && vcfMatch[3].length === 1 && vcfMatch[4].length === 1) {
      return `chr${chrom}:g.${vcfMatch[2]}${vcfMatch[3].toUpperCase()}>${vcfMatch[4].toUpperCase()}`;
    }
  }

  const alleleString = v?.allele_string;
  if (typeof alleleString !== 'string') return null;
  const parts = alleleString.split('/');
  if (parts.length < 2) return null;

  const isMinusStrand = v?.strand === -1 || v?.strand === '-1';
  const rawRef = parts[0];
  const rawAlt = parts[1];
  const ref = isMinusStrand && rawRef !== '-' && /^[ACGTN]+$/i.test(rawRef)
    ? reverseComplementDna(rawRef)
    : rawRef;
  const alt = isMinusStrand && rawAlt !== '-' && /^[ACGTN]+$/i.test(rawAlt)
    ? reverseComplementDna(rawAlt)
    : rawAlt;
  const range = typeof end === 'number' && end > start ? `${start}_${end}` : String(start);

  if (ref === '-' || alt === '-') {
    if (alt === '-' && /^[ACGTN]+$/i.test(ref)) {
      return `chr${chrom}:g.${range}del`;
    }
    if (ref === '-' && /^[ACGTN]+$/i.test(alt)) {
      const s = Number(start);
      const e = typeof end === 'number' ? end : s;
      const insStart = Math.min(s, e);
      const insEnd = Math.max(s, e) === insStart ? insStart + 1 : Math.max(s, e);
      return `chr${chrom}:g.${insStart}_${insEnd}ins${alt}`;
    }
    return null;
  }

  if (/^[ACGTN]+$/i.test(ref) && /^[ACGTN]+$/i.test(alt)) {
    return `chr${chrom}:g.${range}${ref}>${alt}`;
  }
  return null;
}

/** Formats an out-of-bounds cDNA coordinate error with cross-build or alternative transcript hints. */
async function formatCdnaBoundsError(
  errMsg: string,
  accession: string | undefined,
  changeNotation: string,
  build: GenomeBuild,
  performFetch: (url: string) => Promise<any>,
): Promise<string | null> {
  const boundsMatch = errMsg.match(
    /Unable to map the cDNA coordinates\s+([0-9+-\s*]+) to genomic coordinates for Transcript\s+(?:rna-)?([A-Za-z0-9_.-]+)/i,
  );
  if (!boundsMatch) return null;

  const pos = boundsMatch[1].trim();
  const tx = boundsMatch[2].trim();
  let clearMsg = `No annotations found. A potential transcript-coordinate mismatch was detected: c.${pos} is out of bounds for ${tx}.`;

  const otherBuild: GenomeBuild = build === 'GRCh37' ? 'GRCh38' : 'GRCh37';
  const otherServerBase = otherBuild === 'GRCh37' ? 'https://grch37.rest.ensembl.org' : 'https://rest.ensembl.org';
  let isValidOnOther = false;
  if (accession) {
    const otherVepUrl = `${otherServerBase}/vep/homo_sapiens/hgvs/${encodeURIComponent(accession)}:${encodeURIComponent(changeNotation)}?content-type=application/json&hgvs=1&mane=1&vcf_string=1`;
    try {
      const otherVepData = await performFetch(otherVepUrl);
      if (Array.isArray(otherVepData) && otherVepData.length > 0) {
        isValidOnOther = true;
      }
    } catch {
      // ignore cross-build probe failure
    }
  }

  if (isValidOnOther) {
    clearMsg += ` Switch build to ${otherBuild}?`;
  } else {
    const alternatives = await fetchAlternativeSuggestions(changeNotation, performFetch);
    if (alternatives.length > 0) {
      clearMsg += ` Did you mean: ${alternatives.join(' or ')}?`;
    }
  }
  return clearMsg;
}

const CANONICAL_SOURCE_ORDER: readonly EnrichmentSourceProvider[] = ['myvariant', 'ensembl', 'clinvar'];

function addEnrichmentSource(target: EnrichmentData, provider: EnrichmentSourceProvider): void {
  const nextSet = new Set<EnrichmentSourceProvider>(target.sources ?? []);
  if (target.source !== 'none' && target.source !== 'both') {
    nextSet.add(target.source);
  }
  nextSet.add(provider);
  target.sources = CANONICAL_SOURCE_ORDER.filter((p) => nextSet.has(p));

  if (target.source === 'none') {
    target.source = provider;
  } else if (target.source !== provider) {
    target.source = 'both';
  }
}

/** Selects the highest-priority VEP transcript consequence and merges it into `target`. */
function applyVepConsequences(
  vepArr: any[],
  target: EnrichmentData,
  fallbackChangeType?: string,
): boolean {
  if (!Array.isArray(vepArr) || vepArr.length === 0) return false;
  const v = vepArr[0];
  const rawHgvsg =
    v.hgvsg ||
    (Array.isArray(v.colocated_variants)
      ? v.colocated_variants.find((cv: any) => cv.id?.startsWith('chr'))?.id
      : undefined);
  if (rawHgvsg && !target.hgvsg) {
    target.hgvsg = Array.isArray(rawHgvsg) ? rawHgvsg[0] : rawHgvsg;
  }

  const consequences = v.transcript_consequences || [];
  const getConsequenceScore = (c: any): number => {
    let score = 0;
    const isMane = !!c.mane_select || (Array.isArray(c.mane) && c.mane.includes('MANE_Select'));
    if (isMane) score += 1000;
    const hasHgvsp = !!c.hgvsp;
    const hasHgvsc = !!c.hgvsc || (c.cds_start !== undefined && c.cds_start !== null);
    const isProteinCoding = c.biotype === 'protein_coding';
    if (hasHgvsp && isProteinCoding) score += 100;
    else if (hasHgvsp) score += 50;
    else if (hasHgvsc && isProteinCoding) score += 30;
    else if (hasHgvsc) score += 10;
    return score;
  };

  const sortedCons = [...consequences].sort(
    (a: any, b: any) => getConsequenceScore(b) - getConsequenceScore(a),
  );
  const bestCons = sortedCons[0];
  if (!bestCons) return false;

  if (bestCons.gene_symbol) {
    target.geneSymbol = bestCons.gene_symbol;
  }

  if (bestCons.hgvsc) {
    const parts = bestCons.hgvsc.split(':');
    if (parts.length > 1) {
      const rawMane = bestCons.mane_select || bestCons.refseq_match;
      const nmMatch = typeof rawMane === 'string' ? rawMane.match(/NM_\d+(?:\.\d+)?/i) : null;
      target.transcript = nmMatch ? nmMatch[0] : target.transcript || parts[0];
      target.codingChange = parts[1];
    } else if (bestCons.hgvsc.startsWith('c.')) {
      target.codingChange = bestCons.hgvsc;
    }
  } else {
    let constructedChange = '';
    const cdsStartVal =
      bestCons.cds_start !== undefined && bestCons.cds_start !== null
        ? parseInt(bestCons.cds_start, 10)
        : NaN;
    const cdsEndVal =
      bestCons.cds_end !== undefined && bestCons.cds_end !== null
        ? parseInt(bestCons.cds_end, 10)
        : cdsStartVal;
    if (!isNaN(cdsStartVal)) {
      const variantAllele =
        typeof bestCons.variant_allele === 'string' ? bestCons.variant_allele.toLowerCase() : '';
      if (variantAllele === 'deletion' || variantAllele === 'del' || fallbackChangeType === 'del') {
        constructedChange =
          cdsStartVal !== cdsEndVal && !isNaN(cdsEndVal)
            ? `c.${cdsStartVal}_${cdsEndVal}del`
            : `c.${cdsStartVal}del`;
      } else if (
        variantAllele === 'duplication' ||
        variantAllele === 'dup' ||
        fallbackChangeType === 'dup'
      ) {
        constructedChange =
          cdsStartVal !== cdsEndVal && !isNaN(cdsEndVal)
            ? `c.${cdsStartVal}_${cdsEndVal}dup`
            : `c.${cdsStartVal}dup`;
      } else if (
        variantAllele === 'inversion' ||
        variantAllele === 'inv' ||
        fallbackChangeType === 'inv'
      ) {
        constructedChange =
          cdsStartVal !== cdsEndVal && !isNaN(cdsEndVal)
            ? `c.${cdsStartVal}_${cdsEndVal}inv`
            : `c.${cdsStartVal}inv`;
      } else if (
        variantAllele === 'insertion' ||
        variantAllele === 'ins' ||
        fallbackChangeType === 'ins'
      ) {
        constructedChange =
          cdsStartVal !== cdsEndVal && !isNaN(cdsEndVal)
            ? `c.${cdsStartVal}_${cdsEndVal}ins`
            : `c.${cdsStartVal}ins`;
      }
    }

    if (constructedChange) {
      target.codingChange = constructedChange;
      const resolvedTx = bestCons.mane_select
        ? typeof bestCons.mane_select === 'string'
          ? bestCons.mane_select.split(' ')[0]
          : undefined
        : bestCons.transcript_id;
      if (resolvedTx) {
        target.transcript = resolvedTx;
      }
    }
  }

  if (bestCons.hgvsp) {
    const parts = bestCons.hgvsp.split(':');
    target.proteinChange = parts.length > 1 ? parts[1] : parts[0];
  } else {
    if (target.proteinChange) {
      target.proteinNote = `${target.proteinChange} in alternative transcript`;
    }
    target.proteinChange = undefined;
  }

  if (target.geneSymbol || target.codingChange) {
    addEnrichmentSource(target, 'ensembl');
  }

  return true;
}

/** Creates an abort-aware fetcher routed through the MV3 background worker or direct fetch. */
function createPerformFetch(signal: AbortSignal): (targetUrl: string) => Promise<any> {
  return async (targetUrl: string) => {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      const requestId = nextRequestId();
      const response = await new Promise<{
        success: boolean;
        data?: any;
        error?: string;
        is429?: boolean;
        retryAfter?: number;
        aborted?: boolean;
      }>((resolve, reject) => {
        let settled = false;

        const onAbort = () => {
          if (settled) return;
          settled = true;
          try {
            chrome.runtime.sendMessage(
              { type: 'ABORT_VARIANT_ENRICHMENT', requestId },
              () => {
                void chrome.runtime?.lastError;
              },
            );
          } catch {
            // Extension context may be invalidated during unload
          }
          reject(new DOMException('Aborted', 'AbortError'));
        };

        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });

        chrome.runtime.sendMessage(
          { type: 'FETCH_VARIANT_ENRICHMENT', url: targetUrl, requestId },
          (res) => {
            signal.removeEventListener('abort', onAbort);
            const err = chrome.runtime?.lastError;
            if (settled) return;
            settled = true;
            if (err) {
              resolve({ success: false, error: err.message });
            } else if (res?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
            } else {
              resolve(res || { success: false, error: 'No response from background worker' });
            }
          },
        );
      });

      if (!response.success) {
        if (response.is429) {
          const errObj = new Error('Too many requests') as any;
          errObj.is429 = true;
          errObj.retryAfter = response.retryAfter;
          throw errObj;
        }
        throw new Error(response.error || 'Failed to fetch variant enrichment');
      }
      return response.data;
    }

    const res = await fetch(targetUrl, {
      signal,
      headers: { Accept: 'application/json' },
    });
    if (res.status === 429) {
      const retryAfter = parseRetryAfterSeconds(res.headers.get('Retry-After'), 5);
      const errObj = new Error('Too many requests') as any;
      errObj.is429 = true;
      errObj.retryAfter = retryAfter;
      throw errObj;
    }
    if (!res.ok) {
      if (res.status === 404) {
        return { notfound: true };
      }
      try {
        const text = await res.text();
        let parsedJson: any = null;
        try {
          parsedJson = JSON.parse(text);
        } catch {
          if (text && text.length < 200 && !text.includes('<html>')) {
            throw new Error(text);
          }
        }
        if (parsedJson && typeof parsedJson.error === 'string' && parsedJson.error) {
          throw new Error(parsedJson.error);
        }
      } catch (bodyErr: any) {
        throw bodyErr;
      }
      const statusText =
        res.statusText || (res.status === 400 ? 'Bad Request' : res.status === 404 ? 'Not Found' : 'Error');
      throw new Error(`API error ${res.status}: ${statusText}`);
    }
    return await res.json();
  };
}

export function useVariantEnrichment(
  parsed: ParsedVariant,
  enabled: boolean,
  build: GenomeBuild,
): UseVariantEnrichmentResult {
  const [enrichment, setEnrichment] = useState<EnrichmentData | null>(null);
  const [isLoading, setIsLoading]   = useState(false);
  const [progress, setProgress]     = useState<string | null>(null);
  const [error, setError]           = useState<string | null>(null);

  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef      = useRef<AbortController | null>(null);
  const ownedControllersRef = useRef<Map<string, AbortController>>(new Map());
  const currentQueryKeyRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);

  const abortOwnedRequests = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    for (const [key, controller] of ownedControllersRef.current.entries()) {
      controller.abort();
      const active = inFlightRequests.get(key);
      if (active?.abortController === controller) {
        inFlightRequests.delete(key);
      }
    }
    ownedControllersRef.current.clear();
  }, []);

  const resetEnrichmentState = useCallback(() => {
    requestSeqRef.current++;
    currentQueryKeyRef.current = null;
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    abortOwnedRequests();
    setEnrichment(null);
    setError(null);
    setIsLoading(false);
    setProgress(null);
  }, [abortOwnedRequests]);

  const fetchEnrichment = useCallback(
    async (
      queryKey: string,
      buildArg: GenomeBuild | undefined,
      forceFresh = false,
      currentParsed = parsed,
    ): Promise<EnrichmentData | undefined> => {
      const activeParsed = currentParsed;
      const selectedBuild: GenomeBuild = buildArg === 'GRCh37' ? 'GRCh37' : 'GRCh38';
      const mvAssembly = selectedBuild === 'GRCh37' ? 'hg19' : 'hg38';
      const reqSeq = ++requestSeqRef.current;

      if (forceFresh) {
        memoryCache.delete(queryKey);
        savePersistentCache(memoryCache);
        const existing = inFlightRequests.get(queryKey);
        if (existing) {
          existing.abortController.abort();
          inFlightRequests.delete(queryKey);
        }
      }

      // Ensure session-storage preload has completed before the first cache read
      await cacheReady;
      if (requestSeqRef.current !== reqSeq || currentQueryKeyRef.current !== queryKey) {
        return undefined;
      }

      if (!forceFresh) {
        const cached = memoryCache.get(queryKey);
        if (cached) {
          if (isValidCacheEntry(queryKey, cached)) {
            if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
              setEnrichment(cached);
              setIsLoading(false);
              setProgress(null);
            }
            return cached;
          }
          memoryCache.delete(queryKey);
          savePersistentCache(memoryCache);
        }
      }

      setIsLoading(true);
      setProgress(forceFresh ? 'Refreshing annotations...' : 'Querying annotations...');
      setError(null);

      let entry = inFlightRequests.get(queryKey);
      if (!entry) {
        const abortController = new AbortController();
        abortRef.current = abortController;

        interface ResolvedCoordContext {
          activeQueryKey: string;
          genomicMatch: RegExpMatchArray | null;
          initialVepData?: any[];
          resolvedHgvsg?: string;
        }

        const promise = (async (): Promise<EnrichmentData> => {
          const outerPerformFetch = createPerformFetch(abortController.signal);
          const rawQueryKey = queryKey.replace(/@(GRCh38|GRCh37)$/, '');
          const initialGenomicMatch = rawQueryKey.match(GENOMIC_KEY_REGEX);
          const isRsIdInput = /^rs\d+$/i.test(rawQueryKey);
          const targetSymbolOrTx = activeParsed.transcript || activeParsed.geneSymbol;

          const providerStatus: Record<EnrichmentProvider, 'pending' | 'ok' | 'skipped' | 'error'> = {
            myvariant: 'pending',
            vep: 'pending',
            clinvar: 'pending',
            gnomadV4: selectedBuild === 'GRCh38' ? 'pending' : 'skipped',
            alfa: 'pending',
          };

          // Commutative progressive accumulator (protected by authority flags) preserved across 429 retries
          const enrichmentData: EnrichmentData = {
            source: 'none',
            fetchedAt: Date.now(),
            ...(activeParsed.rsId ? { rsId: activeParsed.rsId } : {}),
            ...(activeParsed.codingChange ? { codingChange: activeParsed.codingChange } : {}),
            ...(activeParsed.geneSymbol ? { geneSymbol: activeParsed.geneSymbol } : {}),
            ...(initialGenomicMatch ? { hgvsg: rawQueryKey } : {}),
            providerStatus,
          };

          let hasAuthoritativeClinVar = false;
          let hasVepConsequences = false;
          let versionWarning: string | undefined;
          let refMismatch: string | undefined;
          let refMismatchProbe: ParsedVariant | undefined;
          let refValidated = false;
          let resolvedCoordCtx: ResolvedCoordContext | null = null;
          let attempts = 0;

          while (attempts < 3) {
            if (attempts > 0) {
              enrichmentData.fetchedAt = Date.now();
              for (const provider of Object.keys(providerStatus) as EnrichmentProvider[]) {
                if (providerStatus[provider] !== 'ok' && providerStatus[provider] !== 'skipped') {
                  providerStatus[provider] = 'pending';
                }
              }
            }

            if (Date.now() < rateLimitResetTime) {
              const waitMs = rateLimitResetTime - Date.now();
              if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
                setProgress(`Rate limited. Waiting ${Math.ceil(waitMs / 1000)}s before retry...`);
              }
              await abortableSleep(waitMs, abortController.signal);
            }

            const attemptController = new AbortController();
            const forwardOuterAbort = () => attemptController.abort();
            if (abortController.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            abortController.signal.addEventListener('abort', forwardOuterAbort, { once: true });
            const performFetch = createPerformFetch(attemptController.signal);
            const isAttemptAborted = () =>
              abortController.signal.aborted || attemptController.signal.aborted;

            try {
              const mergeSource = (provider: EnrichmentSourceProvider) => {
                addEnrichmentSource(enrichmentData, provider);
              };

              const publishProgress = () => {
                if (
                  !isAttemptAborted() &&
                  currentQueryKeyRef.current === queryKey &&
                  requestSeqRef.current === reqSeq
                ) {
                  setEnrichment({
                    ...enrichmentData,
                    ...(enrichmentData.sources ? { sources: [...enrichmentData.sources] } : {}),
                    providerStatus: { ...providerStatus },
                  });
                }
              };

              // Idempotent ALFA trigger: launches as soon as rsId + concrete altAllele are known
              let alfaPromise: Promise<void> | null = null;
              const maybeStartAlfa = () => {
                if (
                  alfaPromise ||
                  providerStatus.alfa === 'ok' ||
                  providerStatus.alfa === 'skipped' ||
                  isAttemptAborted()
                ) {
                  return;
                }
                const rsId = enrichmentData.rsId || activeParsed.rsId;
                const altRaw = enrichmentData.hgvsg
                  ? enrichmentData.hgvsg.split('>')[1] || activeParsed.alt
                  : activeParsed.alt;
                const altAllele = altRaw ? altRaw.replace(/@(GRCh38|GRCh37)$/, '') : undefined;
                if (!rsId || !altAllele || altAllele === '-' || !/^[ACGTN]+$/i.test(altAllele)) return;

                let alfaHadError = false;
                const trackedAlfaFetch = async (url: string) => {
                  try {
                    return await performFetch(url);
                  } catch (err: any) {
                    if (!isAbortError(err) && !err?.is429) alfaHadError = true;
                    throw err;
                  }
                };

                const started = (async () => {
                  try {
                    const alfaRes = await resolveNcbiAlfa(rsId, altAllele, trackedAlfaFetch);
                    if (isAttemptAborted()) return;
                    if (alfaRes.alfaAf !== undefined) {
                      enrichmentData.alfaAf = alfaRes.alfaAf;
                    }
                    providerStatus.alfa = alfaHadError ? 'error' : 'ok';
                    publishProgress();
                  } catch (alfaErr: any) {
                    if (isAbortError(alfaErr) || alfaErr?.is429) throw alfaErr;
                    console.warn('[VariantHandler] ALFA fetch failed:', alfaErr);
                    if (!isAttemptAborted()) {
                      providerStatus.alfa = 'error';
                      publishProgress();
                    }
                  }
                })();
                // Prevent unhandled rejection if another provider throws 429 before await alfaPromise
                started.catch(() => {});
                alfaPromise = started;
              };

              const needsStructuralUcsc = Boolean(
                initialGenomicMatch &&
                  initialGenomicMatch[6] &&
                  !(hasRealAllele(initialGenomicMatch[4]) && hasRealAllele(initialGenomicMatch[5])),
              );

              const needsStep0Vep = Boolean(
                !initialGenomicMatch &&
                  !isRsIdInput &&
                  targetSymbolOrTx &&
                  (activeParsed.codingChange || activeParsed.proteinChange),
              );

              // Kick off Step 0 VEP HGVS or UCSC structural sequence resolution at t=0
              const coordReadyPromise: Promise<ResolvedCoordContext> = (async () => {
                if (resolvedCoordCtx) {
                  return resolvedCoordCtx;
                }
                if (needsStructuralUcsc) {
                  const ucscRes = await resolveUcscSequence(activeParsed, selectedBuild, performFetch);
                  if (ucscRes) {
                    enrichmentData.hgvsg = ucscRes.resolvedHgvsg;
                    mergeSource('myvariant');
                    publishProgress();
                    resolvedCoordCtx = {
                      activeQueryKey: ucscRes.resolvedHgvsg,
                      genomicMatch: ucscRes.resolvedHgvsg.match(GENOMIC_KEY_REGEX),
                      resolvedHgvsg: ucscRes.resolvedHgvsg,
                    };
                    return resolvedCoordCtx;
                  }
                  resolvedCoordCtx = { activeQueryKey: rawQueryKey, genomicMatch: initialGenomicMatch };
                  return resolvedCoordCtx;
                }

                if (needsStep0Vep && targetSymbolOrTx) {
                  if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
                    setProgress(
                      activeParsed.geneSymbol && !activeParsed.transcript
                        ? `Mapping ${activeParsed.geneSymbol} coordinates and MANE transcript via VEP...`
                        : 'Mapping transcript coordinates via VEP...',
                    );
                  }
                  const serverBase =
                    selectedBuild === 'GRCh37' ? 'https://grch37.rest.ensembl.org' : 'https://rest.ensembl.org';
                  const changeNotation = (activeParsed.codingChange || activeParsed.proteinChange)!;
                  const hgvsNotation = `${targetSymbolOrTx}:${changeNotation}`;
                  const vepUrl = `${serverBase}/vep/homo_sapiens/hgvs/${encodeURIComponent(hgvsNotation)}?content-type=application/json&hgvs=1&mane=1&vcf_string=1`;

                  let vepData: any[] | undefined;
                  try {
                    const resData = await performFetch(vepUrl);
                    if (Array.isArray(resData) && resData.length > 0) {
                      vepData = resData;
                    }
                  } catch (vepErr: any) {
                    if (isAbortError(vepErr) || vepErr?.is429) throw vepErr;
                    console.warn('[VariantHandler] VEP HGVS lookup failed during initial resolution:', vepErr);

                    const errMsg = vepErr?.message || '';
                    const missingTxMatch = errMsg.match(
                      /Could not get a Transcript object for\s+['"]?((?:ENST|NM_|NR_|XM_|XR_|NP_|LRG_)\d+)(?:\.(\d+))?['"]?/i,
                    );
                    let versionRetrySuccess = false;
                    if (missingTxMatch && missingTxMatch[2]) {
                      const baseAccession = missingTxMatch[1];
                      const version = missingTxMatch[2];
                      try {
                        if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
                          setProgress('Retrying with corrected transcript version...');
                        }
                        const retryUrl = `${serverBase}/vep/homo_sapiens/hgvs/${encodeURIComponent(baseAccession)}:${encodeURIComponent(changeNotation)}?content-type=application/json&hgvs=1&mane=1&vcf_string=1`;
                        const retryData = await performFetch(retryUrl);
                        if (Array.isArray(retryData) && retryData.length > 0 && extractHgvsgFromVepRecord(retryData[0])) {
                          vepData = retryData;
                          versionWarning = `Transcript version ${baseAccession}.${version} not found. Auto-resolved to latest sequence.`;
                          enrichmentData.refMismatch = versionWarning;
                          versionRetrySuccess = true;
                        }
                      } catch (retryErr: any) {
                        if (isAbortError(retryErr) || retryErr?.is429) throw retryErr;
                        console.warn('[VariantHandler] VEP version retry failed:', retryErr);
                        const formattedErr = await formatCdnaBoundsError(
                          retryErr?.message || '',
                          baseAccession,
                          changeNotation,
                          selectedBuild,
                          performFetch,
                        );
                        if (formattedErr) throw new Error(formattedErr);
                      }
                    }

                    if (!versionRetrySuccess) {
                      const formattedErr = await formatCdnaBoundsError(
                        errMsg,
                        activeParsed.transcript,
                        changeNotation,
                        selectedBuild,
                        performFetch,
                      );
                      if (formattedErr) throw new Error(formattedErr);
                      throw vepErr;
                    }
                  }

                  if (vepData && vepData.length > 0) {
                    const genomicActiveKey = extractHgvsgFromVepRecord(vepData[0]);
                    if (genomicActiveKey) {
                      enrichmentData.hgvsg = genomicActiveKey;
                    }
                    if (Array.isArray(vepData[0].transcript_consequences) && vepData[0].transcript_consequences.length > 0) {
                      if (applyVepConsequences(vepData, enrichmentData)) {
                        hasVepConsequences = true;
                      }
                      if (
                        activeParsed.geneSymbol &&
                        !activeParsed.transcript &&
                        enrichmentData.transcript &&
                        requestSeqRef.current === reqSeq &&
                        currentQueryKeyRef.current === queryKey
                      ) {
                        setProgress(`Resolved ${activeParsed.geneSymbol} to MANE Select ${enrichmentData.transcript}`);
                      }
                    }
                    providerStatus.vep = 'ok';
                    maybeStartAlfa();
                    publishProgress();

                    const nextKey = genomicActiveKey || rawQueryKey;
                    resolvedCoordCtx = {
                      activeQueryKey: nextKey,
                      genomicMatch: nextKey.match(GENOMIC_KEY_REGEX),
                      initialVepData: vepData,
                    };
                    return resolvedCoordCtx;
                  }
                }

                resolvedCoordCtx = { activeQueryKey: rawQueryKey, genomicMatch: initialGenomicMatch };
                return resolvedCoordCtx;
              })();
              coordReadyPromise.catch(() => {});

              // ── Task 1: Reference Allele Validation (only user-supplied genomic alleles, non-blocking) ──
              const refValidateTask = (async () => {
                if (refValidated || !initialGenomicMatch) return;
                const ref = initialGenomicMatch[4];
                const alt = initialGenomicMatch[5];
                if (!hasRealAllele(ref) || !hasRealAllele(alt)) return;

                const probeParsed: ParsedVariant = {
                  ...activeParsed,
                  chromosome: initialGenomicMatch[1],
                  position: initialGenomicMatch[2],
                  ref,
                  alt,
                };
                const validationRes = await validateRefAllele(probeParsed, selectedBuild, performFetch);
                if (isAttemptAborted()) return;
                refValidated = true;
                if (validationRes) {
                  refMismatch = validationRes;
                  refMismatchProbe = probeParsed;
                  enrichmentData.refMismatch = validationRes;
                  publishProgress();
                }
              })();

              // ── Task 2: MyVariant.info (native ?assembly=hg38|hg19, direct /v1/query for rsID) ──
              const myVariantTask = (async () => {
                if (providerStatus.myvariant === 'ok' || providerStatus.myvariant === 'skipped') return;
                let mvData: any;
                let mvQueryKey = rawQueryKey;
                let mvHadError = false;

                if (isRsIdInput) {
                  const rsQuery = `dbsnp.rsid:${rawQueryKey.toLowerCase()}`;
                  const queryUrl = `https://myvariant.info/v1/query?q=${encodeURIComponent(rsQuery)}&assembly=${mvAssembly}&fields=${FIELDS}&size=1`;
                  try {
                    mvData = await performFetch(queryUrl);
                  } catch (mvErr: any) {
                    if (isAbortError(mvErr) || mvErr?.is429) throw mvErr;
                    console.warn('[VariantHandler] MyVariant rsID query failed:', mvErr);
                    mvHadError = true;
                    mvData = { notfound: true };
                  }
                } else {
                  const ctx = await coordReadyPromise;
                  mvQueryKey = ctx.activeQueryKey;
                  const directUrl = `${API_BASE}/${encodeURIComponent(mvQueryKey)}?assembly=${mvAssembly}&fields=${FIELDS}`;
                  let directFailed = false;
                  try {
                    mvData = await performFetch(directUrl);
                  } catch (mvErr: any) {
                    if (isAbortError(mvErr) || mvErr?.is429) throw mvErr;
                    console.warn('[VariantHandler] MyVariant direct ID lookup failed:', mvErr);
                    directFailed = true;
                    mvData = { notfound: true };
                  }

                  if (
                    (!mvData || mvData.notfound || mvData.error) &&
                    ctx.genomicMatch &&
                    hasRealAllele(ctx.genomicMatch[4]) &&
                    hasRealAllele(ctx.genomicMatch[5])
                  ) {
                    const chrom = ctx.genomicMatch[1];
                    const pos = ctx.genomicMatch[2];
                    const ref = ctx.genomicMatch[4] || '';
                    const alt = ctx.genomicMatch[5] || '';
                    const q = `chrom:${chrom} AND (pos:${pos} OR clinvar.hg38.start:${pos} OR hg38.start:${pos} OR clinvar.hg19.start:${pos} OR hg19.start:${pos}) AND (ref:"${ref}" OR clinvar.ref:"${ref}") AND (alt:"${alt}" OR clinvar.alt:"${alt}")`;
                    const fallbackUrl = `https://myvariant.info/v1/query?q=${encodeURIComponent(q)}&assembly=${mvAssembly}&fields=${FIELDS}&size=1`;
                    try {
                      const fallbackData = await performFetch(fallbackUrl);
                      if (fallbackData && Array.isArray(fallbackData.hits) && fallbackData.hits.length > 0) {
                        mvData = fallbackData.hits[0];
                        directFailed = false;
                      }
                    } catch (err: any) {
                      if (isAbortError(err) || err?.is429) throw err;
                      console.warn('[VariantHandler] Fallback genomic search query failed:', err);
                      mvHadError = true;
                    }
                  }
                  if (directFailed) {
                    mvHadError = true;
                  }
                }

                if (mvData && Array.isArray(mvData.hits)) {
                  mvData = mvData.hits.length > 0 ? mvData.hits[0] : { notfound: true };
                }

                if (isAttemptAborted()) return;

                const mvParsed = parseApiResponse(mvData, mvQueryKey, mvAssembly);
                if (mvParsed.source === 'myvariant') {
                  mergeSource('myvariant');
                }

                if (mvParsed.rsId && !enrichmentData.rsId) enrichmentData.rsId = mvParsed.rsId;
                if (mvParsed.gnomadAf !== undefined) enrichmentData.gnomadAf = mvParsed.gnomadAf;
                if (mvParsed.gnomadAc !== undefined) enrichmentData.gnomadAc = mvParsed.gnomadAc;
                if (mvParsed.gnomadAn !== undefined) enrichmentData.gnomadAn = mvParsed.gnomadAn;
                if (mvParsed.gnomadVersion) enrichmentData.gnomadVersion = mvParsed.gnomadVersion;
                if (mvParsed.caddPhred !== undefined) enrichmentData.caddPhred = mvParsed.caddPhred;
                if (mvParsed.revelScore !== undefined) enrichmentData.revelScore = mvParsed.revelScore;
                if (mvParsed.amScore !== undefined) enrichmentData.amScore = mvParsed.amScore;
                if (mvParsed.amPred !== undefined) enrichmentData.amPred = mvParsed.amPred;

                if (!hasAuthoritativeClinVar) {
                  if (mvParsed.clinvarSignificance) {
                    enrichmentData.clinvarSignificance = mvParsed.clinvarSignificance;
                  }
                  if (mvParsed.clinvarReview) {
                    enrichmentData.clinvarReview = mvParsed.clinvarReview;
                  }
                }

                if (!hasVepConsequences) {
                  if (mvParsed.geneSymbol && !enrichmentData.geneSymbol) {
                    enrichmentData.geneSymbol = mvParsed.geneSymbol;
                  }
                  if (
                    mvParsed.transcript &&
                    (!enrichmentData.transcript || !/\.\d+$/.test(enrichmentData.transcript))
                  ) {
                    enrichmentData.transcript = mvParsed.transcript;
                  }
                  if (mvParsed.codingChange && !enrichmentData.codingChange) {
                    enrichmentData.codingChange = mvParsed.codingChange;
                  }
                  if (mvParsed.proteinChange && !enrichmentData.proteinChange) {
                    enrichmentData.proteinChange = mvParsed.proteinChange;
                  }
                } else {
                  if (mvParsed.geneSymbol && !enrichmentData.geneSymbol) {
                    enrichmentData.geneSymbol = mvParsed.geneSymbol;
                  }
                  if (mvParsed.codingChange && !enrichmentData.codingChange) {
                    enrichmentData.codingChange = mvParsed.codingChange;
                  }
                }

                if (!enrichmentData.hgvsg) {
                  if (typeof mvData?._id === 'string' && /^chr[^:]+:g\./i.test(mvData._id)) {
                    enrichmentData.hgvsg = mvData._id;
                  } else if (mvParsed.hgvsg) {
                    enrichmentData.hgvsg = mvParsed.hgvsg;
                  }
                }

                providerStatus.myvariant = mvHadError ? 'error' : 'ok';
                maybeStartAlfa();
                publishProgress();
              })();

              // ── Task 3: Ensembl VEP Region Consequences (skipped if Step 0 already returned them) ──
              const vepRegionTask = (async () => {
                if (providerStatus.vep === 'ok' || providerStatus.vep === 'skipped') return;
                // Step 0 already ran /vep/homo_sapiens/hgvs/ and applied consequences; no duplicate region call
                if (needsStep0Vep) {
                  await coordReadyPromise;
                  providerStatus.vep = 'ok';
                  return;
                }

                let gm = initialGenomicMatch;
                if (!gm && isRsIdInput) {
                  await myVariantTask;
                  if (enrichmentData.hgvsg) {
                    gm = enrichmentData.hgvsg.match(GENOMIC_KEY_REGEX);
                  }
                }
                if (!gm) {
                  providerStatus.vep = 'skipped';
                  publishProgress();
                  return;
                }

                const chrom = gm[1];
                const pos = gm[2];
                const endPos = gm[3] || pos;
                const alt = gm[5] || '';
                const changeType = gm[6]?.toLowerCase();
                const changeSeq = gm[7] || '';

                let vepAlt = alt.startsWith('>') ? alt.slice(1) : alt;
                if (changeType === 'del') vepAlt = '-';
                else if (changeType === 'ins' || changeType === 'delins') vepAlt = changeSeq || 'N';
                else if (changeType === 'dup') vepAlt = 'duplication';
                else if (changeType === 'inv') vepAlt = 'inversion';

                if (!vepAlt) {
                  providerStatus.vep = 'skipped';
                  publishProgress();
                  return;
                }

                const serverBase =
                  selectedBuild === 'GRCh37' ? 'https://grch37.rest.ensembl.org' : 'https://rest.ensembl.org';
                const vepUrl = `${serverBase}/vep/homo_sapiens/region/${chrom}:${pos}-${endPos}:1/${vepAlt}?content-type=application/json&hgvs=1&mane=1`;

                try {
                  const vepData = await performFetch(vepUrl);
                  if (isAttemptAborted()) return;
                  if (Array.isArray(vepData) && vepData.length > 0) {
                    if (applyVepConsequences(vepData, enrichmentData, changeType)) {
                      hasVepConsequences = true;
                    }
                  }
                  providerStatus.vep = 'ok';
                  maybeStartAlfa();
                  publishProgress();
                } catch (e: any) {
                  if (isAbortError(e) || e?.is429) throw e;
                  console.warn('[VariantHandler] Ensembl VEP query failed:', e);
                  providerStatus.vep = 'error';
                  publishProgress();
                }
              })();

              // ── Task 4: UCSC gnomAD v4.1 (GRCh38 only; fires at t=0 for genomic SNVs) ──
              const gnomadTask = (async () => {
                if (
                  selectedBuild !== 'GRCh38' ||
                  providerStatus.gnomadV4 === 'ok' ||
                  providerStatus.gnomadV4 === 'skipped'
                ) {
                  return;
                }

                let hgvsForGnomad = '';
                if (initialGenomicMatch && hasRealAllele(initialGenomicMatch[4]) && hasRealAllele(initialGenomicMatch[5])) {
                  hgvsForGnomad = rawQueryKey;
                } else {
                  const ctx = await coordReadyPromise;
                  if (ctx.activeQueryKey.includes(':g.')) {
                    hgvsForGnomad = ctx.activeQueryKey;
                  } else if (isRsIdInput) {
                    await myVariantTask;
                    hgvsForGnomad = enrichmentData.hgvsg || '';
                  }
                }

                if (!hgvsForGnomad || !/^chr([^:]+):g\.(\d+)[A-Z]+>[A-Z]+$/i.test(hgvsForGnomad)) {
                  providerStatus.gnomadV4 = 'skipped';
                  publishProgress();
                  return;
                }

                let gnomadHadError = false;
                const trackedGnomadFetch = async (url: string) => {
                  try {
                    return await performFetch(url);
                  } catch (err: any) {
                    if (!isAbortError(err) && !err?.is429) gnomadHadError = true;
                    throw err;
                  }
                };

                try {
                  const gnomadV4Res = await resolveGnomadV4(hgvsForGnomad, trackedGnomadFetch);
                  if (isAttemptAborted()) return;

                  if (gnomadV4Res.gnomadV4ExomeAf !== undefined) {
                    enrichmentData.gnomadV4ExomeAf = gnomadV4Res.gnomadV4ExomeAf;
                  }
                  if (gnomadV4Res.gnomadV4ExomeAc !== undefined) {
                    enrichmentData.gnomadV4ExomeAc = gnomadV4Res.gnomadV4ExomeAc;
                  }
                  if (gnomadV4Res.gnomadV4ExomeAn !== undefined) {
                    enrichmentData.gnomadV4ExomeAn = gnomadV4Res.gnomadV4ExomeAn;
                  }
                  if (gnomadV4Res.gnomadV4GenomeAf !== undefined) {
                    enrichmentData.gnomadV4GenomeAf = gnomadV4Res.gnomadV4GenomeAf;
                  }
                  if (gnomadV4Res.gnomadV4GenomeAc !== undefined) {
                    enrichmentData.gnomadV4GenomeAc = gnomadV4Res.gnomadV4GenomeAc;
                  }
                  if (gnomadV4Res.gnomadV4GenomeAn !== undefined) {
                    enrichmentData.gnomadV4GenomeAn = gnomadV4Res.gnomadV4GenomeAn;
                  }
                  providerStatus.gnomadV4 = gnomadHadError ? 'error' : 'ok';
                  publishProgress();
                } catch (e: any) {
                  if (isAbortError(e) || e?.is429) throw e;
                  console.warn('[VariantHandler] UCSC gnomAD v4 query failed:', e);
                  providerStatus.gnomadV4 = 'error';
                  publishProgress();
                }
              })();

              // ── Task 5: ClinVar E-utilities Direct (starts at t=0; exact coords beat rsID) ──
              const initialClinvarQuery =
                activeParsed.transcript && (activeParsed.codingChange || activeParsed.proteinChange)
                  ? `${activeParsed.transcript}:${activeParsed.codingChange || activeParsed.proteinChange}`
                  : initialGenomicMatch && !needsStructuralUcsc
                  ? rawQueryKey
                  : activeParsed.rsId || '';

              let initialClinvarHadError = false;
              const skipClinvar = providerStatus.clinvar === 'ok' || providerStatus.clinvar === 'skipped';
              const initialClinvarPromise: Promise<ClinVarDirectResult> | null =
                !skipClinvar && initialClinvarQuery
                  ? resolveClinVarDirect(initialClinvarQuery, selectedBuild, {
                      performFetch,
                      build: selectedBuild,
                      throwOnError: true,
                    }).catch((e: any): ClinVarDirectResult => {
                      if (isAbortError(e) || e?.is429) throw e;
                      initialClinvarHadError = true;
                      console.warn('[VariantHandler] ClinVar direct resolution skipped:', e);
                      return {};
                    })
                  : null;
              if (initialClinvarPromise) {
                initialClinvarPromise.catch(() => {});
              }

              const clinvarTask = (async () => {
                if (skipClinvar) return;
                let clinvarHadError = false;
                let didQueryClinvar = Boolean(initialClinvarPromise);
                try {
                  let clinvarDirect: ClinVarDirectResult = {};
                  if (initialClinvarPromise) {
                    clinvarDirect = await initialClinvarPromise;
                    clinvarHadError = initialClinvarHadError;
                  }
                  if (isAttemptAborted()) return;

                  if (!clinvarDirect.clinvarSignificance && !clinvarDirect.foundUnclassified) {
                    await Promise.allSettled([coordReadyPromise, myVariantTask, vepRegionTask]);
                    if (isAttemptAborted()) return;

                    const hgvsForClinVar =
                      enrichmentData.transcript && enrichmentData.codingChange
                        ? `${enrichmentData.transcript}:${enrichmentData.codingChange}`
                        : activeParsed.transcript && activeParsed.codingChange
                        ? `${activeParsed.transcript}:${activeParsed.codingChange}`
                        : activeParsed.transcript && activeParsed.proteinChange
                        ? `${activeParsed.transcript}:${activeParsed.proteinChange}`
                        : '';
                    const cleanHgvsg = (enrichmentData.hgvsg || '').replace(/@(GRCh38|GRCh37)$/, '');
                    const secondaryQuery =
                      (hgvsForClinVar && hgvsForClinVar !== initialClinvarQuery ? hgvsForClinVar : '') ||
                      (cleanHgvsg && cleanHgvsg !== initialClinvarQuery ? cleanHgvsg : '') ||
                      (enrichmentData.rsId && enrichmentData.rsId !== initialClinvarQuery
                        ? enrichmentData.rsId
                        : '');

                    if (secondaryQuery) {
                      didQueryClinvar = true;
                      try {
                        const fallbackRes = await resolveClinVarDirect(secondaryQuery, selectedBuild, {
                          performFetch,
                          build: selectedBuild,
                          throwOnError: true,
                        });
                        if (isAttemptAborted()) return;
                        if (
                          fallbackRes.clinvarSignificance ||
                          fallbackRes.foundUnclassified
                        ) {
                          clinvarHadError = false;
                          clinvarDirect = fallbackRes;
                        } else if (fallbackRes.rsId) {
                          clinvarHadError = false;
                          clinvarDirect = fallbackRes;
                        }
                      } catch (secErr: any) {
                        if (isAbortError(secErr) || secErr?.is429) throw secErr;
                        clinvarHadError = true;
                        console.warn('[VariantHandler] ClinVar secondary resolution failed:', secErr);
                      }
                    }
                  }

                  if (clinvarDirect.clinvarSignificance || clinvarDirect.foundUnclassified) {
                    hasAuthoritativeClinVar = true;
                    // Assign unconditionally so an unclassified live ClinVar record clears stale MyVariant RCVs
                    enrichmentData.clinvarSignificance = clinvarDirect.clinvarSignificance;
                    enrichmentData.clinvarReview = clinvarDirect.clinvarReview;
                  }
                  if (clinvarDirect.rcvAccession) {
                    enrichmentData.rcvAccession = clinvarDirect.rcvAccession;
                  }
                  if (clinvarDirect.clinvarVariationId) {
                    enrichmentData.clinvarVariationId = clinvarDirect.clinvarVariationId;
                  }
                  if (clinvarDirect.vcvAccession) {
                    enrichmentData.vcvAccession = clinvarDirect.vcvAccession;
                  }
                  if (clinvarDirect.codingChange && !enrichmentData.codingChange) {
                    enrichmentData.codingChange = clinvarDirect.codingChange;
                  }
                  if (clinvarDirect.proteinChange && !enrichmentData.proteinChange) {
                    enrichmentData.proteinChange = clinvarDirect.proteinChange;
                  }
                  if (clinvarDirect.rsId && !enrichmentData.rsId) {
                    enrichmentData.rsId = clinvarDirect.rsId;
                  }

                  // Second-pass VEP liftover if initial input lacked alleles and ClinVar yielded c. notation
                  if (
                    (!enrichmentData.hgvsg || !enrichmentData.hgvsg.includes('>')) &&
                    clinvarDirect.codingChange &&
                    (activeParsed.transcript || enrichmentData.transcript)
                  ) {
                    try {
                      const tx = activeParsed.transcript || enrichmentData.transcript;
                      const serverBase =
                        selectedBuild === 'GRCh37'
                          ? 'https://grch37.rest.ensembl.org'
                          : 'https://rest.ensembl.org';
                      const vepUrl = `${serverBase}/vep/homo_sapiens/hgvs/${encodeURIComponent(tx!)}:${encodeURIComponent(clinvarDirect.codingChange)}?content-type=application/json&hgvs=1&mane=1&vcf_string=1`;
                      const secondVepData = await performFetch(vepUrl);
                      if (Array.isArray(secondVepData) && secondVepData.length > 0) {
                        const resolved = extractHgvsgFromVepRecord(secondVepData[0]);
                        if (resolved) enrichmentData.hgvsg = resolved;
                      }
                    } catch (secondVepErr: any) {
                      if (isAbortError(secondVepErr) || secondVepErr?.is429) throw secondVepErr;
                      console.warn('[VariantHandler] Second-pass VEP liftover failed:', secondVepErr);
                    }
                  }

                  if (clinvarDirect.clinvarSignificance || clinvarDirect.rsId) {
                    mergeSource('clinvar');
                  }

                  providerStatus.clinvar = clinvarHadError
                    ? 'error'
                    : didQueryClinvar
                    ? 'ok'
                    : 'skipped';
                  maybeStartAlfa();
                  publishProgress();
                } catch (e: any) {
                  if (isAbortError(e) || e?.is429) throw e;
                  console.warn('[VariantHandler] ClinVar direct resolution skipped:', e);
                  providerStatus.clinvar = 'error';
                  publishProgress();
                }
              })();

              await Promise.all([
                coordReadyPromise,
                refValidateTask,
                myVariantTask,
                vepRegionTask,
                gnomadTask,
                clinvarTask,
              ]);

              if (alfaPromise) {
                await alfaPromise;
              } else if (providerStatus.alfa === 'pending') {
                providerStatus.alfa = 'skipped';
              }

              const finalCtx = await coordReadyPromise;
              if (abortController.signal.aborted) {
                throw new DOMException('Aborted', 'AbortError');
              }

              abortController.signal.removeEventListener('abort', forwardOuterAbort);

              const hasCoreProviderError = (['myvariant', 'vep', 'clinvar', 'gnomadV4'] as const).some(
                (p) => providerStatus[p] === 'error',
              );
              const hasProviderError = hasCoreProviderError || providerStatus.alfa === 'error';
              enrichmentData.enrichmentComplete = !hasProviderError;
              const finalSnapshot: EnrichmentData = {
                ...enrichmentData,
                ...(enrichmentData.sources ? { sources: [...enrichmentData.sources] } : {}),
                providerStatus: { ...providerStatus },
              };

              let secondaryCacheKey: string | undefined;
              // Cache when core providers succeeded even if optional NCBI ALFA transient-errored.
              if (!hasCoreProviderError) {
                memoryCache.set(queryKey, finalSnapshot);
                if (finalCtx.activeQueryKey !== rawQueryKey) {
                  const candidateSecondary = `${finalCtx.activeQueryKey}@${selectedBuild}`;
                  if (candidateSecondary !== queryKey) {
                    secondaryCacheKey = candidateSecondary;
                    memoryCache.set(candidateSecondary, finalSnapshot);
                  }
                }
                savePersistentCache(memoryCache);
              }

              // Non-blocking: lift coordinate to other build on mismatch to suggest build switch
              if (refMismatchProbe && finalSnapshot.refMismatch === refMismatch) {
                const probe = refMismatchProbe;
                const baseMismatch = refMismatch;
                void suggestBuildForRefMismatch(probe, selectedBuild, outerPerformFetch)
                  .then((hint) => {
                    if (!hint || finalSnapshot.refMismatch !== baseMismatch) return;
                    const updatedSnapshot: EnrichmentData = {
                      ...finalSnapshot,
                      ...(finalSnapshot.sources ? { sources: [...finalSnapshot.sources] } : {}),
                      providerStatus: { ...finalSnapshot.providerStatus },
                      refMismatch: `${baseMismatch} ${hint}`,
                    };
                    let cacheUpdated = false;
                    if (memoryCache.get(queryKey) === finalSnapshot) {
                      memoryCache.set(queryKey, updatedSnapshot);
                      cacheUpdated = true;
                    }
                    if (secondaryCacheKey && memoryCache.get(secondaryCacheKey) === finalSnapshot) {
                      memoryCache.set(secondaryCacheKey, updatedSnapshot);
                      cacheUpdated = true;
                    }
                    if (cacheUpdated) {
                      savePersistentCache(memoryCache);
                    }
                    if (
                      currentQueryKeyRef.current === queryKey &&
                      requestSeqRef.current === reqSeq
                    ) {
                      setEnrichment((prev) => (prev === finalSnapshot ? updatedSnapshot : prev));
                    }
                  })
                  .catch(() => {});
              }

              return finalSnapshot;
            } catch (err: any) {
              abortController.signal.removeEventListener('abort', forwardOuterAbort);
              attemptController.abort();
              if (isAbortError(err) && !abortController.signal.aborted) {
                throw err;
              }
              if (err?.is429) {
                attempts++;
                const baseRetrySec = err.retryAfter || 5;
                const backoffSec = Math.round(baseRetrySec * Math.pow(1.5, attempts - 1) + Math.random() * 2);
                rateLimitResetTime = Date.now() + backoffSec * 1000;
                console.warn(`[VariantHandler] Rate limit 429 reset in ${backoffSec}s. Attempt ${attempts}/3.`);
                continue;
              }
              throw err;
            }
          }
          throw new Error('Too many requests. Rate limit backoff exceeded.');
        })();

        entry = { promise, abortController };
        inFlightRequests.set(queryKey, entry);
      }
      ownedControllersRef.current.set(queryKey, entry.abortController);

      const activeEntry = entry;
      try {
        const data = await activeEntry.promise;
        if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
          setEnrichment(data);
        }
        return data;
      } catch (err: unknown) {
        if (isAbortError(err)) return undefined;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[VariantHandler] Enrichment fetch failed:', msg);
        if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
          setEnrichment(null);
          setError(msg);
        }
        return undefined;
      } finally {
        const isCurrentEntry = inFlightRequests.get(queryKey) === activeEntry;
        if (ownedControllersRef.current.get(queryKey) === activeEntry.abortController) {
          ownedControllersRef.current.delete(queryKey);
        }
        if (abortRef.current === activeEntry.abortController) {
          abortRef.current = null;
        }
        if (isCurrentEntry) {
          inFlightRequests.delete(queryKey);
        }
        if (
          requestSeqRef.current === reqSeq &&
          currentQueryKeyRef.current === queryKey &&
          (isCurrentEntry || activeEntry.abortController.signal.aborted === false)
        ) {
          setIsLoading(false);
          setProgress(null);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!enabled || !parsed.isValid) {
      resetEnrichmentState();
      return;
    }

    const queryKey = deriveQueryKey(parsed, build);
    if (!queryKey) {
      resetEnrichmentState();
      return;
    }

    if (currentQueryKeyRef.current === queryKey) {
      return;
    }

    currentQueryKeyRef.current = queryKey;

    if (debounceTimer.current) clearTimeout(debounceTimer.current);

    for (const [k, controller] of ownedControllersRef.current.entries()) {
      if (k !== queryKey) {
        controller.abort();
        const active = inFlightRequests.get(k);
        if (active?.abortController === controller) {
          inFlightRequests.delete(k);
        }
        ownedControllersRef.current.delete(k);
      }
    }

    // Synchronous hot-cache fast path: avoid debounce delay and skeleton flash on cached variants
    const cached = memoryCache.get(queryKey);
    if (isValidCacheEntry(queryKey, cached)) {
      requestSeqRef.current++;
      setEnrichment(cached);
      setError(null);
      setIsLoading(false);
      setProgress(null);
      return;
    }

    setEnrichment(null);
    setError(null);
    setIsLoading(true);
    setProgress('Initializing lookup...');

    debounceTimer.current = setTimeout(() => {
      void fetchEnrichment(queryKey, build, false, parsed);
    }, DEBOUNCE_MS);

    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
    };
  }, [
    parsed.chromosome,
    parsed.position,
    parsed.endPosition,
    parsed.ref,
    parsed.alt,
    parsed.transcript,
    parsed.geneSymbol,
    parsed.codingChange,
    parsed.proteinChange,
    parsed.rsId,
    parsed.isValid,
    build,
    enabled,
    fetchEnrichment,
    resetEnrichmentState,
  ]);

  useEffect(() => {
    return () => {
      requestSeqRef.current++;
      currentQueryKeyRef.current = null;
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
      abortOwnedRequests();
    };
  }, [abortOwnedRequests]);

  const lookupInstantly = useCallback(
    async (targetParsed: ParsedVariant, targetBuild: GenomeBuild): Promise<EnrichmentData | undefined> => {
      abortOwnedRequests();

      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }

      const queryKey = deriveQueryKey(targetParsed, targetBuild);
      if (!queryKey) {
        resetEnrichmentState();
        return undefined;
      }

      currentQueryKeyRef.current = queryKey;

      // Synchronous hot-cache fast path
      const cached = memoryCache.get(queryKey);
      if (isValidCacheEntry(queryKey, cached)) {
        requestSeqRef.current++;
        setEnrichment(cached);
        setError(null);
        setIsLoading(false);
        setProgress(null);
        return cached;
      }

      setEnrichment(null);
      setError(null);
      setIsLoading(true);
      setProgress('Querying annotations...');

      return await fetchEnrichment(queryKey, targetBuild, false, targetParsed);
    },
    [abortOwnedRequests, fetchEnrichment, resetEnrichmentState],
  );

  const refetch = useCallback(() => {
    const queryKey = deriveQueryKey(parsed, build);
    if (!queryKey) return;
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    currentQueryKeyRef.current = queryKey;
    setEnrichment(null);
    setError(null);
    setIsLoading(true);
    setProgress('Refreshing annotations...');
    void fetchEnrichment(queryKey, build, true, parsed);
  }, [parsed, build, fetchEnrichment]);

  return { enrichment, isLoading, progress, error, refetch, lookupInstantly };
}
