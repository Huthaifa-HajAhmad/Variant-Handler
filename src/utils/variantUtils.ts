import { ParsedVariant } from '../lib/parser';
import { lookupGeneSymbol } from '../lib/geneSymbols';

/** Max characters of a live-resolved allele/sequence shown inline before truncating. */
export const MAX_SEQ_DISPLAY = 80;

/**
 * Large indels resolve their full deleted/inserted sequence via the UCSC
 * Sequence API (thousands of bases). Rendering that inline destroys the
 * layout, so only a preview is shown — copy actions still use the full value.
 */
export function truncateSequence(value: string): string {
  if (value.length <= MAX_SEQ_DISPLAY) return value;
  return `${value.slice(0, MAX_SEQ_DISPLAY)}… (+${value.length - MAX_SEQ_DISPLAY} bp)`;
}

/**
 * Resolves the best available gene label for a variant input + parse result.
 *
 * Priority:
 *   1. Transcript accession → gene symbol via TRANSCRIPT_TO_GENE lookup
 *   2. Transcript accession itself (stripping version suffix) when not in table
 *   3. Chromosome label (chr7) when only genomic coordinates are available
 *   4. Generic fallback 'GENE'
 */
export function inferGeneLabel(input: string, parsed: ParsedVariant): string {
  if (parsed.geneSymbol) return parsed.geneSymbol;
  if (parsed.transcript) {
    const accession = input.split(':')[0] || parsed.transcript;
    return lookupGeneSymbol(accession) ?? accession;
  }
  if (parsed.rsId) return 'dbSNP';
  if (parsed.chromosome) return `chr${parsed.chromosome}`;
  return 'GENE';
}

const PSEUDO_GENE_TRANSCRIPT_OR_LOCUS_REGEX = /^(?:chr(?:[0-9]{1,2}|X|Y|MT?)|(?:NM|NR|NC|NG|XM|XR)_\d+(?:\.\d+)?|ENST\d+(?:\.\d+)?)$/i;

function isPseudoGeneLabel(label?: string): boolean {
  const clean = label?.trim();
  if (!clean) return true;
  if (clean === 'GENE' || clean === 'dbSNP') return true;
  return PSEUDO_GENE_TRANSCRIPT_OR_LOCUS_REGEX.test(clean);
}

/**
 * Resolves a real HGNC gene symbol for portal autofill actions (ClinVar, dbSNP,
 * OncoKB, MobiDetails, etc.). Unlike `inferGeneLabel`, this never synthesizes
 * display/queue fallback labels such as `"chr19"`, `"dbSNP"`, or `"GENE"`.
 */
export function resolveActualGeneSymbol(
  parsed: ParsedVariant,
  enrichment?: { geneSymbol?: string; transcript?: string } | null,
): string | undefined {
  const enrichedGene = enrichment?.geneSymbol?.trim();
  if (enrichedGene && !isPseudoGeneLabel(enrichedGene)) return enrichedGene;

  const parsedGene = parsed.geneSymbol?.trim();
  if (parsedGene && !isPseudoGeneLabel(parsedGene)) return parsedGene;

  if (enrichment?.transcript) {
    const mapped = lookupGeneSymbol(enrichment.transcript.trim());
    if (mapped && !isPseudoGeneLabel(mapped)) return mapped;
  }

  if (parsed.transcript) {
    const mapped = lookupGeneSymbol(parsed.transcript.trim());
    if (mapped && !isPseudoGeneLabel(mapped)) return mapped;
  }

  return undefined;
}

export interface MobiDetailsPayloadResult {
  value: string;
  isVersionedRefSeq: boolean;
  isFallbackGene: boolean;
}

/**
 * Normalises payload formatting for MobiDetails:
 * Strictly prefers versioned RefSeq (`NM_015506.3:c.364C>A`).
 * If versioned RefSeq is missing or unversioned, falls back to clean gene symbol.
 */
export function formatMobiDetailsPayload(
  transcript?: string,
  codingChange?: string,
  geneSymbol?: string,
  raw?: string,
): MobiDetailsPayloadResult {
  const hasVersionedRefSeq = !!(transcript && /^NM_\d+\.\d+/i.test(transcript) && codingChange);
  if (hasVersionedRefSeq) {
    return {
      value: `${transcript}:${codingChange}`,
      isVersionedRefSeq: true,
      isFallbackGene: false,
    };
  }
  const cleanGene = geneSymbol?.trim();
  if (cleanGene && !isPseudoGeneLabel(cleanGene)) {
    return {
      value: cleanGene,
      isVersionedRefSeq: false,
      isFallbackGene: true,
    };
  }
  return {
    value: raw || '',
    isVersionedRefSeq: false,
    isFallbackGene: false,
  };
}
