/**
 * Variant Handler — useVariantEnrichment
 *
 * Live variant annotation hook backed by faster, up-to-date clinical & genomic APIs:
 *   - GeneBe (/v1/variant, /v2/convert, /v2/liftover)
 *   - VariantValidator (RefSeq transcript HGVS & MANE Select on GRCh38/GRCh37)
 *   - EMBL-EBI ProtVar (UniProt protein mapping)
 *   - dbNSFP v5.4c (query.dbnsfp.org Cloudflare CDN /data/variant + /api/query + per-user custom URL)
 *   - All of Us Research Program CDR v8 (public.api.researchallofus.org)
 *   - UCSC Genome Browser (gnomAD v4.1 on hg38 + CADD v1.7 on hg38/hg19 + sequence validation)
 *   - ClinVar Direct (NCBI E-utilities with optional per-user NCBI API key)
 *
 * Acts as the L2 enrichment layer: the local parser (L1) runs synchronously;
 * this hook fans out independent providers concurrently at t = 0 while streaming
 * partial annotations into the UI.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { ParsedVariant, GenomeBuild, hasRealAllele } from '../lib/parser';
import { resolveClinVarDirect, ClinVarDirectResult } from '../lib/clinvarDirect';
import { resolveGnomadV4, resolveUcscCadd17 } from '../lib/ucscGnomad';
import { resolveAllOfUs } from '../lib/allOfUs';
import {
  convertViaGeneBeDetailed,
  liftoverViaGeneBe,
  resolveGeneBeVariant,
} from '../lib/genebe';
import {
  resolveVariantValidator,
  resolveVariantValidatorDual,
  VariantValidatorResult,
} from '../lib/variantValidator';
import { resolveProtVar } from '../lib/protvar';
import { resolveDbnsfp } from '../lib/dbnsfp';
import {
  loadProviderConfig,
  buildGeneBeAuthHeader,
  UserProviderConfig,
} from '../lib/enrichment/providerConfig';

import {
  EnrichmentData,
  EnrichmentProvider,
  EnrichmentSourceProvider,
  FetchRequestOptions,
  PerformFetch,
  ProviderStatus,
  UseVariantEnrichmentResult,
  InFlightEntry,
} from '../lib/enrichment/types';
import {
  createTranscriptMergeState,
  mergeTranscriptCandidate,
  TranscriptCandidate,
} from '../lib/enrichment/transcriptLadder';
import {
  memoryCache,
  cacheReady,
  clearEnrichmentCache,
  savePersistentCache,
  deriveQueryKey,
  hasBlockingCacheStatus,
  isValidCacheEntry,
  DEBOUNCE_MS,
} from '../lib/enrichment/cache';
import {
  resolveUcscSequence,
  validateRefAllele,
  suggestBuildForRefMismatch,
  reverseComplement,
} from '../lib/enrichment/ucscSequence';
import { abortableSleep, fetchAlternativeSuggestions, parseRetryAfterSeconds } from '../lib/enrichment/networkServices';

// Re-export public utilities & types for downstream consumers & tests
export type { EnrichmentData, UseVariantEnrichmentResult, InFlightEntry } from '../lib/enrichment/types';
export { deriveQueryKey, clearEnrichmentCache } from '../lib/enrichment/cache';
export { resolveUcscSequence, validateRefAllele, suggestBuildForRefMismatch } from '../lib/enrichment/ucscSequence';
export { parseGeneBeVariant } from '../lib/genebe';
export { parseVariantValidatorResponse } from '../lib/variantValidator';

const GENOMIC_KEY_REGEX =
  /^chr(2[0-2]|1[0-9]|[1-9]|X|Y|MT|M):g\.([0-9]+)(?:[_-]([0-9]+))?(?:([ACGTN\-]+)>([ACGTN\-]+)|(delins|del|ins|dup|inv)([ACGTN]*))$/i;

const CANONICAL_SOURCE_ORDER: readonly EnrichmentSourceProvider[] = [
  'genebe',
  'variantvalidator',
  'protvar',
  'dbnsfp',
  'clinvar',
];

const REFSEQ_TRANSCRIPT_PREFIX_REGEX = /^(NM_|NR_|NP_|XM_|XR_)/i;
const CONCRETEDNA_SNV_REGEX = /^[ACGT]$/i;

const DIRECT_FETCH_TIMEOUT_MS = 20_000;

const inFlightRequests = new Map<string, InFlightEntry>();
const hostRateLimitResetTimes = new Map<string, number>();
const fallbackContextPrefix = Math.random().toString(36).slice(2, 10);
let requestCounter = 0;

function nextRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `vh_${globalThis.crypto.randomUUID()}`;
  }
  return `vh_${fallbackContextPrefix}_${++requestCounter}`;
}

export function _resetRateLimits(): void {
  hostRateLimitResetTimes.clear();
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError';
}

async function runOptionalWith429Retry<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let optAttempts = 0;
  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      if (isAbortError(err) || signal.aborted) {
        throw err;
      }
      if (err?.is429) {
        optAttempts++;
        const hostKey =
          typeof err.rateLimitHost === 'string' && err.rateLimitHost
            ? err.rateLimitHost
            : 'global';
        const baseRetrySec = err.retryAfter || 5;
        const backoffSec = Math.round(
          baseRetrySec * Math.pow(1.5, optAttempts - 1) + Math.random() * 2,
        );
        hostRateLimitResetTimes.set(hostKey, Date.now() + backoffSec * 1000);
        if (optAttempts <= 2) {
          await abortableSleep(backoffSec * 1000, signal);
          continue;
        }
        throw new Error(`Rate limit exceeded for ${hostKey}`);
      }
      throw err;
    }
  }
}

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

/** Formats an out-of-bounds cDNA diagnostic with cross-build or alternative transcript hints. */
async function formatCdnaBoundsError(
  errMsg: string,
  accession: string | undefined,
  changeNotation: string,
  build: GenomeBuild,
  performFetch: PerformFetch,
  ncbiApiKey?: string,
): Promise<string | null> {
  const isOutOfBounds =
    /out of (?:bounds|range|transcript|sequence)|beyond.*transcript|exceeds.*length|Unable to map.*cDNA/i.test(errMsg);
  if (!isOutOfBounds) return null;

  let clearMsg = `No annotations found. A potential transcript-coordinate mismatch was detected for ${accession ? `${accession}:${changeNotation}` : changeNotation}.`;

  const otherBuild: GenomeBuild = build === 'GRCh37' ? 'GRCh38' : 'GRCh37';
  if (accession && REFSEQ_TRANSCRIPT_PREFIX_REGEX.test(accession) && changeNotation) {
    try {
      const otherRes = await resolveVariantValidator(`${accession}:${changeNotation}`, otherBuild, performFetch);
      if (otherRes.hgvsg) {
        clearMsg += ` Switch build to ${otherBuild}?`;
        return clearMsg;
      }
    } catch {
      // ignore cross-build check failure
    }
  }

  try {
    const alternatives = await fetchAlternativeSuggestions(changeNotation, performFetch, ncbiApiKey);
    if (alternatives.length > 0) {
      clearMsg += ` Did you mean: ${alternatives.join(' or ')}?`;
    }
  } catch {
    // ignore suggestion lookup failure
  }
  return clearMsg;
}

/** Creates an abort-aware fetcher routed through the MV3 background worker or direct CORS fetch. */
function createPerformFetch(signal: AbortSignal): PerformFetch {
  return async (targetUrl: string, options?: FetchRequestOptions) => {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const method = options?.method === 'POST' ? 'POST' : 'GET';
    const body = options?.body;
    const headers = options?.headers;
    const directFetch = options?.directFetch === true;

    let targetHostname = '';
    try {
      targetHostname = new URL(targetUrl).hostname.toLowerCase();
    } catch {
      targetHostname = '';
    }
    if (targetHostname) {
      const resetAt = hostRateLimitResetTimes.get(targetHostname) ?? 0;
      if (Date.now() < resetAt) {
        await abortableSleep(resetAt - Date.now(), signal);
      }
    }

    if (!directFetch && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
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
          {
            type: 'FETCH_VARIANT_ENRICHMENT',
            url: targetUrl,
            method,
            ...(body !== undefined ? { body } : {}),
            ...(headers ? { headers } : {}),
            requestId,
          },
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
          errObj.rateLimitHost = targetHostname || 'global';
          throw errObj;
        }
        throw new Error(response.error || 'Failed to fetch variant enrichment');
      }
      return response.data;
    }

    const fetchHeaders: Record<string, string> = {
      Accept: 'application/json',
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    };

    const directController = new AbortController();
    let timedOut = false;
    const forwardSignalAbort = () => directController.abort();
    signal.addEventListener('abort', forwardSignalAbort, { once: true });
    const timeoutId = setTimeout(() => {
      timedOut = true;
      directController.abort();
    }, DIRECT_FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(targetUrl, {
        method,
        signal: directController.signal,
        headers: fetchHeaders,
        ...(directFetch
          ? { redirect: 'error' as RequestRedirect, credentials: 'omit' as RequestCredentials }
          : {}),
        ...(method === 'POST' && body !== undefined
          ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
          : {}),
      });
      if (res.status === 429) {
        const retryAfter = parseRetryAfterSeconds(res.headers.get('Retry-After'), 5);
        const errObj = new Error('Too many requests') as any;
        errObj.is429 = true;
        errObj.retryAfter = retryAfter;
        errObj.rateLimitHost = targetHostname || 'global';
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
    } catch (fetchErr: any) {
      if (timedOut && !signal.aborted) {
        throw new Error('Upstream request timed out after 20s');
      }
      throw fetchErr;
    } finally {
      clearTimeout(timeoutId);
      signal.removeEventListener('abort', forwardSignalAbort);
    }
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
  const ownedEntriesRef = useRef<Map<string, InFlightEntry>>(new Map());
  const currentQueryKeyRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);

  const releaseOwnedKey = useCallback((key: string, abortIfLast: boolean) => {
    const held = ownedEntriesRef.current.get(key);
    if (!held) return;
    ownedEntriesRef.current.delete(key);
    held.consumers = Math.max(0, held.consumers - 1);
    if (abortIfLast && held.consumers === 0) {
      held.abortController.abort();
      const active = inFlightRequests.get(key);
      if (active === held) {
        inFlightRequests.delete(key);
      }
    }
  }, []);

  const abortOwnedRequests = useCallback(() => {
    if (abortRef.current && ownedEntriesRef.current.size === 0) {
      abortRef.current.abort();
    }
    abortRef.current = null;
    for (const key of Array.from(ownedEntriesRef.current.keys())) {
      releaseOwnedKey(key, true);
    }
  }, [releaseOwnedKey]);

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
          resolvedHgvsg?: string;
        }

        const promise = (async (): Promise<EnrichmentData> => {
          const outerPerformFetch = createPerformFetch(abortController.signal);
          const providerCfg: UserProviderConfig = loadProviderConfig();
          const genebeAuthHeader = buildGeneBeAuthHeader(providerCfg);
          const ncbiApiKey = providerCfg.ncbiApiKey || undefined;

          const rawQueryKey = queryKey.replace(/@(GRCh38|GRCh37)$/, '');
          const initialGenomicMatch = rawQueryKey.match(GENOMIC_KEY_REGEX);
          const isRsIdInput = /^rs\d+$/i.test(rawQueryKey);
          const explicitUserTranscript = activeParsed.transcriptBackfilled
            ? undefined
            : activeParsed.transcript;
          const expectedGeneCodingChange =
            !explicitUserTranscript && activeParsed.codingChange
              ? activeParsed.codingChange
              : undefined;
          const targetSymbolOrTx =
            explicitUserTranscript || activeParsed.geneSymbol || activeParsed.transcript;

          const providerStatus: Record<EnrichmentProvider, ProviderStatus> = {
            genebe: 'pending',
            variantvalidator: 'pending',
            protvar: 'pending',
            dbnsfp: providerCfg.dbnsfpMode === 'off' ? 'skipped' : 'pending',
            clinvar: 'pending',
            gnomadV4: selectedBuild === 'GRCh38' ? 'pending' : 'skipped',
            allOfUs: selectedBuild === 'GRCh38' ? 'pending' : 'skipped',
          };

          // Commutative progressive accumulator preserved across 429 retries
          const enrichmentData: EnrichmentData = {
            source: 'none',
            fetchedAt: Date.now(),
            ...(activeParsed.rsId ? { rsId: activeParsed.rsId } : {}),
            ...(activeParsed.codingChange ? { codingChange: activeParsed.codingChange } : {}),
            ...(explicitUserTranscript ? { transcript: explicitUserTranscript } : {}),
            ...(activeParsed.proteinChange ? { proteinChange: activeParsed.proteinChange } : {}),
            ...(activeParsed.geneSymbol ? { geneSymbol: activeParsed.geneSymbol } : {}),
            ...(initialGenomicMatch ? { hgvsg: rawQueryKey } : {}),
            providerStatus,
          };

          let hasAuthoritativeClinVar = false;
          const userHasProtein = Boolean(activeParsed.proteinChange);
          const transcriptState = createTranscriptMergeState({
            explicitUserTranscript,
            userCodingChange: activeParsed.codingChange,
            userHasProtein,
            preserveUserGene: Boolean(activeParsed.geneSymbol),
          });
          let refMismatch: string | undefined;
          let refMismatchProbe: ParsedVariant | undefined;
          let refValidated = false;
          let resolvedCoordCtx: ResolvedCoordContext | null = null;
          let attempts = 0;
          let pendingBackoffMs = 0;

          while (attempts < 3) {
            if (attempts > 0) {
              enrichmentData.fetchedAt = Date.now();
              for (const provider of Object.keys(providerStatus) as EnrichmentProvider[]) {
                if (providerStatus[provider] === 'error') {
                  providerStatus[provider] = 'pending';
                }
              }
              if (resolvedCoordCtx && !resolvedCoordCtx.genomicMatch) {
                resolvedCoordCtx = null;
              }
            }

            if (pendingBackoffMs > 0) {
              const waitMs = pendingBackoffMs;
              pendingBackoffMs = 0;
              if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
                setProgress(`Rate limited. Waiting ${Math.ceil(waitMs / 1000)}s before retry...`);
              }
              await abortableSleep(waitMs, abortController.signal);
            }

            let step0VvAttempted = false;
            let step0DbnsfpAttempted = false;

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

              const applyTranscriptGroup = (cand: TranscriptCandidate): boolean =>
                mergeTranscriptCandidate(enrichmentData, transcriptState, cand);

              const liftGrch38ToGrch37Safe = async (
                chr: string,
                pos: string,
                ref: string,
                alt: string,
              ): Promise<{ hgvsg: string; vvRes?: VariantValidatorResult; warning?: string }> => {
                let vv37Err: any = null;
                step0VvAttempted = true;
                const vv37 = await resolveVariantValidatorDual(
                  `${chr}-${pos}-${ref}-${alt}`,
                  'GRCh38',
                  'GRCh37',
                  performFetch,
                ).catch((err: any) => {
                  if (isAbortError(err) || err?.is429) throw err;
                  vv37Err = err;
                  return null;
                });

                if (vv37?.hgvsg) {
                  providerStatus.variantvalidator = 'ok';
                  if (vv37.geneSymbol && !vv37.transcript && !enrichmentData.geneSymbol) {
                    enrichmentData.geneSymbol = vv37.geneSymbol;
                  }
                  applyTranscriptGroup({
                    sourceRank: 2,
                    transcript: vv37.transcript,
                    codingChange: vv37.codingChange,
                    proteinChange: vv37.proteinChange,
                    transcriptLabel: vv37.transcriptLabel,
                    geneSymbol: vv37.geneSymbol,
                  });
                  mergeSource('variantvalidator');
                  return { hgvsg: vv37.hgvsg, vvRes: vv37 };
                }

                providerStatus.variantvalidator = vv37Err ? 'error' : 'skipped';

                const posNum = parseInt(pos, 10);
                if (!Number.isInteger(posNum) || posNum < 1) {
                  return { hgvsg: '', warning: 'Unable to lift invalid genomic position to GRCh37.' };
                }
                const locusQuery =
                  ref.length > 1
                    ? `chr${chr}:${posNum}-${posNum + ref.length - 1}`
                    : `chr${chr}:${posNum}`;

                const lifted = await liftoverViaGeneBe(
                  locusQuery,
                  'GRCh38',
                  'GRCh37',
                  performFetch,
                  genebeAuthHeader,
                ).catch((e: any) => {
                  if (isAbortError(e) || e?.is429) throw e;
                  return null;
                });

                if (!lifted || lifted.end - lifted.start + 1 !== ref.length) {
                  return {
                    hgvsg: '',
                    warning: `Unable to lift chr${chr}:${pos} (${ref}>${alt}) cleanly to GRCh37.`,
                  };
                }

                const liftedRef = lifted.strand === -1 ? reverseComplement(ref) : ref;
                const liftedAlt = lifted.strand === -1 ? reverseComplement(alt) : alt;
                const mismatch = await validateRefAllele(
                  {
                    raw: '',
                    isValid: true,
                    type: 'genomic',
                    chromosome: lifted.chr,
                    position: String(lifted.start),
                    ref: liftedRef,
                    alt: liftedAlt,
                  },
                  'GRCh37',
                  performFetch,
                );
                if (mismatch) {
                  return { hgvsg: '', warning: mismatch };
                }

                const hgvsg =
                  liftedRef.length > 1
                    ? `chr${lifted.chr}:g.${lifted.start}_${lifted.end}${liftedRef}>${liftedAlt}`
                    : `chr${lifted.chr}:g.${lifted.start}${liftedRef}>${liftedAlt}`;
                return { hgvsg };
              };

              const applyDbnsfpFields = (dbRes: Awaited<ReturnType<typeof resolveDbnsfp>>) => {
                if (dbRes.skipped) {
                  providerStatus.dbnsfp = 'skipped';
                  return;
                }
                let contributed = false;
                if (dbRes.rsId && !enrichmentData.rsId) {
                  enrichmentData.rsId = dbRes.rsId;
                  contributed = true;
                }
                if (dbRes.geneSymbol && !enrichmentData.geneSymbol) {
                  enrichmentData.geneSymbol = dbRes.geneSymbol;
                  contributed = true;
                }
                if (dbRes.uniprotAccession && !enrichmentData.uniprotAccession) {
                  enrichmentData.uniprotAccession = dbRes.uniprotAccession;
                  contributed = true;
                }
                if (dbRes.hgvsg && !enrichmentData.hgvsg) {
                  enrichmentData.hgvsg = dbRes.hgvsg;
                  contributed = true;
                }
                if (dbRes.revelScore !== undefined && enrichmentData.revelScore === undefined) {
                  enrichmentData.revelScore = dbRes.revelScore;
                  contributed = true;
                }
                if (dbRes.amScore !== undefined && enrichmentData.amScore === undefined) {
                  enrichmentData.amScore = dbRes.amScore;
                  if (dbRes.amPred) enrichmentData.amPred = dbRes.amPred;
                  else delete enrichmentData.amPred;
                  contributed = true;
                } else if (
                  dbRes.amScore === undefined &&
                  enrichmentData.amScore === undefined &&
                  dbRes.amPred &&
                  !enrichmentData.amPred
                ) {
                  enrichmentData.amPred = dbRes.amPred;
                  contributed = true;
                }
                if (dbRes.bayesDelScore !== undefined && enrichmentData.bayesDelScore === undefined) {
                  enrichmentData.bayesDelScore = dbRes.bayesDelScore;
                  enrichmentData.bayesDelModel = dbRes.bayesDelModel ?? 'noAF';
                  if (dbRes.bayesDelPred) enrichmentData.bayesDelPred = dbRes.bayesDelPred;
                  else delete enrichmentData.bayesDelPred;
                  contributed = true;
                } else if (
                  dbRes.bayesDelScore === undefined &&
                  enrichmentData.bayesDelScore === undefined &&
                  dbRes.bayesDelPred &&
                  !enrichmentData.bayesDelPred
                ) {
                  enrichmentData.bayesDelPred = dbRes.bayesDelPred;
                  contributed = true;
                }
                if (dbRes.clinvarVariationId && !enrichmentData.clinvarVariationId) {
                  enrichmentData.clinvarVariationId = dbRes.clinvarVariationId;
                }
                if (
                  selectedBuild === 'GRCh37' &&
                  dbRes.allOfUsAf !== undefined &&
                  enrichmentData.allOfUsAf === undefined
                ) {
                  enrichmentData.allOfUsAf = dbRes.allOfUsAf;
                  if (dbRes.allOfUsAc !== undefined) enrichmentData.allOfUsAc = dbRes.allOfUsAc;
                  if (dbRes.allOfUsAn !== undefined) enrichmentData.allOfUsAn = dbRes.allOfUsAn;
                  enrichmentData.allOfUsSource = 'dbnsfp-250k';
                  contributed = true;
                }
                if (contributed) mergeSource('dbnsfp');
                providerStatus.dbnsfp = 'ok';
              };

              const needsStructuralUcsc = Boolean(
                initialGenomicMatch &&
                  initialGenomicMatch[6] &&
                  !(hasRealAllele(initialGenomicMatch[4]) && hasRealAllele(initialGenomicMatch[5])),
              );

              const isRefSeqInput = Boolean(
                explicitUserTranscript && REFSEQ_TRANSCRIPT_PREFIX_REGEX.test(explicitUserTranscript),
              );
              const needsStep0Mapping = Boolean(
                !initialGenomicMatch &&
                  !isRsIdInput &&
                  targetSymbolOrTx &&
                  (activeParsed.codingChange || activeParsed.proteinChange),
              );

              // ── Step 0: Resolve non-genomic or structural inputs to concrete genomic coordinates ──
              const coordReadyPromise: Promise<ResolvedCoordContext> = (async () => {
                if (resolvedCoordCtx) {
                  return resolvedCoordCtx;
                }

                if (needsStructuralUcsc) {
                  const ucscRes = await resolveUcscSequence(activeParsed, selectedBuild, performFetch);
                  if (ucscRes) {
                    enrichmentData.hgvsg = ucscRes.resolvedHgvsg;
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

                if (isRsIdInput) {
                  if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
                    setProgress(`Resolving ${rawQueryKey} coordinates via GeneBe...`);
                  }
                  const dbnsfpAutoMode =
                    providerCfg.dbnsfpMode === 'auto' || providerCfg.dbnsfpMode === 'custom';
                  let gbRsIdConvErr: any = null;
                  const [gbDetailed, initialDbRes] = await Promise.all([
                    convertViaGeneBeDetailed(rawQueryKey, performFetch, genebeAuthHeader).catch((e: any) => {
                      if (isAbortError(e) || e?.is429) throw e;
                      gbRsIdConvErr = e;
                      return { result: null } as { result: null; ambiguousCandidates?: string[] };
                    }),
                    dbnsfpAutoMode
                      ? runOptionalWith429Retry(
                          () =>
                            resolveDbnsfp({
                              rsId: rawQueryKey,
                              build: selectedBuild,
                              config: providerCfg,
                              performFetch,
                            }),
                          attemptController.signal,
                        )
                          .then((res) => {
                            step0DbnsfpAttempted = true;
                            return res;
                          })
                          .catch((e: any) => {
                            if (isAbortError(e)) throw e;
                            step0DbnsfpAttempted = true;
                            providerStatus.dbnsfp = 'error';
                            return null;
                          })
                      : Promise.resolve(null),
                  ]);

                  if (isAttemptAborted()) {
                    throw new DOMException('Aborted', 'AbortError');
                  }

                  let dbRes = initialDbRes;
                  if (
                    providerCfg.dbnsfpMode === 'fallback' &&
                    !gbDetailed.result &&
                    !gbDetailed.ambiguousCandidates?.length
                  ) {
                    dbRes = await runOptionalWith429Retry(
                      () =>
                        resolveDbnsfp({
                          rsId: rawQueryKey,
                          build: selectedBuild,
                          config: providerCfg,
                          performFetch,
                        }),
                      attemptController.signal,
                    )
                      .then((res) => {
                        step0DbnsfpAttempted = true;
                        return res;
                      })
                      .catch((e: any) => {
                        if (isAbortError(e)) throw e;
                        step0DbnsfpAttempted = true;
                        providerStatus.dbnsfp = 'error';
                        return null;
                      });
                    if (isAttemptAborted()) {
                      throw new DOMException('Aborted', 'AbortError');
                    }
                  }

                  const gbRes = gbDetailed.result;
                  let resolvedKey = '';
                  if (gbRes) {
                    if (selectedBuild === 'GRCh38') {
                      resolvedKey = gbRes.hgvsG;
                    } else {
                      const lifted = await liftGrch38ToGrch37Safe(
                        gbRes.chr,
                        gbRes.pos,
                        gbRes.ref,
                        gbRes.alt,
                      );
                      if (lifted.hgvsg) {
                        resolvedKey = lifted.hgvsg;
                      } else if (lifted.warning && !enrichmentData.validationWarning) {
                        enrichmentData.validationWarning = lifted.warning;
                      }
                    }
                  }

                  const ambiguousCands =
                    gbDetailed.ambiguousCandidates?.length
                      ? gbDetailed.ambiguousCandidates
                      : !resolvedKey && dbRes?.ambiguousCandidates?.length
                      ? dbRes.ambiguousCandidates
                      : undefined;

                  if (!resolvedKey && ambiguousCands?.length) {
                    enrichmentData.ambiguousCandidates = ambiguousCands;
                    enrichmentData.validationWarning = `Multiple alleles map to ${rawQueryKey} (${ambiguousCands.join(', ')}). Enter explicit coordinates or HGVS alleles to disambiguate.`;
                    if (gbRsIdConvErr) providerStatus.genebe = 'error';
                    else providerStatus.genebe = 'skipped';
                    if (step0DbnsfpAttempted && providerStatus.dbnsfp === 'pending') {
                      providerStatus.dbnsfp = 'ok';
                    }
                    publishProgress();
                    resolvedCoordCtx = { activeQueryKey: rawQueryKey, genomicMatch: null };
                    return resolvedCoordCtx;
                  }

                  if (dbRes && !dbRes.ambiguousCandidates?.length) {
                    applyDbnsfpFields(dbRes);
                    if (!resolvedKey && dbRes.hgvsg && !enrichmentData.validationWarning) {
                      resolvedKey = dbRes.hgvsg;
                    }
                  }

                  if (resolvedKey) {
                    enrichmentData.hgvsg = resolvedKey;
                    publishProgress();
                    resolvedCoordCtx = {
                      activeQueryKey: resolvedKey,
                      genomicMatch: resolvedKey.match(GENOMIC_KEY_REGEX),
                      resolvedHgvsg: resolvedKey,
                    };
                    return resolvedCoordCtx;
                  }

                  if (gbRsIdConvErr) {
                    providerStatus.genebe = 'error';
                  } else if (!gbRes && !enrichmentData.validationWarning) {
                    providerStatus.genebe = 'skipped';
                  }

                  resolvedCoordCtx = { activeQueryKey: rawQueryKey, genomicMatch: null };
                  return resolvedCoordCtx;
                }

                if (needsStep0Mapping && targetSymbolOrTx) {
                  const changeNotation = (activeParsed.codingChange || activeParsed.proteinChange)!;
                  const hgvsNotation = `${targetSymbolOrTx}:${changeNotation}`;

                  if (isRefSeqInput) {
                    if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
                      setProgress('Mapping RefSeq coordinates via VariantValidator...');
                    }
                    step0VvAttempted = true;
                    let vvErrObj: any = null;
                    let gbErrObj: any = null;

                    const vvPromise = resolveVariantValidator(hgvsNotation, selectedBuild, performFetch).catch(
                      (err: any) => {
                        if (isAbortError(err) || err?.is429) throw err;
                        vvErrObj = err;
                        return null;
                      },
                    );

                    const gbConvertPromise =
                      selectedBuild === 'GRCh38'
                        ? convertViaGeneBeDetailed(hgvsNotation, performFetch, genebeAuthHeader)
                            .then((d) => d.result)
                            .catch((err: any) => {
                              if (isAbortError(err) || err?.is429) throw err;
                              gbErrObj = err;
                              return null;
                            })
                        : Promise.resolve(null);

                    const [vvRes, gbConv] = await Promise.all([vvPromise, gbConvertPromise]);
                    if (isAttemptAborted()) {
                      throw new DOMException('Aborted', 'AbortError');
                    }

                    if (vvRes && (vvRes.hgvsg || vvRes.transcript || vvRes.geneSymbol)) {
                      providerStatus.variantvalidator = 'ok';
                      if (vvRes.hgvsg) enrichmentData.hgvsg = vvRes.hgvsg;
                      if (vvRes.geneSymbol && !vvRes.transcript && !enrichmentData.geneSymbol) {
                        enrichmentData.geneSymbol = vvRes.geneSymbol;
                      }
                      applyTranscriptGroup({
                        sourceRank: 2,
                        transcript: vvRes.transcript,
                        codingChange: vvRes.codingChange,
                        proteinChange: vvRes.proteinChange,
                        transcriptLabel: vvRes.transcriptLabel,
                        geneSymbol: vvRes.geneSymbol,
                      });
                      if (vvRes.validationWarning) enrichmentData.validationWarning = vvRes.validationWarning;
                      mergeSource('variantvalidator');
                    } else if (vvErrObj) {
                      providerStatus.variantvalidator = 'error';
                    } else {
                      providerStatus.variantvalidator = 'skipped';
                    }

                    const resolvedHgvsg = vvRes?.hgvsg || gbConv?.hgvsG || '';
                    if (resolvedHgvsg) {
                      enrichmentData.hgvsg = resolvedHgvsg;
                      publishProgress();
                      resolvedCoordCtx = {
                        activeQueryKey: resolvedHgvsg,
                        genomicMatch: resolvedHgvsg.match(GENOMIC_KEY_REGEX),
                        resolvedHgvsg,
                      };
                      return resolvedCoordCtx;
                    }

                    if (vvRes?.validationWarning) {
                      const formatted = await formatCdnaBoundsError(
                        vvRes.validationWarning,
                        activeParsed.transcript,
                        changeNotation,
                        selectedBuild,
                        performFetch,
                        ncbiApiKey,
                      );
                      if (formatted) throw new Error(formatted);
                    }

                    if (vvErrObj && (selectedBuild === 'GRCh37' || gbErrObj)) {
                      throw vvErrObj;
                    }
                  } else {
                    // Gene:c., Gene:p., or Ensembl ENST input
                    if (requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey) {
                      setProgress(`Mapping ${activeParsed.geneSymbol || targetSymbolOrTx} coordinates via GeneBe...`);
                    }

                    const isProteinQuery = Boolean(!activeParsed.codingChange && activeParsed.proteinChange && activeParsed.geneSymbol);
                    const dbnsfpAutoMode =
                      isProteinQuery && (providerCfg.dbnsfpMode === 'auto' || providerCfg.dbnsfpMode === 'custom');

                    let gbConvErr: any = null;
                    const [gbDetailed, initialDbRes] = await Promise.all([
                      convertViaGeneBeDetailed(hgvsNotation, performFetch, genebeAuthHeader).catch((e: any) => {
                        if (isAbortError(e) || e?.is429) throw e;
                        gbConvErr = e;
                        return { result: null } as { result: null; ambiguousCandidates?: string[] };
                      }),
                      dbnsfpAutoMode
                        ? runOptionalWith429Retry(
                            () =>
                              resolveDbnsfp({
                                geneProteinQuery: `${activeParsed.geneSymbol}:${activeParsed.proteinChange}`,
                                build: selectedBuild,
                                config: providerCfg,
                                performFetch,
                              }),
                            attemptController.signal,
                          )
                            .then((res) => {
                              step0DbnsfpAttempted = true;
                              return res;
                            })
                            .catch((e: any) => {
                              if (isAbortError(e)) throw e;
                              step0DbnsfpAttempted = true;
                              providerStatus.dbnsfp = 'error';
                              return null;
                            })
                        : Promise.resolve(null),
                    ]);

                    if (isAttemptAborted()) {
                      throw new DOMException('Aborted', 'AbortError');
                    }

                    let dbRes = initialDbRes;
                    if (
                      isProteinQuery &&
                      providerCfg.dbnsfpMode === 'fallback' &&
                      !gbDetailed.result &&
                      !gbDetailed.ambiguousCandidates?.length
                    ) {
                      dbRes = await runOptionalWith429Retry(
                        () =>
                          resolveDbnsfp({
                            geneProteinQuery: `${activeParsed.geneSymbol}:${activeParsed.proteinChange}`,
                            build: selectedBuild,
                            config: providerCfg,
                            performFetch,
                          }),
                        attemptController.signal,
                      )
                        .then((res) => {
                          step0DbnsfpAttempted = true;
                          return res;
                        })
                        .catch((e: any) => {
                          if (isAbortError(e)) throw e;
                          step0DbnsfpAttempted = true;
                          providerStatus.dbnsfp = 'error';
                          return null;
                        });
                      if (isAttemptAborted()) {
                        throw new DOMException('Aborted', 'AbortError');
                      }
                    }

                    const gbConv = gbDetailed.result;
                    let resolvedHgvsg = '';
                    if (gbConv) {
                      if (gbConv.normalizedInput && gbConv.normalizedInput.includes(':')) {
                        const [normTx, normChange] = gbConv.normalizedInput.split(':');
                        applyTranscriptGroup({
                          sourceRank: 1,
                          transcript: normTx,
                          codingChange: normChange,
                          fromNormalizedConvert: true,
                        });
                      }

                      if (selectedBuild === 'GRCh38') {
                        resolvedHgvsg = gbConv.hgvsG;
                      } else {
                        if (gbConv.normalizedInput && REFSEQ_TRANSCRIPT_PREFIX_REGEX.test(gbConv.normalizedInput)) {
                          step0VvAttempted = true;
                          let vv37Err: any = null;
                          const vv37 = await resolveVariantValidator(
                            gbConv.normalizedInput,
                            'GRCh37',
                            performFetch,
                            expectedGeneCodingChange,
                          ).catch((e: any) => {
                            if (isAbortError(e) || e?.is429) throw e;
                            vv37Err = e;
                            return null;
                          });
                          if (vv37?.hgvsg) {
                            providerStatus.variantvalidator = 'ok';
                            if (vv37.geneSymbol && !vv37.transcript && !enrichmentData.geneSymbol) {
                              enrichmentData.geneSymbol = vv37.geneSymbol;
                            }
                            applyTranscriptGroup({
                              sourceRank: 2,
                              transcript: vv37.transcript,
                              codingChange: vv37.codingChange,
                              proteinChange: vv37.proteinChange,
                              transcriptLabel: vv37.transcriptLabel,
                              geneSymbol: vv37.geneSymbol,
                            });
                            mergeSource('variantvalidator');
                            resolvedHgvsg = vv37.hgvsg;
                          } else {
                            providerStatus.variantvalidator = vv37Err ? 'error' : 'skipped';
                          }
                        }
                        if (!resolvedHgvsg) {
                          const lifted = await liftGrch38ToGrch37Safe(
                            gbConv.chr,
                            gbConv.pos,
                            gbConv.ref,
                            gbConv.alt,
                          );
                          if (lifted.hgvsg) {
                            resolvedHgvsg = lifted.hgvsg;
                          } else if (lifted.warning && !enrichmentData.validationWarning) {
                            enrichmentData.validationWarning = lifted.warning;
                          }
                        }
                      }
                    } else if (
                      !gbDetailed.ambiguousCandidates?.length &&
                      activeParsed.transcriptBackfilled &&
                      activeParsed.transcript &&
                      activeParsed.codingChange
                    ) {
                      step0VvAttempted = true;
                      const vvFallback = await resolveVariantValidator(
                        `${activeParsed.transcript}:${activeParsed.codingChange}`,
                        selectedBuild,
                        performFetch,
                      ).catch((e: any) => {
                        if (isAbortError(e) || e?.is429) throw e;
                        return null;
                      });
                      if (vvFallback?.hgvsg) {
                        providerStatus.variantvalidator = 'ok';
                        if (vvFallback.geneSymbol && !vvFallback.transcript && !enrichmentData.geneSymbol) {
                          enrichmentData.geneSymbol = vvFallback.geneSymbol;
                        }
                        applyTranscriptGroup({
                          sourceRank: 2,
                          transcript: vvFallback.transcript,
                          codingChange: vvFallback.codingChange,
                          proteinChange: vvFallback.proteinChange,
                          transcriptLabel: vvFallback.transcriptLabel,
                          geneSymbol: vvFallback.geneSymbol,
                        });
                        mergeSource('variantvalidator');
                        resolvedHgvsg = vvFallback.hgvsg;
                      } else {
                        providerStatus.variantvalidator = 'skipped';
                      }
                    }

                    const ambiguousCands =
                      gbDetailed.ambiguousCandidates?.length
                        ? gbDetailed.ambiguousCandidates
                        : !resolvedHgvsg && dbRes?.ambiguousCandidates?.length
                        ? dbRes.ambiguousCandidates
                        : undefined;

                    if (!resolvedHgvsg && ambiguousCands?.length) {
                      enrichmentData.ambiguousCandidates = ambiguousCands;
                      enrichmentData.validationWarning = `Multiple variants map to ${hgvsNotation} (${ambiguousCands.join(', ')}). Enter explicit genomic coordinates or cDNA alleles to disambiguate.`;
                      if (gbConvErr) providerStatus.genebe = 'error';
                      else providerStatus.genebe = 'skipped';
                      if (step0DbnsfpAttempted && providerStatus.dbnsfp === 'pending') {
                        providerStatus.dbnsfp = 'ok';
                      }
                      publishProgress();
                      resolvedCoordCtx = { activeQueryKey: rawQueryKey, genomicMatch: null };
                      return resolvedCoordCtx;
                    }

                    if (dbRes && !dbRes.ambiguousCandidates?.length) {
                      applyDbnsfpFields(dbRes);
                      if (!resolvedHgvsg && dbRes.hgvsg && !enrichmentData.validationWarning) {
                        resolvedHgvsg = dbRes.hgvsg;
                      }
                    }

                    if (resolvedHgvsg) {
                      enrichmentData.hgvsg = resolvedHgvsg;
                      publishProgress();
                      resolvedCoordCtx = {
                        activeQueryKey: resolvedHgvsg,
                        genomicMatch: resolvedHgvsg.match(GENOMIC_KEY_REGEX),
                        resolvedHgvsg,
                      };
                      return resolvedCoordCtx;
                    }

                    if (gbConvErr && !dbRes?.hgvsg) {
                      throw gbConvErr;
                    }
                  }
                }

                resolvedCoordCtx = { activeQueryKey: rawQueryKey, genomicMatch: initialGenomicMatch };
                return resolvedCoordCtx;
              })();
              coordReadyPromise.catch(() => {});

              // ── Task 1: UCSC Reference Allele Validation (user-supplied genomic coords) ──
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

              // ── Task 2: GeneBe (/v1/variant) Annotation & ACMG Criteria ──
              const genebeTask = (async () => {
                if (providerStatus.genebe === 'ok' || providerStatus.genebe === 'skipped') return;
                const gm =
                  initialGenomicMatch && !needsStructuralUcsc
                    ? initialGenomicMatch
                    : (await coordReadyPromise).genomicMatch;
                if (!gm || !hasRealAllele(gm[4]) || !hasRealAllele(gm[5])) {
                  if (providerStatus.genebe !== 'error') {
                    providerStatus.genebe = 'skipped';
                  }
                  publishProgress();
                  return;
                }

                try {
                  const gbRes = await resolveGeneBeVariant(
                    gm[1],
                    gm[2],
                    gm[4],
                    gm[5],
                    selectedBuild,
                    performFetch,
                    genebeAuthHeader,
                    explicitUserTranscript,
                    expectedGeneCodingChange,
                  );
                  if (isAttemptAborted()) return;

                  let contributed = false;
                  if (gbRes.rsId && !enrichmentData.rsId) {
                    enrichmentData.rsId = gbRes.rsId;
                    contributed = true;
                  }
                  if (gbRes.geneSymbol && !gbRes.transcript && !enrichmentData.geneSymbol) {
                    enrichmentData.geneSymbol = gbRes.geneSymbol;
                    contributed = true;
                  }
                  if (
                    applyTranscriptGroup({
                      sourceRank: 1,
                      transcript: gbRes.transcript,
                      codingChange: gbRes.codingChange,
                      proteinChange: gbRes.proteinChange,
                      transcriptLabel: gbRes.transcriptLabel,
                      geneSymbol: gbRes.geneSymbol,
                    })
                  ) {
                    contributed = true;
                  }
                  if (gbRes.gnomadAf !== undefined) {
                    enrichmentData.gnomadAf = gbRes.gnomadAf;
                    if (gbRes.gnomadAc !== undefined) enrichmentData.gnomadAc = gbRes.gnomadAc;
                    if (gbRes.gnomadAn !== undefined) enrichmentData.gnomadAn = gbRes.gnomadAn;
                    if (gbRes.gnomadVersion) enrichmentData.gnomadVersion = gbRes.gnomadVersion;
                    contributed = true;
                  }
                  if (gbRes.revelScore !== undefined) {
                    enrichmentData.revelScore = gbRes.revelScore;
                    contributed = true;
                  }
                  if (gbRes.amScore !== undefined) {
                    enrichmentData.amScore = gbRes.amScore;
                    if (gbRes.amPred) enrichmentData.amPred = gbRes.amPred;
                    else delete enrichmentData.amPred;
                    contributed = true;
                  } else if (enrichmentData.amScore === undefined && gbRes.amPred && !enrichmentData.amPred) {
                    enrichmentData.amPred = gbRes.amPred;
                  }
                  if (gbRes.bayesDelScore !== undefined) {
                    enrichmentData.bayesDelScore = gbRes.bayesDelScore;
                    enrichmentData.bayesDelModel = gbRes.bayesDelModel ?? 'noAF';
                    if (gbRes.bayesDelPred) enrichmentData.bayesDelPred = gbRes.bayesDelPred;
                    else delete enrichmentData.bayesDelPred;
                    contributed = true;
                  } else if (
                    enrichmentData.bayesDelScore === undefined &&
                    gbRes.bayesDelPred &&
                    !enrichmentData.bayesDelPred
                  ) {
                    enrichmentData.bayesDelPred = gbRes.bayesDelPred;
                  }
                  if (gbRes.spliceAiScore !== undefined) {
                    enrichmentData.spliceAiScore = gbRes.spliceAiScore;
                    if (gbRes.spliceAiPred) enrichmentData.spliceAiPred = gbRes.spliceAiPred;
                    else delete enrichmentData.spliceAiPred;
                    contributed = true;
                  } else if (
                    enrichmentData.spliceAiScore === undefined &&
                    gbRes.spliceAiPred &&
                    !enrichmentData.spliceAiPred
                  ) {
                    enrichmentData.spliceAiPred = gbRes.spliceAiPred;
                  }
                  if (gbRes.acmgClassification) {
                    enrichmentData.acmgClassification = gbRes.acmgClassification;
                    contributed = true;
                  }
                  if (gbRes.acmgCriteria) enrichmentData.acmgCriteria = gbRes.acmgCriteria;

                  if (!hasAuthoritativeClinVar && gbRes.clinvarSignificance) {
                    enrichmentData.clinvarSignificance = gbRes.clinvarSignificance;
                    enrichmentData.clinvarSource = 'genebe';
                    if (gbRes.clinvarReview) enrichmentData.clinvarReview = gbRes.clinvarReview;
                    contributed = true;
                  }

                  if (contributed) mergeSource('genebe');
                  providerStatus.genebe = 'ok';
                  publishProgress();
                } catch (gbErr: any) {
                  if (isAbortError(gbErr) || gbErr?.is429) throw gbErr;
                  console.warn('[VariantHandler] GeneBe /v1/variant failed:', gbErr);
                  providerStatus.genebe = 'error';
                  publishProgress();
                }
              })();

              // ── Task 3: VariantValidator Concurrent Annotation (skipped if Step 0 already ran it) ──
              const vvTask = (async () => {
                if (step0VvAttempted || providerStatus.variantvalidator === 'ok' || providerStatus.variantvalidator === 'skipped') {
                  await coordReadyPromise;
                  return;
                }
                const gm =
                  initialGenomicMatch && !needsStructuralUcsc
                    ? initialGenomicMatch
                    : (await coordReadyPromise).genomicMatch;
                if (isAttemptAborted()) return;

                if (!gm || !hasRealAllele(gm[4]) || !hasRealAllele(gm[5])) {
                  if (providerStatus.variantvalidator !== 'error') {
                    providerStatus.variantvalidator = 'skipped';
                  }
                  publishProgress();
                  return;
                }

                const vvQuery =
                  explicitUserTranscript && activeParsed.codingChange
                    ? `${explicitUserTranscript}:${activeParsed.codingChange}`
                    : `${gm[1]}-${gm[2]}-${gm[4]}-${gm[5]}`;
                try {
                  const vvRes = await resolveVariantValidator(
                    vvQuery,
                    selectedBuild,
                    performFetch,
                    expectedGeneCodingChange,
                  );
                  if (isAttemptAborted()) return;
                  let contributed = false;
                  if (vvRes.geneSymbol && !vvRes.transcript && !enrichmentData.geneSymbol) {
                    enrichmentData.geneSymbol = vvRes.geneSymbol;
                    contributed = true;
                  }
                  if (
                    applyTranscriptGroup({
                      sourceRank: 2,
                      transcript: vvRes.transcript,
                      codingChange: vvRes.codingChange,
                      proteinChange: vvRes.proteinChange,
                      transcriptLabel: vvRes.transcriptLabel,
                      geneSymbol: vvRes.geneSymbol,
                    })
                  ) {
                    contributed = true;
                  }
                  if (vvRes.hgvsg && !enrichmentData.hgvsg) {
                    enrichmentData.hgvsg = vvRes.hgvsg;
                    contributed = true;
                  }
                  if (contributed) mergeSource('variantvalidator');
                  providerStatus.variantvalidator = 'ok';
                  publishProgress();
                } catch (vvErr: any) {
                  if (isAbortError(vvErr) || vvErr?.is429) throw vvErr;
                  console.warn('[VariantHandler] VariantValidator lookup failed:', vvErr);
                  providerStatus.variantvalidator = 'error';
                  publishProgress();
                }
              })();

              // ── Task 4: EMBL-EBI ProtVar (1-bp SNVs -> UniProt canonical accession & fallback p.) ──
              const protvarTask = (async () => {
                if (providerStatus.protvar === 'ok' || providerStatus.protvar === 'skipped') return;
                const gm =
                  initialGenomicMatch && !needsStructuralUcsc
                    ? initialGenomicMatch
                    : (await coordReadyPromise).genomicMatch;
                if (
                  !gm ||
                  !hasRealAllele(gm[4]) ||
                  !hasRealAllele(gm[5]) ||
                  gm[4].length !== 1 ||
                  gm[5].length !== 1 ||
                  !CONCRETEDNA_SNV_REGEX.test(gm[4]) ||
                  !CONCRETEDNA_SNV_REGEX.test(gm[5])
                ) {
                  providerStatus.protvar = 'skipped';
                  publishProgress();
                  return;
                }

                try {
                  const pvRes = await runOptionalWith429Retry(
                    () => resolveProtVar(gm[1], gm[2], gm[4], gm[5], selectedBuild, performFetch),
                    attemptController.signal,
                  );
                  if (isAttemptAborted()) return;
                  let contributed = false;
                  if (pvRes.uniprotAccession && !enrichmentData.uniprotAccession) {
                    enrichmentData.uniprotAccession = pvRes.uniprotAccession;
                    contributed = true;
                  }
                  if (pvRes.geneSymbol && !enrichmentData.geneSymbol) {
                    enrichmentData.geneSymbol = pvRes.geneSymbol;
                    contributed = true;
                  }
                  if (
                    pvRes.proteinChange &&
                    transcriptState.transcriptGroupRank === 0 &&
                    !userHasProtein &&
                    !enrichmentData.proteinChange
                  ) {
                    enrichmentData.proteinChange = pvRes.proteinChange;
                    enrichmentData.proteinNote = pvRes.uniprotAccession
                      ? `UniProt ${pvRes.uniprotAccession} isoform`
                      : 'UniProt canonical isoform';
                    contributed = true;
                  }
                  if (contributed) mergeSource('protvar');
                  providerStatus.protvar = 'ok';
                  publishProgress();
                } catch (pvErr: any) {
                  if (isAbortError(pvErr)) throw pvErr;
                  console.warn('[VariantHandler] ProtVar lookup failed:', pvErr);
                  providerStatus.protvar = 'error';
                  publishProgress();
                }
              })();

              // ── Task 5: UCSC gnomAD v4.1 (GRCh38) + UCSC CADD v1.7 (GRCh38 & GRCh37) ──
              const gnomadAndCaddTask = (async () => {
                const gm =
                  initialGenomicMatch && !needsStructuralUcsc
                    ? initialGenomicMatch
                    : (await coordReadyPromise).genomicMatch;
                const canQuerySnv = Boolean(
                  gm &&
                    hasRealAllele(gm[4]) &&
                    hasRealAllele(gm[5]) &&
                    gm[4].length === 1 &&
                    gm[5].length === 1 &&
                    CONCRETEDNA_SNV_REGEX.test(gm[4]) &&
                    CONCRETEDNA_SNV_REGEX.test(gm[5]),
                );

                if (!gm || !canQuerySnv) {
                  if (providerStatus.gnomadV4 !== 'ok') {
                    providerStatus.gnomadV4 = 'skipped';
                  }
                  publishProgress();
                  return;
                }

                const hgvsForUcsc = `chr${gm[1]}:g.${gm[2]}${gm[4]}>${gm[5]}`;

                let gnomadHadError = false;
                const trackedGnomadFetch: PerformFetch = async (url, opts) => {
                  try {
                    return await performFetch(url, opts);
                  } catch (err: any) {
                    if (!isAbortError(err) && !err?.is429) gnomadHadError = true;
                    throw err;
                  }
                };

                const runV4 =
                  selectedBuild === 'GRCh38' &&
                  providerStatus.gnomadV4 !== 'ok' &&
                  providerStatus.gnomadV4 !== 'skipped'
                    ? runOptionalWith429Retry(
                        () => resolveGnomadV4(hgvsForUcsc, trackedGnomadFetch),
                        attemptController.signal,
                      ).catch((e: any) => {
                        if (isAbortError(e)) throw e;
                        gnomadHadError = true;
                        return {};
                      })
                    : Promise.resolve(null);

                const runCadd = runOptionalWith429Retry(
                  () => resolveUcscCadd17(gm[1], gm[2], gm[4], gm[5], selectedBuild, performFetch),
                  attemptController.signal,
                ).catch((e: any) => {
                  if (isAbortError(e)) throw e;
                  return undefined;
                });

                const [gnomadV4Res, caddScore] = await Promise.all([runV4, runCadd]);
                if (isAttemptAborted()) return;

                if (typeof caddScore === 'number' && Number.isFinite(caddScore)) {
                  enrichmentData.caddPhred = caddScore;
                }
                if (gnomadV4Res) {
                  if (gnomadV4Res.gnomadV4ExomeAf !== undefined) enrichmentData.gnomadV4ExomeAf = gnomadV4Res.gnomadV4ExomeAf;
                  if (gnomadV4Res.gnomadV4ExomeAc !== undefined) enrichmentData.gnomadV4ExomeAc = gnomadV4Res.gnomadV4ExomeAc;
                  if (gnomadV4Res.gnomadV4ExomeAn !== undefined) enrichmentData.gnomadV4ExomeAn = gnomadV4Res.gnomadV4ExomeAn;
                  if (gnomadV4Res.gnomadV4GenomeAf !== undefined) enrichmentData.gnomadV4GenomeAf = gnomadV4Res.gnomadV4GenomeAf;
                  if (gnomadV4Res.gnomadV4GenomeAc !== undefined) enrichmentData.gnomadV4GenomeAc = gnomadV4Res.gnomadV4GenomeAc;
                  if (gnomadV4Res.gnomadV4GenomeAn !== undefined) enrichmentData.gnomadV4GenomeAn = gnomadV4Res.gnomadV4GenomeAn;
                  providerStatus.gnomadV4 = gnomadHadError ? 'error' : 'ok';
                }
                publishProgress();
              })();

              // ── Task 6: All of Us Research Program (CDR v8 on GRCh38) ──
              const allOfUsTask = (async () => {
                if (
                  selectedBuild !== 'GRCh38' ||
                  providerStatus.allOfUs === 'ok' ||
                  providerStatus.allOfUs === 'skipped'
                ) {
                  return;
                }
                const gm =
                  initialGenomicMatch && !needsStructuralUcsc
                    ? initialGenomicMatch
                    : (await coordReadyPromise).genomicMatch;
                if (!gm || !hasRealAllele(gm[4]) || !hasRealAllele(gm[5])) {
                  providerStatus.allOfUs = 'skipped';
                  publishProgress();
                  return;
                }

                try {
                  const aouRes = await runOptionalWith429Retry(
                    () => resolveAllOfUs(gm[1], gm[2], gm[4], gm[5], performFetch),
                    attemptController.signal,
                  );
                  if (isAttemptAborted()) return;
                  if (aouRes.allOfUsAf !== undefined) {
                    enrichmentData.allOfUsAf = aouRes.allOfUsAf;
                    if (aouRes.allOfUsAc !== undefined) enrichmentData.allOfUsAc = aouRes.allOfUsAc;
                    if (aouRes.allOfUsAn !== undefined) enrichmentData.allOfUsAn = aouRes.allOfUsAn;
                    enrichmentData.allOfUsSource = 'cdr-v8';
                  }
                  providerStatus.allOfUs = 'ok';
                  publishProgress();
                } catch (aouErr: any) {
                  if (isAbortError(aouErr)) throw aouErr;
                  console.warn('[VariantHandler] All of Us fetch failed:', aouErr);
                  providerStatus.allOfUs = 'error';
                  publishProgress();
                }
              })();

              // ── Task 7: dbNSFP v5.4c (CDN /data/variant + per-user modes & custom self-hosted URL) ──
              const dbnsfpTask = (async () => {
                if (
                  step0DbnsfpAttempted ||
                  providerCfg.dbnsfpMode === 'off' ||
                  providerStatus.dbnsfp === 'ok' ||
                  providerStatus.dbnsfp === 'skipped'
                ) {
                  await coordReadyPromise;
                  return;
                }

                if (providerCfg.dbnsfpMode === 'fallback') {
                  await Promise.allSettled([coordReadyPromise, genebeTask, allOfUsTask]);
                  if (isAttemptAborted()) return;
                  const alreadySatisfied =
                    enrichmentData.revelScore !== undefined &&
                    enrichmentData.amScore !== undefined &&
                    Boolean(enrichmentData.rsId) &&
                    (selectedBuild === 'GRCh38' || enrichmentData.allOfUsAf !== undefined);
                  if (alreadySatisfied) {
                    providerStatus.dbnsfp = 'skipped';
                    publishProgress();
                    return;
                  }
                }

                const gm =
                  initialGenomicMatch && !needsStructuralUcsc
                    ? initialGenomicMatch
                    : (await coordReadyPromise).genomicMatch;
                if (!gm || !hasRealAllele(gm[4]) || !hasRealAllele(gm[5])) {
                  if (providerStatus.dbnsfp !== 'error') {
                    providerStatus.dbnsfp = 'skipped';
                  }
                  publishProgress();
                  return;
                }

                try {
                  const dbRes = await runOptionalWith429Retry(
                    () =>
                      resolveDbnsfp({
                        chrom: gm[1],
                        pos: gm[2],
                        ref: gm[4],
                        alt: gm[5],
                        preferredTranscript: explicitUserTranscript,
                        build: selectedBuild,
                        config: providerCfg,
                        performFetch,
                      }),
                    attemptController.signal,
                  );
                  if (isAttemptAborted()) return;
                  applyDbnsfpFields(dbRes);
                  publishProgress();
                } catch (dbErr: any) {
                  if (isAbortError(dbErr)) throw dbErr;
                  console.warn('[VariantHandler] dbNSFP query failed:', dbErr);
                  providerStatus.dbnsfp = 'error';
                  publishProgress();
                }
              })();

              // ── Task 8: ClinVar E-utilities Direct (starts at t=0; exact coords beat rsID) ──
              const initialClinvarQuery =
                explicitUserTranscript && (activeParsed.codingChange || activeParsed.proteinChange)
                  ? `${explicitUserTranscript}:${activeParsed.codingChange || activeParsed.proteinChange}`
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
                      ncbiApiKey,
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
                    await Promise.allSettled([coordReadyPromise, genebeTask, vvTask]);
                    if (isAttemptAborted()) return;

                    const hgvsForClinVar =
                      (transcriptState.transcriptGroupRank > 0 || Boolean(explicitUserTranscript)) &&
                      enrichmentData.transcript &&
                      enrichmentData.codingChange
                        ? `${enrichmentData.transcript}:${enrichmentData.codingChange}`
                        : explicitUserTranscript && activeParsed.codingChange
                        ? `${explicitUserTranscript}:${activeParsed.codingChange}`
                        : explicitUserTranscript && activeParsed.proteinChange
                        ? `${explicitUserTranscript}:${activeParsed.proteinChange}`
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
                          ncbiApiKey,
                        });
                        if (isAttemptAborted()) return;
                        if (
                          fallbackRes.clinvarSignificance ||
                          fallbackRes.foundUnclassified ||
                          fallbackRes.rsId
                        ) {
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
                    // Assign unconditionally so an unclassified live ClinVar record clears stale fallback values
                    enrichmentData.clinvarSignificance = clinvarDirect.clinvarSignificance;
                    enrichmentData.clinvarReview = clinvarDirect.clinvarReview;
                    enrichmentData.clinvarSource = clinvarDirect.clinvarSignificance ? 'clinvar' : undefined;
                  }
                  if (clinvarDirect.rcvAccession) enrichmentData.rcvAccession = clinvarDirect.rcvAccession;
                  if (clinvarDirect.clinvarVariationId) enrichmentData.clinvarVariationId = clinvarDirect.clinvarVariationId;
                  if (clinvarDirect.vcvAccession) enrichmentData.vcvAccession = clinvarDirect.vcvAccession;
                  if (transcriptState.transcriptGroupRank === 0 && !enrichmentData.ambiguousCandidates?.length) {
                    if (clinvarDirect.codingChange && !enrichmentData.codingChange) {
                      enrichmentData.codingChange = clinvarDirect.codingChange;
                    }
                    if (clinvarDirect.proteinChange && !enrichmentData.proteinChange) {
                      enrichmentData.proteinChange = clinvarDirect.proteinChange;
                    }
                  }
                  if (clinvarDirect.rsId && !enrichmentData.rsId) enrichmentData.rsId = clinvarDirect.rsId;

                  // Second-pass coordinate liftover if ClinVar yielded c. notation on allele-less input
                  if (
                    !enrichmentData.ambiguousCandidates?.length &&
                    (!enrichmentData.hgvsg || !enrichmentData.hgvsg.includes('>')) &&
                    clinvarDirect.codingChange &&
                    (explicitUserTranscript || enrichmentData.transcript)
                  ) {
                    try {
                      const tx = explicitUserTranscript || enrichmentData.transcript;
                      const secondRes = await resolveVariantValidator(
                        `${tx!}:${clinvarDirect.codingChange}`,
                        selectedBuild,
                        performFetch,
                      );
                      if (secondRes.hgvsg) {
                        enrichmentData.hgvsg = secondRes.hgvsg;
                      }
                    } catch (secondErr: any) {
                      if (isAbortError(secondErr) || secondErr?.is429) throw secondErr;
                      console.warn('[VariantHandler] Second-pass VariantValidator liftover failed:', secondErr);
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
                genebeTask,
                vvTask,
                protvarTask,
                gnomadAndCaddTask,
                allOfUsTask,
                dbnsfpTask,
                clinvarTask,
              ]);

              const finalCtx = await coordReadyPromise;
              if (abortController.signal.aborted) {
                throw new DOMException('Aborted', 'AbortError');
              }

              abortController.signal.removeEventListener('abort', forwardOuterAbort);

              for (const p of Object.keys(providerStatus) as EnrichmentProvider[]) {
                if (providerStatus[p] === 'pending') {
                  providerStatus[p] = 'skipped';
                }
              }

              const hasAnyProviderError = Object.values(providerStatus).includes('error');
              enrichmentData.enrichmentComplete = !hasAnyProviderError && !enrichmentData.ambiguousCandidates?.length;

              const finalSnapshot: EnrichmentData = {
                ...enrichmentData,
                ...(enrichmentData.sources ? { sources: [...enrichmentData.sources] } : {}),
                providerStatus: { ...providerStatus },
              };

              let secondaryCacheKey: string | undefined;
              // Cache when core providers succeeded without pending/ambiguous state even if optional providers errored.
              // Only mirror to the genomic cache key for pure non-transcript/gene inputs (e.g. rsID or structural genomic).
              const isPureNonTranscriptLookup =
                !explicitUserTranscript &&
                !activeParsed.codingChange &&
                !activeParsed.proteinChange &&
                !activeParsed.geneSymbol;
              if (!hasBlockingCacheStatus(finalSnapshot)) {
                memoryCache.set(queryKey, finalSnapshot);
                if (
                  isPureNonTranscriptLookup &&
                  finalCtx.activeQueryKey !== rawQueryKey &&
                  finalCtx.activeQueryKey.includes(':g.')
                ) {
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
                const hostKey =
                  typeof err.rateLimitHost === 'string' && err.rateLimitHost
                    ? err.rateLimitHost
                    : 'global';
                const baseRetrySec = err.retryAfter || 5;
                const backoffSec = Math.round(baseRetrySec * Math.pow(1.5, attempts - 1) + Math.random() * 2);
                hostRateLimitResetTimes.set(hostKey, Date.now() + backoffSec * 1000);
                pendingBackoffMs = backoffSec * 1000;
                console.warn(`[VariantHandler] Rate limit 429 (${hostKey}) reset in ${backoffSec}s. Attempt ${attempts}/3.`);
                continue;
              }
              throw err;
            }
          }
          if (enrichmentData.source !== 'none') {
            for (const p of Object.keys(providerStatus) as EnrichmentProvider[]) {
              if (providerStatus[p] === 'pending') {
                providerStatus[p] = 'error';
              }
            }
            enrichmentData.enrichmentComplete = false;
            return {
              ...enrichmentData,
              ...(enrichmentData.sources ? { sources: [...enrichmentData.sources] } : {}),
              providerStatus: { ...providerStatus },
            };
          }
          throw new Error('Too many requests. Rate limit backoff exceeded.');
        })();

        entry = { promise, abortController, consumers: 0 };
        inFlightRequests.set(queryKey, entry);
      }
      if (ownedEntriesRef.current.get(queryKey) !== entry) {
        releaseOwnedKey(queryKey, true);
        entry.consumers += 1;
        ownedEntriesRef.current.set(queryKey, entry);
      }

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
        releaseOwnedKey(queryKey, false);
        const isCurrentEntry = inFlightRequests.get(queryKey) === activeEntry;
        if (abortRef.current === activeEntry.abortController) {
          abortRef.current = null;
        }
        if (isCurrentEntry && activeEntry.consumers === 0) {
          inFlightRequests.delete(queryKey);
        }
        if (
          requestSeqRef.current === reqSeq &&
          currentQueryKeyRef.current === queryKey &&
          !activeEntry.abortController.signal.aborted
        ) {
          setIsLoading(false);
          setProgress(null);
        }
      }
    },
    [releaseOwnedKey],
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

    for (const k of Array.from(ownedEntriesRef.current.keys())) {
      if (k !== queryKey) {
        releaseOwnedKey(k, true);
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
      if (!enabled) {
        resetEnrichmentState();
        return undefined;
      }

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
    [enabled, abortOwnedRequests, fetchEnrichment, resetEnrichmentState],
  );

  const refetch = useCallback(() => {
    if (!enabled) return;
    const queryKey = deriveQueryKey(parsed, build);
    if (!queryKey) return;
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    currentQueryKeyRef.current = queryKey;
    setEnrichment(null);
    setError(null);
    setIsLoading(true);
    setProgress('Refreshing annotations...');
    void fetchEnrichment(queryKey, build, true, parsed);
  }, [enabled, parsed, build, fetchEnrichment]);

  return { enrichment, isLoading, progress, error, refetch, lookupInstantly };
}
