/**
 * Variant Handler — Population frequency and score tasks
 *
 * UCSC gnomAD v4.1 with CADD v1.7, the All of Us Research Program, and
 * dbNSFP. These are optional: a failure marks the provider as errored but
 * never stops the lookup.
 */
import { resolveGnomadV4, resolveUcscCadd17, UcscGnomadResult } from '../../ucscGnomad';
import { resolveAllOfUs } from '../../allOfUs';
import { resolveDbnsfp } from '../../dbnsfp';
import { PerformFetch } from '../types';
import { Attempt, directGenomicMatch, hasRealAlleles, isConcreteSnv, publishProgress } from './context';
import { applyDbnsfpFields } from './mergers';
import { isAbortError, isRateLimitError, runOptionalWith429Retry } from './fetchClient';

const GNOMAD_V4_FIELDS = [
  'gnomadV4ExomeAf',
  'gnomadV4ExomeAc',
  'gnomadV4ExomeAn',
  'gnomadV4GenomeAf',
  'gnomadV4GenomeAc',
  'gnomadV4GenomeAn',
] as const;

/** Task 5: gnomAD v4.1 frequencies (GRCh38 only) and the CADD score, for single-base substitutions. */
export async function runGnomadAndCaddTask(a: Attempt): Promise<void> {
  const req = a.req;
  const { providerStatus, enrichmentData: data } = req;
  const gm = directGenomicMatch(req) ?? (await a.coordReady).genomicMatch;
  if (!isConcreteSnv(gm)) {
    if (providerStatus.gnomadV4 !== 'ok') providerStatus.gnomadV4 = 'skipped';
    publishProgress(a);
    return;
  }

  let gnomadHadError = false;
  const trackedGnomadFetch: PerformFetch = async (url, opts) => {
    try {
      return await a.performFetch(url, opts);
    } catch (err: unknown) {
      if (!isAbortError(err) && !isRateLimitError(err)) gnomadHadError = true;
      throw err;
    }
  };
  const runV4: Promise<UcscGnomadResult | null> =
    req.build === 'GRCh38' && providerStatus.gnomadV4 !== 'ok' && providerStatus.gnomadV4 !== 'skipped'
      ? runOptionalWith429Retry(
          () => resolveGnomadV4(`chr${gm[1]}:g.${gm[2]}${gm[4]}>${gm[5]}`, trackedGnomadFetch),
          a.signal,
        ).catch((e: unknown): UcscGnomadResult => {
          if (isAbortError(e)) throw e;
          gnomadHadError = true;
          return {};
        })
      : Promise.resolve(null);
  const runCadd = runOptionalWith429Retry(
    () => resolveUcscCadd17(gm[1], gm[2], gm[4], gm[5], req.build, a.performFetch),
    a.signal,
  ).catch((e: unknown) => {
    if (isAbortError(e)) throw e;
    return undefined;
  });

  const [gnomadV4Res, caddScore] = await Promise.all([runV4, runCadd]);
  if (a.isAborted()) return;
  if (typeof caddScore === 'number' && Number.isFinite(caddScore)) data.caddPhred = caddScore;
  if (gnomadV4Res) {
    for (const field of GNOMAD_V4_FIELDS) {
      if (gnomadV4Res[field] !== undefined) data[field] = gnomadV4Res[field];
    }
    providerStatus.gnomadV4 = gnomadHadError ? 'error' : 'ok';
  }
  publishProgress(a);
}

/** Task 6: All of Us Research Program (CDR v8) frequencies, GRCh38 only. */
export async function runAllOfUsTask(a: Attempt): Promise<void> {
  const req = a.req;
  const { providerStatus, enrichmentData: data } = req;
  if (req.build !== 'GRCh38' || providerStatus.allOfUs === 'ok' || providerStatus.allOfUs === 'skipped') return;
  const gm = directGenomicMatch(req) ?? (await a.coordReady).genomicMatch;
  if (!hasRealAlleles(gm)) {
    providerStatus.allOfUs = 'skipped';
    publishProgress(a);
    return;
  }
  try {
    const aouRes = await runOptionalWith429Retry(() => resolveAllOfUs(gm[1], gm[2], gm[4], gm[5], a.performFetch), a.signal);
    if (a.isAborted()) return;
    if (aouRes.allOfUsAf !== undefined) {
      data.allOfUsAf = aouRes.allOfUsAf;
      if (aouRes.allOfUsAc !== undefined) data.allOfUsAc = aouRes.allOfUsAc;
      if (aouRes.allOfUsAn !== undefined) data.allOfUsAn = aouRes.allOfUsAn;
      data.allOfUsSource = 'cdr-v8';
    }
    providerStatus.allOfUs = 'ok';
  } catch (aouErr: unknown) {
    if (isAbortError(aouErr)) throw aouErr;
    console.warn('[VariantHandler] All of Us fetch failed:', aouErr);
    providerStatus.allOfUs = 'error';
  }
  publishProgress(a);
}

function dbnsfpDone(a: Attempt): boolean {
  const status = a.req.providerStatus.dbnsfp;
  return a.step0DbnsfpAttempted || a.req.providerCfg.dbnsfpMode === 'off' || status === 'ok' || status === 'skipped';
}

/** In "fallback" mode dbNSFP only runs when the other providers left key fields empty. */
function fallbackAlreadySatisfied(a: Attempt): boolean {
  const { enrichmentData: data, build } = a.req;
  return (
    data.revelScore !== undefined &&
    data.amScore !== undefined &&
    Boolean(data.rsId) &&
    (build === 'GRCh38' || data.allOfUsAf !== undefined)
  );
}

/**
 * Task 7: dbNSFP v5.4c scores. `otherTasks` are the GeneBe and All of Us
 * tasks, which "fallback" mode waits for before deciding to query.
 */
export async function runDbnsfpTask(a: Attempt, otherTasks: Promise<void>[]): Promise<void> {
  const req = a.req;
  const { providerStatus } = req;
  if (dbnsfpDone(a)) {
    await a.coordReady;
    return;
  }
  if (req.providerCfg.dbnsfpMode === 'fallback') {
    await Promise.allSettled([a.coordReady, ...otherTasks]);
    if (a.isAborted()) return;
    if (fallbackAlreadySatisfied(a)) {
      providerStatus.dbnsfp = 'skipped';
      publishProgress(a);
      return;
    }
  }
  const gm = directGenomicMatch(req) ?? (await a.coordReady).genomicMatch;
  // Step 0 may have queried dbNSFP while this task waited.
  if (dbnsfpDone(a)) return;
  if (!hasRealAlleles(gm)) {
    if (providerStatus.dbnsfp !== 'error') providerStatus.dbnsfp = 'skipped';
    publishProgress(a);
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
          preferredTranscript: req.explicitUserTranscript,
          build: req.build,
          config: req.providerCfg,
          performFetch: a.performFetch,
        }),
      a.signal,
    );
    if (a.isAborted()) return;
    applyDbnsfpFields(a, dbRes);
  } catch (dbErr: unknown) {
    if (isAbortError(dbErr)) throw dbErr;
    console.warn('[VariantHandler] dbNSFP query failed:', dbErr);
    providerStatus.dbnsfp = 'error';
  }
  publishProgress(a);
}
