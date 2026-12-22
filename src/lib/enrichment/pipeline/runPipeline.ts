/**
 * Variant Handler — Enrichment pipeline entry point
 *
 * Runs one lookup: Step 0 and all provider tasks start together, partial
 * results stream to the UI, and the final annotation is cached. When a
 * provider answers HTTP 429 the attempt restarts after a backoff (at most
 * three attempts), keeping everything already resolved.
 */
import { ParsedVariant, GenomeBuild } from '../../parser';
import { EnrichmentData, EnrichmentProvider } from '../types';
import { hasBlockingCacheStatus, memoryCache, savePersistentCache } from '../cache';
import { suggestBuildForRefMismatch } from '../ucscSequence';
import { abortableSleep } from '../networkServices';
import {
  Attempt,
  PipelineCallbacks,
  RequestState,
  ResolvedCoordContext,
  createRequestState,
  setProgressIfCurrent,
  snapshotOf,
} from './context';
import { abortError, createPerformFetch, isAbortError, isRateLimitError, recordRateLimitBackoff } from './fetchClient';
import { startCoordinateResolution } from './resolveCoordinates';
import { runGeneBeTask, runProtVarTask, runRefValidateTask, runVariantValidatorTask } from './annotationTasks';
import { runAllOfUsTask, runDbnsfpTask, runGnomadAndCaddTask } from './frequencyTasks';
import { startClinvarTask } from './clinvarTask';

const MAX_ATTEMPTS = 3;

function setPendingProviders(req: RequestState, status: 'skipped' | 'error'): void {
  for (const p of Object.keys(req.providerStatus) as EnrichmentProvider[]) {
    if (req.providerStatus[p] === 'pending') req.providerStatus[p] = status;
  }
}

/** Starts every task of one attempt and waits for all of them. */
async function runAllTasks(a: Attempt): Promise<ResolvedCoordContext> {
  a.coordReady = startCoordinateResolution(a);
  const refValidate = runRefValidateTask(a);
  const genebe = runGeneBeTask(a);
  const vv = runVariantValidatorTask(a);
  const protvar = runProtVarTask(a);
  const gnomadAndCadd = runGnomadAndCaddTask(a);
  const allOfUs = runAllOfUsTask(a);
  const dbnsfp = runDbnsfpTask(a, [genebe, allOfUs]);
  const clinvar = startClinvarTask(a, () => [genebe, vv]);
  await Promise.all([a.coordReady, refValidate, genebe, vv, protvar, gnomadAndCadd, allOfUs, dbnsfp, clinvar]);
  return a.coordReady;
}

/**
 * Caches the final annotation under the query key. A pure rsID or structural
 * lookup is also cached under the genomic key it resolved to, so typing that
 * key later is answered from the cache. Returns that second key, if any.
 */
function cacheFinalSnapshot(req: RequestState, finalCtx: ResolvedCoordContext, snapshot: EnrichmentData): string | undefined {
  if (hasBlockingCacheStatus(snapshot)) return undefined;
  memoryCache.set(req.queryKey, snapshot);
  const { parsed } = req;
  const isPureNonTranscriptLookup =
    !req.explicitUserTranscript && !parsed.codingChange && !parsed.proteinChange && !parsed.geneSymbol;
  let secondaryKey: string | undefined;
  if (isPureNonTranscriptLookup && finalCtx.activeQueryKey !== req.rawQueryKey && finalCtx.activeQueryKey.includes(':g.')) {
    const candidate = `${finalCtx.activeQueryKey}@${req.build}`;
    if (candidate !== req.queryKey) {
      secondaryKey = candidate;
      memoryCache.set(candidate, snapshot);
    }
  }
  savePersistentCache(memoryCache);
  return secondaryKey;
}

/** In the background, checks whether a reference-base mismatch would match the other genome build. */
function suggestOtherBuild(req: RequestState, snapshot: EnrichmentData, secondaryKey: string | undefined, outerSignal: AbortSignal): void {
  const probe = req.refMismatchProbe;
  const baseMismatch = req.refMismatch;
  if (!probe || snapshot.refMismatch !== baseMismatch) return;
  void suggestBuildForRefMismatch(probe, req.build, createPerformFetch(outerSignal))
    .then((hint) => {
      if (!hint || snapshot.refMismatch !== baseMismatch) return;
      const updated: EnrichmentData = {
        ...snapshot,
        ...(snapshot.sources ? { sources: [...snapshot.sources] } : {}),
        providerStatus: { ...snapshot.providerStatus },
        refMismatch: `${baseMismatch} ${hint}`,
      };
      let cacheUpdated = false;
      for (const key of [req.queryKey, secondaryKey]) {
        if (key && memoryCache.get(key) === snapshot) {
          memoryCache.set(key, updated);
          cacheUpdated = true;
        }
      }
      if (cacheUpdated) savePersistentCache(memoryCache);
      if (req.callbacks.isCurrent()) req.callbacks.replacePublished(snapshot, updated);
    })
    .catch(() => {});
}

async function runAttempt(req: RequestState, outerSignal: AbortSignal): Promise<EnrichmentData> {
  if (outerSignal.aborted) throw abortError();
  const attemptController = new AbortController();
  const forwardOuterAbort = () => attemptController.abort();
  outerSignal.addEventListener('abort', forwardOuterAbort, { once: true });
  const a: Attempt = {
    req,
    performFetch: createPerformFetch(attemptController.signal),
    signal: attemptController.signal,
    isAborted: () => outerSignal.aborted || attemptController.signal.aborted,
    step0VvAttempted: false,
    step0DbnsfpAttempted: false,
    coordReady: Promise.resolve({ activeQueryKey: req.rawQueryKey, genomicMatch: null }),
  };
  try {
    const finalCtx = await runAllTasks(a);
    if (outerSignal.aborted) throw abortError();
    outerSignal.removeEventListener('abort', forwardOuterAbort);
    setPendingProviders(req, 'skipped');
    const hasAnyProviderError = Object.values(req.providerStatus).includes('error');
    req.enrichmentData.enrichmentComplete = !hasAnyProviderError && !req.enrichmentData.ambiguousCandidates?.length;
    const snapshot = snapshotOf(req);
    const secondaryKey = cacheFinalSnapshot(req, finalCtx, snapshot);
    suggestOtherBuild(req, snapshot, secondaryKey, outerSignal);
    return snapshot;
  } catch (err: unknown) {
    outerSignal.removeEventListener('abort', forwardOuterAbort);
    attemptController.abort();
    throw err;
  }
}

/** Gets ready for the next attempt: failed providers run again, the rest keep their results. */
function prepareRetry(req: RequestState): void {
  req.enrichmentData.fetchedAt = Date.now();
  for (const provider of Object.keys(req.providerStatus) as EnrichmentProvider[]) {
    if (req.providerStatus[provider] === 'error') req.providerStatus[provider] = 'pending';
  }
  if (req.resolvedCoordCtx && !req.resolvedCoordCtx.genomicMatch) req.resolvedCoordCtx = null;
}

export async function runEnrichmentPipeline(
  queryKey: string,
  parsed: ParsedVariant,
  build: GenomeBuild,
  outerSignal: AbortSignal,
  callbacks: PipelineCallbacks,
): Promise<EnrichmentData> {
  const req = createRequestState(queryKey, parsed, build, callbacks);
  let pendingBackoffMs = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) prepareRetry(req);
    if (pendingBackoffMs > 0) {
      setProgressIfCurrent(req, `Rate limited. Waiting ${Math.ceil(pendingBackoffMs / 1000)}s before retry...`);
      await abortableSleep(pendingBackoffMs, outerSignal);
      pendingBackoffMs = 0;
    }
    try {
      return await runAttempt(req, outerSignal);
    } catch (err: unknown) {
      if (isAbortError(err) && !outerSignal.aborted) throw err;
      if (!isRateLimitError(err)) throw err;
      const { host, backoffSec } = recordRateLimitBackoff(err, attempt);
      pendingBackoffMs = backoffSec * 1000;
      console.warn(`[VariantHandler] Rate limit 429 (${host}) reset in ${backoffSec}s. Attempt ${attempt}/${MAX_ATTEMPTS}.`);
    }
  }
  if (req.enrichmentData.source !== 'none') {
    setPendingProviders(req, 'error');
    req.enrichmentData.enrichmentComplete = false;
    return snapshotOf(req);
  }
  throw new Error('Too many requests. Rate limit backoff exceeded.');
}
