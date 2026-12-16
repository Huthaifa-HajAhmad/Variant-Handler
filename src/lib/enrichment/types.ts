/**
 * Variant Handler — Enrichment Types
 *
 * Unified interface definitions for live variant enrichment, caching,
 * network responses, and hook parameters.
 */

import { ParsedVariant, GenomeBuild } from '../parser';

export interface FetchRequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  headers?: Record<string, string>;
  /** Bypass background worker allowlist for user-configured custom HTTPS self-hosted endpoints. */
  directFetch?: boolean;
}

export type PerformFetch = (url: string, options?: FetchRequestOptions) => Promise<any>;

export type EnrichmentProvider =
  | 'genebe'
  | 'variantvalidator'
  | 'protvar'
  | 'dbnsfp'
  | 'clinvar'
  | 'gnomadV4'
  | 'allOfUs';

export type EnrichmentSourceProvider =
  | 'genebe'
  | 'variantvalidator'
  | 'protvar'
  | 'dbnsfp'
  | 'clinvar';

export type ProviderStatus = 'pending' | 'ok' | 'skipped' | 'error';

export type TranscriptLabel =
  | 'MANE Select'
  | 'MANE Plus Clinical'
  | 'Canonical'
  | 'RefSeq Select'
  | 'Alternative';

export interface EnrichmentData {
  rsId?: string;
  geneSymbol?: string;
  gnomadAf?: number;      // allele frequency (0–1)
  gnomadAc?: number;      // allele count (v2.1 / v3)
  gnomadAn?: number;      // allele number (v2.1 / v3)
  gnomadVersion?: string; // Dataset label e.g. 'v4.1 Genome', 'v4.1 Exome'
  gnomadV4ExomeAf?: number;
  gnomadV4ExomeAc?: number;
  gnomadV4ExomeAn?: number;
  gnomadV4GenomeAf?: number;
  gnomadV4GenomeAc?: number;
  gnomadV4GenomeAn?: number;
  allOfUsAf?: number;     // All of Us CDR v8 (GRCh38) or dbNSFP 250K (GRCh37)
  allOfUsAc?: number;
  allOfUsAn?: number;
  allOfUsSource?: 'cdr-v8' | 'dbnsfp-250k';
  caddPhred?: number;
  revelScore?: number;
  amScore?: number;
  amPred?: string;
  bayesDelScore?: number;
  bayesDelPred?: string;
  bayesDelModel?: 'noAF' | 'addAF';
  spliceAiScore?: number;
  spliceAiPred?: string;
  acmgClassification?: string;
  acmgCriteria?: string;
  uniprotAccession?: string;
  clinvarSignificance?: string;
  clinvarReview?: string;
  clinvarSource?: 'clinvar' | 'genebe';
  rcvAccession?: string;       // RCV accession from ClinVar direct (R2)
  clinvarVariationId?: string; // ClinVar numeric Variation ID (VCV uid)
  vcvAccession?: string;       // ClinVar VCV accession (e.g. VCV002244506)
  hgvsg?: string;              // HGVSg from API (may backfill coordinates)
  proteinChange?: string;      // HGVSp resolved live
  proteinNote?: string;        // Alternative isoform explanation note
  codingChange?: string;       // HGVSc resolved live
  transcript?: string;         // HGVSc transcript resolved live
  transcriptLabel?: TranscriptLabel; // Clinical transcript designation (MANE Select > MANE Plus Clinical > Canonical > Alternative)
  refMismatch?: string;        // Warning message if reference allele mismatches reference genome
  validationWarning?: string;  // VariantValidator / disambiguation warning message
  ambiguousCandidates?: string[]; // Candidate HGVSg values when an rsID or GENE:p. is multi-allelic
  source: EnrichmentSourceProvider | 'both' | 'none';
  /** Distinct contributing annotation providers in canonical display order. */
  sources?: EnrichmentSourceProvider[];
  fetchedAt: number;           // Unix ms — used for 24 h TTL
  enrichmentComplete?: boolean; // True when all attempted providers finished without error
  providerStatus?: Partial<Record<EnrichmentProvider, ProviderStatus>>;
}

export interface UseVariantEnrichmentResult {
  enrichment: EnrichmentData | null;
  isLoading: boolean;
  progress: string | null;
  error: string | null;
  refetch: () => void;
  lookupInstantly: (targetParsed: ParsedVariant, targetBuild: GenomeBuild) => Promise<EnrichmentData | undefined>;
}

export interface InFlightEntry {
  promise: Promise<EnrichmentData>;
  abortController: AbortController;
  consumers: number;
}
