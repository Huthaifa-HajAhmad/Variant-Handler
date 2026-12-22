/**
 * Variant Handler — Enrichment pipeline state
 *
 * One lookup ("request") may run up to three times ("attempts") when a
 * provider answers HTTP 429. `RequestState` holds what must survive between
 * attempts: the annotation built so far and each provider's status, so a
 * retry only repeats providers that failed. `Attempt` holds what belongs to a
 * single try: its fetcher, its cancel signal, and Step 0 bookkeeping.
 */
import { ParsedVariant, GenomeBuild, hasRealAllele } from '../../parser';
import { UserProviderConfig, buildGeneBeAuthHeader, loadProviderConfig } from '../providerConfig';
import { EnrichmentData, EnrichmentProvider, PerformFetch, ProviderStatus } from '../types';
import { TranscriptMergeState, createTranscriptMergeState } from '../transcriptLadder';

/**
 * Matches the internal genomic key. Groups: 1 chromosome, 2 start, 3 end,
 * 4 ref allele, 5 alt allele, 6 structural type (del/ins/...), 7 its bases.
 */
export const GENOMIC_KEY_REGEX =
  /^chr(2[0-2]|1[0-9]|[1-9]|X|Y|MT|M):g\.([0-9]+)(?:[_-]([0-9]+))?(?:([ACGTN\-]+)>([ACGTN\-]+)|(delins|del|ins|dup|inv)([ACGTN]*))$/i;
export const REFSEQ_TRANSCRIPT_PREFIX_REGEX = /^(NM_|NR_|NP_|XM_|XR_)/i;
const CONCRETE_DNA_SNV_REGEX = /^[ACGT]$/i;

export type GenomicMatch = RegExpMatchArray;

/** Where Step 0 left the lookup: the key later tasks query and its parsed parts. */
export interface ResolvedCoordContext {
  activeQueryKey: string;
  genomicMatch: GenomicMatch | null;
  resolvedHgvsg?: string;
}

/** Hooks the pipeline uses to report back to the React hook that started it. */
export interface PipelineCallbacks {
  /** True while the hook still wants this request's results. */
  isCurrent(): boolean;
  /** Shows a progress message, if the request is still current. */
  setProgress(message: string): void;
  /** Shows a partial or final annotation, if the request is still current. */
  publish(snapshot: EnrichmentData): void;
  /** Replaces `previous` with `next` if the hook still shows `previous`. */
  replacePublished(previous: EnrichmentData, next: EnrichmentData): void;
}

export interface RequestState {
  queryKey: string;
  rawQueryKey: string;
  parsed: ParsedVariant;
  build: GenomeBuild;
  providerCfg: UserProviderConfig;
  genebeAuthHeader?: string;
  ncbiApiKey?: string;
  initialGenomicMatch: GenomicMatch | null;
  isRsIdInput: boolean;
  /** A transcript the user typed (not one the parser filled in from the gene). */
  explicitUserTranscript?: string;
  expectedGeneCodingChange?: string;
  targetSymbolOrTx?: string;
  needsStructuralUcsc: boolean;
  isRefSeqInput: boolean;
  needsStep0Mapping: boolean;
  enrichmentData: EnrichmentData;
  providerStatus: Record<EnrichmentProvider, ProviderStatus>;
  transcriptState: TranscriptMergeState;
  userHasProtein: boolean;
  hasAuthoritativeClinVar: boolean;
  refValidated: boolean;
  refMismatch?: string;
  refMismatchProbe?: ParsedVariant;
  resolvedCoordCtx: ResolvedCoordContext | null;
  callbacks: PipelineCallbacks;
}

export interface Attempt {
  req: RequestState;
  performFetch: PerformFetch;
  signal: AbortSignal;
  isAborted(): boolean;
  /** Step 0 already queried VariantValidator, so its task must not repeat it. */
  step0VvAttempted: boolean;
  /** Step 0 already queried dbNSFP, so its task must not repeat it. */
  step0DbnsfpAttempted: boolean;
  /** Settles once Step 0 has produced the coordinates other tasks need. */
  coordReady: Promise<ResolvedCoordContext>;
}

export function createRequestState(
  queryKey: string,
  parsed: ParsedVariant,
  build: GenomeBuild,
  callbacks: PipelineCallbacks,
): RequestState {
  const providerCfg = loadProviderConfig();
  const rawQueryKey = queryKey.replace(/@(GRCh38|GRCh37)$/, '');
  const initialGenomicMatch = rawQueryKey.match(GENOMIC_KEY_REGEX);
  const isRsIdInput = /^rs\d+$/i.test(rawQueryKey);
  const explicitUserTranscript = parsed.transcriptBackfilled ? undefined : parsed.transcript;
  const targetSymbolOrTx = explicitUserTranscript || parsed.geneSymbol || parsed.transcript;
  const providerStatus: Record<EnrichmentProvider, ProviderStatus> = {
    genebe: 'pending',
    variantvalidator: 'pending',
    protvar: 'pending',
    dbnsfp: providerCfg.dbnsfpMode === 'off' ? 'skipped' : 'pending',
    clinvar: 'pending',
    gnomadV4: build === 'GRCh38' ? 'pending' : 'skipped',
    allOfUs: build === 'GRCh38' ? 'pending' : 'skipped',
  };

  return {
    queryKey,
    rawQueryKey,
    parsed,
    build,
    providerCfg,
    genebeAuthHeader: buildGeneBeAuthHeader(providerCfg),
    ncbiApiKey: providerCfg.ncbiApiKey || undefined,
    initialGenomicMatch,
    isRsIdInput,
    explicitUserTranscript,
    expectedGeneCodingChange: !explicitUserTranscript && parsed.codingChange ? parsed.codingChange : undefined,
    targetSymbolOrTx,
    needsStructuralUcsc: Boolean(
      initialGenomicMatch?.[6] && !(hasRealAllele(initialGenomicMatch[4]) && hasRealAllele(initialGenomicMatch[5])),
    ),
    isRefSeqInput: Boolean(explicitUserTranscript && REFSEQ_TRANSCRIPT_PREFIX_REGEX.test(explicitUserTranscript)),
    needsStep0Mapping: Boolean(
      !initialGenomicMatch && !isRsIdInput && targetSymbolOrTx && (parsed.codingChange || parsed.proteinChange),
    ),
    // Built up by every provider and kept across 429 retries
    enrichmentData: {
      source: 'none',
      fetchedAt: Date.now(),
      ...(parsed.rsId ? { rsId: parsed.rsId } : {}),
      ...(parsed.codingChange ? { codingChange: parsed.codingChange } : {}),
      ...(explicitUserTranscript ? { transcript: explicitUserTranscript } : {}),
      ...(parsed.proteinChange ? { proteinChange: parsed.proteinChange } : {}),
      ...(parsed.geneSymbol ? { geneSymbol: parsed.geneSymbol } : {}),
      ...(initialGenomicMatch ? { hgvsg: rawQueryKey } : {}),
      providerStatus,
    },
    providerStatus,
    transcriptState: createTranscriptMergeState({
      explicitUserTranscript,
      userCodingChange: parsed.codingChange,
      userHasProtein: Boolean(parsed.proteinChange),
      preserveUserGene: Boolean(parsed.geneSymbol),
    }),
    userHasProtein: Boolean(parsed.proteinChange),
    hasAuthoritativeClinVar: false,
    refValidated: false,
    resolvedCoordCtx: null,
    callbacks,
  };
}

/** A copy safe to hand to React: later pipeline writes cannot change it. */
export function snapshotOf(req: RequestState): EnrichmentData {
  const data = req.enrichmentData;
  return {
    ...data,
    ...(data.sources ? { sources: [...data.sources] } : {}),
    providerStatus: { ...req.providerStatus },
  };
}

/** Shows the annotation built so far, unless this attempt was cancelled. */
export function publishProgress(a: Attempt): void {
  if (!a.isAborted() && a.req.callbacks.isCurrent()) {
    a.req.callbacks.publish(snapshotOf(a.req));
  }
}

/** Records a resolved genomic key as the coordinates later tasks query. */
export function resolveTo(req: RequestState, hgvsg: string): ResolvedCoordContext {
  req.resolvedCoordCtx = { activeQueryKey: hgvsg, genomicMatch: hgvsg.match(GENOMIC_KEY_REGEX), resolvedHgvsg: hgvsg };
  return req.resolvedCoordCtx;
}

/** Records that Step 0 found no better coordinates than the input gave. */
export function resolveUnchanged(req: RequestState, genomicMatch: GenomicMatch | null): ResolvedCoordContext {
  req.resolvedCoordCtx = { activeQueryKey: req.rawQueryKey, genomicMatch };
  return req.resolvedCoordCtx;
}

/**
 * The input's own coordinates when they are concrete enough to use without
 * waiting for Step 0. Tasks write `directGenomicMatch(req) ?? (await
 * a.coordReady).genomicMatch` so they only wait when they have to.
 */
export function directGenomicMatch(req: RequestState): GenomicMatch | null {
  return req.initialGenomicMatch && !req.needsStructuralUcsc ? req.initialGenomicMatch : null;
}

export function hasRealAlleles(gm: GenomicMatch | null): gm is GenomicMatch {
  return !!gm && hasRealAllele(gm[4]) && hasRealAllele(gm[5]);
}

/** A single-base substitution with concrete bases (what gnomAD, CADD and ProtVar can look up). */
export function isConcreteSnv(gm: GenomicMatch | null): gm is GenomicMatch {
  return hasRealAlleles(gm) && CONCRETE_DNA_SNV_REGEX.test(gm[4]) && CONCRETE_DNA_SNV_REGEX.test(gm[5]);
}

export function setProgressIfCurrent(req: RequestState, message: string): void {
  if (req.callbacks.isCurrent()) req.callbacks.setProgress(message);
}
