/**
 * Variant Handler — Step 0 shared helpers
 *
 * rsID and gene-level inputs resolve to coordinates the same way: GeneBe
 * /v2/convert, optionally backed by dbNSFP, then a common decision on whether
 * the result is a single variant, ambiguous, or unresolved.
 */
import { resolveDbnsfp, DbnsfpQueryParams } from '../../dbnsfp';
import { convertViaGeneBeDetailed } from '../../genebe';
import { Attempt, ResolvedCoordContext, publishProgress, resolveTo, resolveUnchanged } from './context';
import { applyDbnsfpFields } from './mergers';
import { abortError, isAbortError, rethrowIfFatal, runOptionalWith429Retry } from './fetchClient';

type DbnsfpResult = Awaited<ReturnType<typeof resolveDbnsfp>>;
type GeneBeConvert = Awaited<ReturnType<typeof convertViaGeneBeDetailed>>;
type DbnsfpInput = Omit<DbnsfpQueryParams, 'build' | 'config' | 'performFetch'>;

export interface ConversionOutcome {
  gbDetailed: GeneBeConvert;
  gbErr: unknown;
  dbRes: DbnsfpResult | null;
}

export function throwIfAborted(a: Attempt): void {
  if (a.isAborted()) throw abortError();
}

/** Queries dbNSFP during Step 0 and marks it as done so its own task skips. */
function queryDbnsfpInStep0(a: Attempt, input: DbnsfpInput): Promise<DbnsfpResult | null> {
  const { build, providerCfg, providerStatus } = a.req;
  return runOptionalWith429Retry(
    () => resolveDbnsfp({ ...input, build, config: providerCfg, performFetch: a.performFetch }),
    a.signal,
  )
    .then((res) => {
      a.step0DbnsfpAttempted = true;
      return res;
    })
    .catch((e: unknown) => {
      if (isAbortError(e)) throw e;
      a.step0DbnsfpAttempted = true;
      providerStatus.dbnsfp = 'error';
      return null;
    });
}

/**
 * Converts `notation` with GeneBe. When `dbnsfpInput` is given, dbNSFP runs
 * alongside it ("auto"/"custom" mode) or only after GeneBe found nothing
 * ("fallback" mode).
 */
export async function convertWithDbnsfp(
  a: Attempt,
  notation: string,
  dbnsfpInput: DbnsfpInput | null,
): Promise<ConversionOutcome> {
  const { performFetch } = a;
  const { genebeAuthHeader, providerCfg } = a.req;
  const runsAlongside = dbnsfpInput && (providerCfg.dbnsfpMode === 'auto' || providerCfg.dbnsfpMode === 'custom');
  let gbErr: unknown = null;
  const [gbDetailed, initialDbRes] = await Promise.all([
    convertViaGeneBeDetailed(notation, performFetch, genebeAuthHeader).catch((e: unknown): GeneBeConvert => {
      rethrowIfFatal(e);
      gbErr = e;
      return { result: null };
    }),
    runsAlongside ? queryDbnsfpInStep0(a, dbnsfpInput) : Promise.resolve(null),
  ]);
  throwIfAborted(a);

  let dbRes = initialDbRes;
  const geneBeFoundNothing = !gbDetailed.result && !gbDetailed.ambiguousCandidates?.length;
  if (dbnsfpInput && providerCfg.dbnsfpMode === 'fallback' && geneBeFoundNothing) {
    dbRes = await queryDbnsfpInStep0(a, dbnsfpInput);
    throwIfAborted(a);
  }
  return { gbDetailed, gbErr, dbRes };
}

/**
 * Finishes a GeneBe/dbNSFP conversion. Returns the resolved coordinates, or
 * null when neither source produced a single variant (and none was ambiguous).
 */
export function settleConversion(
  a: Attempt,
  outcome: ConversionOutcome,
  resolvedKey: string,
  ambiguityWarning: (candidates: string[]) => string,
): ResolvedCoordContext | null {
  const { enrichmentData, providerStatus } = a.req;
  const { gbDetailed, gbErr, dbRes } = outcome;
  const ambiguous = gbDetailed.ambiguousCandidates?.length
    ? gbDetailed.ambiguousCandidates
    : !resolvedKey && dbRes?.ambiguousCandidates?.length
      ? dbRes.ambiguousCandidates
      : undefined;

  if (!resolvedKey && ambiguous?.length) {
    enrichmentData.ambiguousCandidates = ambiguous;
    enrichmentData.validationWarning = ambiguityWarning(ambiguous);
    providerStatus.genebe = gbErr ? 'error' : 'skipped';
    if (a.step0DbnsfpAttempted && providerStatus.dbnsfp === 'pending') {
      providerStatus.dbnsfp = dbRes?.skipped ? 'skipped' : 'ok';
    }
    publishProgress(a);
    return resolveUnchanged(a.req, null);
  }

  let key = resolvedKey;
  if (dbRes && !dbRes.ambiguousCandidates?.length) {
    applyDbnsfpFields(a, dbRes);
    if (!key && dbRes.hgvsg && !enrichmentData.validationWarning) key = dbRes.hgvsg;
  }
  if (!key) return null;
  enrichmentData.hgvsg = key;
  publishProgress(a);
  return resolveTo(a.req, key);
}
