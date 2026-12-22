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
 * the provider pipeline in `src/lib/enrichment/pipeline/` (entry point
 * `runPipeline.ts`) queries all providers concurrently and streams partial
 * annotations back. This hook owns the React side: debouncing, the instant
 * cache path, loading and error state, and sharing lookups between instances
 * (`useSharedLookups`).
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { useSharedLookups } from './useSharedLookups';
import { ParsedVariant, GenomeBuild } from '../lib/parser';
import { EnrichmentData, UseVariantEnrichmentResult, InFlightEntry } from '../lib/enrichment/types';
import { memoryCache, cacheReady, savePersistentCache, deriveQueryKey, isValidCacheEntry, DEBOUNCE_MS } from '../lib/enrichment/cache';
import { isAbortError } from '../lib/enrichment/pipeline/fetchClient';
import { runEnrichmentPipeline } from '../lib/enrichment/pipeline/runPipeline';

// Re-export public utilities & types for downstream consumers & tests
export type { EnrichmentData, UseVariantEnrichmentResult, InFlightEntry } from '../lib/enrichment/types';
export { deriveQueryKey, clearEnrichmentCache } from '../lib/enrichment/cache';
export { resolveUcscSequence, validateRefAllele } from '../lib/enrichment/ucscSequence';
export { parseGeneBeVariant } from '../lib/genebe';
export { parseVariantValidatorResponse } from '../lib/variantValidator';
export { _resetRateLimits } from '../lib/enrichment/pipeline/fetchClient';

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
  const currentQueryKeyRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);
  const { releaseOtherKeys, abortOwnedRequests, discardLookup, joinOrStart, finishWaiting } = useSharedLookups();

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

  /** Shows a valid cached annotation at once. Returns it, or undefined when there is none. */
  const showCachedIfValid = useCallback((queryKey: string): EnrichmentData | undefined => {
    const cached = memoryCache.get(queryKey);
    if (!isValidCacheEntry(cached)) return undefined;
    requestSeqRef.current++;
    setEnrichment(cached);
    setError(null);
    setIsLoading(false);
    setProgress(null);
    return cached;
  }, []);

  const showLoading = useCallback((message: string) => {
    setEnrichment(null);
    setError(null);
    setIsLoading(true);
    setProgress(message);
  }, []);

  const isCurrentRequest = useCallback(
    (reqSeq: number, queryKey: string) => requestSeqRef.current === reqSeq && currentQueryKeyRef.current === queryKey,
    [],
  );

  /** Joins the lookup already running for `queryKey`, or starts one. */
  const startOrJoinRequest = useCallback(
    (queryKey: string, targetParsed: ParsedVariant, targetBuild: GenomeBuild, reqSeq: number): InFlightEntry =>
      joinOrStart(queryKey, (signal) =>
        runEnrichmentPipeline(queryKey, targetParsed, targetBuild, signal, {
          isCurrent: () => isCurrentRequest(reqSeq, queryKey),
          setProgress,
          publish: setEnrichment,
          replacePublished: (previous, next) => setEnrichment((prev) => (prev === previous ? next : prev)),
        }),
      ),
    [isCurrentRequest, joinOrStart],
  );

  /** Waits for a lookup, shows its result or error, and releases this hook's share of it. */
  const settleRequest = useCallback(
    async (entry: InFlightEntry, queryKey: string, reqSeq: number): Promise<EnrichmentData | undefined> => {
      try {
        const data = await entry.promise;
        if (isCurrentRequest(reqSeq, queryKey)) setEnrichment(data);
        return data;
      } catch (err: unknown) {
        if (isAbortError(err)) return undefined;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[VariantHandler] Enrichment fetch failed:', msg);
        if (isCurrentRequest(reqSeq, queryKey)) {
          setEnrichment(null);
          setError(msg);
        }
        return undefined;
      } finally {
        finishWaiting(queryKey, entry);
        if (isCurrentRequest(reqSeq, queryKey) && !entry.abortController.signal.aborted) {
          setIsLoading(false);
          setProgress(null);
        }
      }
    },
    [isCurrentRequest, finishWaiting],
  );

  const fetchEnrichment = useCallback(
    async (
      queryKey: string,
      buildArg: GenomeBuild | undefined,
      forceFresh = false,
      currentParsed = parsed,
    ): Promise<EnrichmentData | undefined> => {
      const selectedBuild: GenomeBuild = buildArg === 'GRCh37' ? 'GRCh37' : 'GRCh38';
      const reqSeq = ++requestSeqRef.current;

      if (forceFresh) {
        memoryCache.delete(queryKey);
        savePersistentCache(memoryCache);
        discardLookup(queryKey);
      }

      // Ensure session-storage preload has completed before the first cache read
      await cacheReady;
      if (!isCurrentRequest(reqSeq, queryKey)) return undefined;

      const cached = forceFresh ? undefined : memoryCache.get(queryKey);
      if (cached && isValidCacheEntry(cached)) {
        setEnrichment(cached);
        setIsLoading(false);
        setProgress(null);
        return cached;
      }
      if (cached) {
        memoryCache.delete(queryKey);
        savePersistentCache(memoryCache);
      }

      setIsLoading(true);
      setProgress(forceFresh ? 'Refreshing annotations...' : 'Querying annotations...');
      setError(null);
      const entry = startOrJoinRequest(queryKey, currentParsed, selectedBuild, reqSeq);
      return settleRequest(entry, queryKey, reqSeq);
    },
    // `parsed` is only a default argument; every caller passes its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isCurrentRequest, startOrJoinRequest, settleRequest, discardLookup],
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

    releaseOtherKeys(queryKey);

    // Synchronous hot-cache fast path: avoid debounce delay and skeleton flash on cached variants
    if (showCachedIfValid(queryKey)) return;
    showLoading('Initializing lookup...');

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
    showCachedIfValid,
    showLoading,
    releaseOtherKeys,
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

      const cached = showCachedIfValid(queryKey);
      if (cached) return cached;
      showLoading('Querying annotations...');
      return await fetchEnrichment(queryKey, targetBuild, false, targetParsed);
    },
    [enabled, abortOwnedRequests, fetchEnrichment, resetEnrichmentState, showCachedIfValid, showLoading],
  );

  const refetch = useCallback(() => {
    if (!enabled) return;
    const queryKey = deriveQueryKey(parsed, build);
    if (!queryKey) return;
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    currentQueryKeyRef.current = queryKey;
    showLoading('Refreshing annotations...');
    void fetchEnrichment(queryKey, build, true, parsed);
  }, [enabled, parsed, build, fetchEnrichment, showLoading]);

  return { enrichment, isLoading, progress, error, refetch, lookupInstantly };
}
