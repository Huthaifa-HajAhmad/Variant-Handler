/**
 * Variant Handler — Annotation provider tasks
 *
 * Reference-allele check (UCSC), GeneBe, VariantValidator and ProtVar. Each
 * task records its provider status and publishes partial results as soon as
 * it finishes. Cancellation and 429s are re-thrown so the attempt can retry.
 */
import { ParsedVariant } from '../../parser';
import { resolveGeneBeVariant } from '../../genebe';
import { resolveVariantValidator } from '../../variantValidator';
import { resolveProtVar } from '../../protvar';
import { validateRefAllele } from '../ucscSequence';
import { Attempt, directGenomicMatch, hasRealAlleles, isConcreteSnv, publishProgress } from './context';
import { addEnrichmentSource, applyGeneBeVariantFields, applyVariantValidatorTranscript } from './mergers';
import { isAbortError, rethrowIfFatal, runOptionalWith429Retry } from './fetchClient';

/** Task 1: checks user-supplied reference bases against the UCSC genome sequence. */
export async function runRefValidateTask(a: Attempt): Promise<void> {
  const req = a.req;
  const gm = req.initialGenomicMatch;
  if (req.refValidated || !gm || !hasRealAlleles(gm)) return;
  const probe: ParsedVariant = { ...req.parsed, chromosome: gm[1], position: gm[2], ref: gm[4], alt: gm[5] };
  const mismatch = await validateRefAllele(probe, req.build, a.performFetch);
  if (a.isAborted()) return;
  req.refValidated = true;
  if (mismatch) {
    req.refMismatch = mismatch;
    req.refMismatchProbe = probe;
    req.enrichmentData.refMismatch = mismatch;
    publishProgress(a);
  }
}

/** Task 2: GeneBe /v1/variant annotation, ACMG criteria and predictors. */
export async function runGeneBeTask(a: Attempt): Promise<void> {
  const req = a.req;
  const { providerStatus } = req;
  if (providerStatus.genebe === 'ok' || providerStatus.genebe === 'skipped') return;
  const gm = directGenomicMatch(req) ?? (await a.coordReady).genomicMatch;
  if (!hasRealAlleles(gm)) {
    if (providerStatus.genebe !== 'error') providerStatus.genebe = 'skipped';
    publishProgress(a);
    return;
  }
  try {
    const gbRes = await resolveGeneBeVariant(
      gm[1], gm[2], gm[4], gm[5],
      req.build, a.performFetch, req.genebeAuthHeader, req.explicitUserTranscript, req.expectedGeneCodingChange,
    );
    if (a.isAborted()) return;
    if (applyGeneBeVariantFields(req, gbRes)) addEnrichmentSource(req.enrichmentData, 'genebe');
    providerStatus.genebe = 'ok';
  } catch (gbErr: unknown) {
    rethrowIfFatal(gbErr);
    console.warn('[VariantHandler] GeneBe /v1/variant failed:', gbErr);
    providerStatus.genebe = 'error';
  }
  publishProgress(a);
}

function variantValidatorDone(a: Attempt): boolean {
  const status = a.req.providerStatus.variantvalidator;
  return a.step0VvAttempted || status === 'ok' || status === 'skipped';
}

/** Task 3: VariantValidator annotation, skipped when Step 0 already queried it. */
export async function runVariantValidatorTask(a: Attempt): Promise<void> {
  const req = a.req;
  if (variantValidatorDone(a)) {
    await a.coordReady;
    return;
  }
  const gm = directGenomicMatch(req) ?? (await a.coordReady).genomicMatch;
  // Step 0 may have queried VariantValidator while this task waited.
  if (a.isAborted() || variantValidatorDone(a)) return;
  if (!hasRealAlleles(gm)) {
    if (req.providerStatus.variantvalidator !== 'error') req.providerStatus.variantvalidator = 'skipped';
    publishProgress(a);
    return;
  }
  const vvQuery =
    req.explicitUserTranscript && req.parsed.codingChange
      ? `${req.explicitUserTranscript}:${req.parsed.codingChange}`
      : `${gm[1]}-${gm[2]}-${gm[4]}-${gm[5]}`;
  try {
    const vvRes = await resolveVariantValidator(vvQuery, req.build, a.performFetch, req.expectedGeneCodingChange);
    if (a.isAborted()) return;
    let contributed = applyVariantValidatorTranscript(req, vvRes);
    if (vvRes.hgvsg && !req.enrichmentData.hgvsg) {
      req.enrichmentData.hgvsg = vvRes.hgvsg;
      contributed = true;
    }
    if (contributed) addEnrichmentSource(req.enrichmentData, 'variantvalidator');
    req.providerStatus.variantvalidator = 'ok';
  } catch (vvErr: unknown) {
    rethrowIfFatal(vvErr);
    console.warn('[VariantHandler] VariantValidator lookup failed:', vvErr);
    req.providerStatus.variantvalidator = 'error';
  }
  publishProgress(a);
}

/** Task 4: EMBL-EBI ProtVar maps single-base substitutions to the UniProt canonical protein. */
export async function runProtVarTask(a: Attempt): Promise<void> {
  const req = a.req;
  const { providerStatus, enrichmentData: data } = req;
  if (providerStatus.protvar === 'ok' || providerStatus.protvar === 'skipped') return;
  const gm = directGenomicMatch(req) ?? (await a.coordReady).genomicMatch;
  if (!isConcreteSnv(gm)) {
    providerStatus.protvar = 'skipped';
    publishProgress(a);
    return;
  }
  try {
    const pvRes = await runOptionalWith429Retry(
      () => resolveProtVar(gm[1], gm[2], gm[4], gm[5], req.build, a.performFetch),
      a.signal,
    );
    if (a.isAborted()) return;
    let contributed = false;
    if (pvRes.uniprotAccession && !data.uniprotAccession) {
      data.uniprotAccession = pvRes.uniprotAccession;
      contributed = true;
    }
    if (pvRes.geneSymbol && !data.geneSymbol) {
      data.geneSymbol = pvRes.geneSymbol;
      contributed = true;
    }
    if (pvRes.proteinChange && req.transcriptState.transcriptGroupRank === 0 && !req.userHasProtein && !data.proteinChange) {
      data.proteinChange = pvRes.proteinChange;
      data.proteinNote = pvRes.uniprotAccession ? `UniProt ${pvRes.uniprotAccession} isoform` : 'UniProt canonical isoform';
      contributed = true;
    }
    if (contributed) addEnrichmentSource(data, 'protvar');
    providerStatus.protvar = 'ok';
  } catch (pvErr: unknown) {
    if (isAbortError(pvErr)) throw pvErr;
    console.warn('[VariantHandler] ProtVar lookup failed:', pvErr);
    providerStatus.protvar = 'error';
  }
  publishProgress(a);
}
