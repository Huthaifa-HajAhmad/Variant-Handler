/**
 * Variant Handler — Provider result mergers
 *
 * Each provider returns its own result shape. These functions copy the useful
 * fields into the shared annotation, following the precedence rules: a field
 * already set by a stronger source is not overwritten, and every contributing
 * provider is listed in `sources`.
 */
import { resolveDbnsfp } from '../../dbnsfp';
import { resolveGeneBeVariant } from '../../genebe';
import { VariantValidatorResult } from '../../variantValidator';
import { EnrichmentData, EnrichmentSourceProvider } from '../types';
import { TranscriptCandidate, mergeTranscriptCandidate } from '../transcriptLadder';
import { Attempt, RequestState } from './context';

type DbnsfpResult = Awaited<ReturnType<typeof resolveDbnsfp>>;
type GeneBeVariantResult = Awaited<ReturnType<typeof resolveGeneBeVariant>>;

const CANONICAL_SOURCE_ORDER: readonly EnrichmentSourceProvider[] = [
  'genebe',
  'variantvalidator',
  'protvar',
  'dbnsfp',
  'clinvar',
];

export function addEnrichmentSource(target: EnrichmentData, provider: EnrichmentSourceProvider): void {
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

export function applyTranscriptGroup(req: RequestState, cand: TranscriptCandidate): boolean {
  return mergeTranscriptCandidate(req.enrichmentData, req.transcriptState, cand);
}

/**
 * Merges VariantValidator's gene and transcript fields. Returns true when it
 * added anything. Callers decide whether to list VariantValidator as a source.
 */
export function applyVariantValidatorTranscript(req: RequestState, vv: VariantValidatorResult): boolean {
  let contributed = false;
  if (vv.geneSymbol && !vv.transcript && !req.enrichmentData.geneSymbol) {
    req.enrichmentData.geneSymbol = vv.geneSymbol;
    contributed = true;
  }
  const merged = applyTranscriptGroup(req, {
    sourceRank: 2,
    transcript: vv.transcript,
    codingChange: vv.codingChange,
    proteinChange: vv.proteinChange,
    transcriptLabel: vv.transcriptLabel,
    geneSymbol: vv.geneSymbol,
  });
  return merged || contributed;
}

/** Records a successful VariantValidator lookup made while resolving coordinates. */
export function acceptStep0VariantValidator(req: RequestState, vv: VariantValidatorResult): void {
  req.providerStatus.variantvalidator = 'ok';
  applyVariantValidatorTranscript(req, vv);
  addEnrichmentSource(req.enrichmentData, 'variantvalidator');
}

/** Copies a predictor score and its label; a missing label clears any stale one. */
function applyScored(
  data: EnrichmentData,
  score: number | undefined,
  pred: string | undefined,
  scoreKey: 'amScore' | 'bayesDelScore' | 'spliceAiScore',
  predKey: 'amPred' | 'bayesDelPred' | 'spliceAiPred',
  onlyIfUnset: boolean,
): boolean {
  if (score !== undefined && (!onlyIfUnset || data[scoreKey] === undefined)) {
    data[scoreKey] = score;
    if (pred) data[predKey] = pred;
    else delete data[predKey];
    return true;
  }
  if (score === undefined && data[scoreKey] === undefined && pred && !data[predKey]) {
    data[predKey] = pred;
    return onlyIfUnset;
  }
  return false;
}

function applyFirstValue<K extends keyof EnrichmentData>(data: EnrichmentData, key: K, value: EnrichmentData[K] | undefined): boolean {
  if (value === undefined || value === null || value === '' || data[key] !== undefined && data[key] !== '') return false;
  data[key] = value;
  return true;
}

export function applyDbnsfpFields(a: Attempt, dbRes: DbnsfpResult): void {
  const { enrichmentData: data, providerStatus, build } = a.req;
  if (dbRes.skipped) {
    providerStatus.dbnsfp = 'skipped';
    return;
  }
  let contributed = false;
  contributed = applyFirstValue(data, 'rsId', dbRes.rsId) || contributed;
  contributed = applyFirstValue(data, 'geneSymbol', dbRes.geneSymbol) || contributed;
  contributed = applyFirstValue(data, 'uniprotAccession', dbRes.uniprotAccession) || contributed;
  contributed = applyFirstValue(data, 'hgvsg', dbRes.hgvsg) || contributed;
  contributed = applyFirstValue(data, 'revelScore', dbRes.revelScore) || contributed;
  contributed = applyScored(data, dbRes.amScore, dbRes.amPred, 'amScore', 'amPred', true) || contributed;
  if (dbRes.bayesDelScore !== undefined && data.bayesDelScore === undefined) {
    data.bayesDelModel = dbRes.bayesDelModel ?? 'noAF';
  }
  contributed = applyScored(data, dbRes.bayesDelScore, dbRes.bayesDelPred, 'bayesDelScore', 'bayesDelPred', true) || contributed;
  applyFirstValue(data, 'clinvarVariationId', dbRes.clinvarVariationId);
  if (build === 'GRCh37' && dbRes.allOfUsAf !== undefined && data.allOfUsAf === undefined) {
    data.allOfUsAf = dbRes.allOfUsAf;
    if (dbRes.allOfUsAc !== undefined) data.allOfUsAc = dbRes.allOfUsAc;
    if (dbRes.allOfUsAn !== undefined) data.allOfUsAn = dbRes.allOfUsAn;
    data.allOfUsSource = 'dbnsfp-250k';
    contributed = true;
  }
  if (contributed) addEnrichmentSource(data, 'dbnsfp');
  providerStatus.dbnsfp = 'ok';
}

/** Merges a GeneBe /v1/variant annotation. Returns true when it added anything. */
export function applyGeneBeVariantFields(req: RequestState, gbRes: GeneBeVariantResult): boolean {
  const data = req.enrichmentData;
  let contributed = applyFirstValue(data, 'rsId', gbRes.rsId);
  if (gbRes.geneSymbol && !gbRes.transcript && !data.geneSymbol) {
    data.geneSymbol = gbRes.geneSymbol;
    contributed = true;
  }
  const transcriptMerged = applyTranscriptGroup(req, {
    sourceRank: 1,
    transcript: gbRes.transcript,
    codingChange: gbRes.codingChange,
    proteinChange: gbRes.proteinChange,
    transcriptLabel: gbRes.transcriptLabel,
    geneSymbol: gbRes.geneSymbol,
  });
  contributed = transcriptMerged || contributed;
  if (gbRes.gnomadAf !== undefined) {
    data.gnomadAf = gbRes.gnomadAf;
    if (gbRes.gnomadAc !== undefined) data.gnomadAc = gbRes.gnomadAc;
    if (gbRes.gnomadAn !== undefined) data.gnomadAn = gbRes.gnomadAn;
    if (gbRes.gnomadVersion) data.gnomadVersion = gbRes.gnomadVersion;
    contributed = true;
  }
  if (gbRes.revelScore !== undefined) {
    data.revelScore = gbRes.revelScore;
    contributed = true;
  }
  if (gbRes.bayesDelScore !== undefined) data.bayesDelModel = gbRes.bayesDelModel ?? 'noAF';
  contributed = applyScored(data, gbRes.amScore, gbRes.amPred, 'amScore', 'amPred', false) || contributed;
  contributed = applyScored(data, gbRes.bayesDelScore, gbRes.bayesDelPred, 'bayesDelScore', 'bayesDelPred', false) || contributed;
  contributed = applyScored(data, gbRes.spliceAiScore, gbRes.spliceAiPred, 'spliceAiScore', 'spliceAiPred', false) || contributed;
  if (gbRes.acmgClassification) {
    data.acmgClassification = gbRes.acmgClassification;
    contributed = true;
  }
  if (gbRes.acmgCriteria) data.acmgCriteria = gbRes.acmgCriteria;
  if (!req.hasAuthoritativeClinVar && gbRes.clinvarSignificance) {
    data.clinvarSignificance = gbRes.clinvarSignificance;
    data.clinvarSource = 'genebe';
    if (gbRes.clinvarReview) data.clinvarReview = gbRes.clinvarReview;
    contributed = true;
  }
  return contributed;
}
