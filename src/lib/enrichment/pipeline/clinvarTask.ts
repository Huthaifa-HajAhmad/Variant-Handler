/**
 * Variant Handler — Task 8: ClinVar via NCBI E-utilities
 *
 * The first query starts at once with what the input gives (transcript HGVS,
 * genomic key or rsID). If it finds no record, a second query uses the
 * transcript, coordinates or rsID the other providers resolved meanwhile.
 * Exact coordinates and transcripts are preferred over rsIDs.
 */
import { resolveClinVarDirect, ClinVarDirectResult } from '../../clinvarDirect';
import { resolveVariantValidator } from '../../variantValidator';
import { Attempt, RequestState, publishProgress } from './context';
import { addEnrichmentSource } from './mergers';
import { rethrowIfFatal } from './fetchClient';

function initialClinvarQuery(req: RequestState): string {
  const { explicitUserTranscript, parsed } = req;
  if (explicitUserTranscript && (parsed.codingChange || parsed.proteinChange)) {
    return `${explicitUserTranscript}:${parsed.codingChange || parsed.proteinChange}`;
  }
  if (req.initialGenomicMatch && !req.needsStructuralUcsc) return req.rawQueryKey;
  return parsed.rsId || '';
}

function secondaryClinvarQuery(req: RequestState, initialQuery: string): string {
  const { enrichmentData: data, explicitUserTranscript, parsed } = req;
  const hasResolvedTranscript = req.transcriptState.transcriptGroupRank > 0 || Boolean(explicitUserTranscript);
  const hgvsForClinVar =
    hasResolvedTranscript && data.transcript && data.codingChange
      ? `${data.transcript}:${data.codingChange}`
      : explicitUserTranscript && parsed.codingChange
        ? `${explicitUserTranscript}:${parsed.codingChange}`
        : explicitUserTranscript && parsed.proteinChange
          ? `${explicitUserTranscript}:${parsed.proteinChange}`
          : '';
  const cleanHgvsg = (data.hgvsg || '').replace(/@(GRCh38|GRCh37)$/, '');
  return (
    (hgvsForClinVar !== initialQuery ? hgvsForClinVar : '') ||
    (cleanHgvsg !== initialQuery ? cleanHgvsg : '') ||
    (data.rsId && data.rsId !== initialQuery ? data.rsId : '')
  );
}

function queryClinVar(a: Attempt, query: string): Promise<ClinVarDirectResult> {
  const { build, ncbiApiKey } = a.req;
  return resolveClinVarDirect(query, build, { performFetch: a.performFetch, build, throwOnError: true, ncbiApiKey });
}

function applyClinVarResult(req: RequestState, clinvar: ClinVarDirectResult): void {
  const data = req.enrichmentData;
  if (clinvar.clinvarSignificance || clinvar.foundUnclassified) {
    req.hasAuthoritativeClinVar = true;
    // Assign unconditionally so an unclassified live ClinVar record clears stale fallback values
    data.clinvarSignificance = clinvar.clinvarSignificance;
    data.clinvarReview = clinvar.clinvarReview;
    data.clinvarSource = clinvar.clinvarSignificance ? 'clinvar' : undefined;
  }
  if (clinvar.rcvAccession) data.rcvAccession = clinvar.rcvAccession;
  if (clinvar.clinvarVariationId) data.clinvarVariationId = clinvar.clinvarVariationId;
  if (clinvar.vcvAccession) data.vcvAccession = clinvar.vcvAccession;
  if (req.transcriptState.transcriptGroupRank === 0 && !data.ambiguousCandidates?.length) {
    if (clinvar.codingChange && !data.codingChange) data.codingChange = clinvar.codingChange;
    if (clinvar.proteinChange && !data.proteinChange) data.proteinChange = clinvar.proteinChange;
  }
  if (clinvar.rsId && !data.rsId) data.rsId = clinvar.rsId;
}

/** When ClinVar gave c. notation for an input without alleles, map it to coordinates. */
async function liftClinVarCodingChange(a: Attempt, clinvar: ClinVarDirectResult): Promise<void> {
  const req = a.req;
  const data = req.enrichmentData;
  const tx = req.explicitUserTranscript || data.transcript;
  const lacksAlleles = !data.hgvsg || !data.hgvsg.includes('>');
  if (data.ambiguousCandidates?.length || !lacksAlleles || !clinvar.codingChange || !tx) return;
  try {
    const secondRes = await resolveVariantValidator(`${tx}:${clinvar.codingChange}`, req.build, a.performFetch);
    if (secondRes.hgvsg) data.hgvsg = secondRes.hgvsg;
  } catch (secondErr: unknown) {
    rethrowIfFatal(secondErr);
    console.warn('[VariantHandler] Second-pass VariantValidator liftover failed:', secondErr);
  }
}

/** Starts the ClinVar task. `waitFor` are the tasks a second query depends on. */
export function startClinvarTask(a: Attempt, waitFor: () => Promise<void>[]): Promise<void> {
  const req = a.req;
  const { providerStatus } = req;
  if (providerStatus.clinvar === 'ok' || providerStatus.clinvar === 'skipped') return Promise.resolve();

  const initialQuery = initialClinvarQuery(req);
  let initialHadError = false;
  const initialPromise = initialQuery
    ? queryClinVar(a, initialQuery).catch((e: unknown): ClinVarDirectResult => {
        rethrowIfFatal(e);
        initialHadError = true;
        console.warn('[VariantHandler] ClinVar direct resolution skipped:', e);
        return {};
      })
    : null;
  initialPromise?.catch(() => {});

  return (async () => {
    let hadError = false;
    let didQuery = Boolean(initialPromise);
    try {
      let clinvar: ClinVarDirectResult = {};
      if (initialPromise) {
        clinvar = await initialPromise;
        hadError = initialHadError;
      }
      if (a.isAborted()) return;

      if (!clinvar.clinvarSignificance && !clinvar.foundUnclassified) {
        await Promise.allSettled([a.coordReady, ...waitFor()]);
        if (a.isAborted()) return;
        const secondaryQuery = secondaryClinvarQuery(req, initialQuery);
        if (secondaryQuery) {
          didQuery = true;
          try {
            const fallbackRes = await queryClinVar(a, secondaryQuery);
            if (a.isAborted()) return;
            if (fallbackRes.clinvarSignificance || fallbackRes.foundUnclassified || fallbackRes.rsId) {
              hadError = false;
              clinvar = fallbackRes;
            }
          } catch (secErr: unknown) {
            rethrowIfFatal(secErr);
            hadError = true;
            console.warn('[VariantHandler] ClinVar secondary resolution failed:', secErr);
          }
        }
      }

      applyClinVarResult(req, clinvar);
      await liftClinVarCodingChange(a, clinvar);
      if (clinvar.clinvarSignificance || clinvar.rsId) addEnrichmentSource(req.enrichmentData, 'clinvar');
      providerStatus.clinvar = hadError ? 'error' : didQuery ? 'ok' : 'skipped';
    } catch (e: unknown) {
      rethrowIfFatal(e);
      console.warn('[VariantHandler] ClinVar direct resolution skipped:', e);
      providerStatus.clinvar = 'error';
    }
    publishProgress(a);
  })();
}
