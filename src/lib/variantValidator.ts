/**
 * Variant Handler — VariantValidator REST API Client
 *
 * Validates RefSeq transcript HGVS (NM_/NR_/NP_) and genomic variants on both
 * GRCh38 and GRCh37, returning canonical forward-strand VCF coordinates,
 * MANE Select transcripts, protein consequences, and out-of-bounds diagnostics.
 */

import { GenomeBuild } from './parser';
import { PerformFetch, TranscriptLabel } from './enrichment/types';

export interface VariantValidatorResult {
  hgvsg?: string;
  chr?: string;
  pos?: string;
  ref?: string;
  alt?: string;
  geneSymbol?: string;
  transcript?: string;
  transcriptLabel?: TranscriptLabel;
  codingChange?: string;
  proteinChange?: string;
  validationWarning?: string;
}

const VV_BASE = 'https://rest.variantvalidator.org/VariantValidator/variantvalidator';

function unwrapProteinParens(hgvsp: string): string {
  // Converts "p.(Ser1401Gly)" -> "p.Ser1401Gly" while preserving inner parens only if needed
  return hgvsp.replace(/^p\.\(([^)]+)\)$/i, 'p.$1');
}

function buildCanonicalHgvsG(chrom: string, pos: number, ref: string, alt: string): string {
  const cleanChr = chrom.replace(/^chr/i, '');
  if (ref.length > 1) {
    return `chr${cleanChr}:g.${pos}_${pos + ref.length - 1}${ref}>${alt}`;
  }
  return `chr${cleanChr}:g.${pos}${ref}>${alt}`;
}

/** Classifies VariantValidator `annotations` flags along the MANE/Canonical transcript ladder. */
function classifyVvAnnotations(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ann: any,
): { tierScore: number; transcriptLabel?: TranscriptLabel } {
  if (ann && typeof ann === 'object') {
    if (ann.mane_select === true) {
      return { tierScore: 6000, transcriptLabel: 'MANE Select' };
    }
    if (ann.mane_plus_clinical === true) {
      return { tierScore: 5000, transcriptLabel: 'MANE Plus Clinical' };
    }
    if (!('mane_select' in ann) && !('mane_plus_clinical' in ann)) {
      if (ann.db_xref?.select === 'MANE') {
        return { tierScore: 6000, transcriptLabel: 'MANE Select' };
      }
      if (ann.db_xref?.select === 'MANE_Plus_Clinical') {
        return { tierScore: 5000, transcriptLabel: 'MANE Plus Clinical' };
      }
    }
    if (ann.ensembl_select === true) {
      return { tierScore: 4000, transcriptLabel: 'Canonical' };
    }
    if (ann.refseq_select === true) {
      return { tierScore: 4000, transcriptLabel: 'RefSeq Select' };
    }
    if (
      'mane_select' in ann ||
      'mane_plus_clinical' in ann ||
      'refseq_select' in ann ||
      'ensembl_select' in ann
    ) {
      return { tierScore: 1000, transcriptLabel: 'Alternative' };
    }
  }
  return { tierScore: 1000 };
}

/**
 * Parses a VariantValidator `/variantvalidator/{build}/{desc}/mane` payload,
 * ranking transcripts by preferred input match, MANE Select > MANE Plus Clinical > Canonical, and RefSeq priority.
 */
export function parseVariantValidatorResponse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  build: GenomeBuild = 'GRCh38',
  preferredTranscript?: string,
  expectedCodingChange?: string,
): VariantValidatorResult {
  if (!data || typeof data !== 'object' || data.notfound === true) return {};

  const primaryKey = build === 'GRCh37' ? 'grch37' : 'grch38';
  const fallbackKey = build === 'GRCh37' ? 'hg19' : 'hg38';
  const prefClean = preferredTranscript?.trim();
  const prefExact = prefClean && /\.\d+$/.test(prefClean) ? prefClean.toUpperCase() : '';
  const prefBase = prefClean ? prefClean.split('.')[0].toUpperCase() : '';
  const targetCoding = !prefBase && expectedCodingChange?.trim() ? expectedCodingChange.trim().toUpperCase() : '';

  const candidates: Array<{ result: VariantValidatorResult; score: number }> = [];

  for (const [k, val] of Object.entries(data)) {
    if (k === 'flag' || k === 'metadata' || !val || typeof val !== 'object') continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rec = val as any;
    const loci = rec.primary_assembly_loci?.[primaryKey] || rec.primary_assembly_loci?.[fallbackKey];
    const vcf = loci?.vcf;

    const warnings: string[] = Array.isArray(rec.validation_warnings)
      ? rec.validation_warnings.filter((w: unknown): w is string => typeof w === 'string' && w.trim().length > 0)
      : [];

    if (!vcf && !rec.hgvs_transcript_variant && warnings.length === 0) continue;

    const result: VariantValidatorResult = {};

    if (vcf && vcf.chr && vcf.pos && vcf.ref && vcf.alt) {
      const chr = String(vcf.chr).replace(/^chr/i, '');
      const posNum = parseInt(String(vcf.pos), 10);
      const ref = String(vcf.ref).toUpperCase();
      const alt = String(vcf.alt).toUpperCase();
      if (chr && Number.isInteger(posNum) && posNum > 0 && /^[ACGT]+$/i.test(ref) && /^[ACGT]+$/i.test(alt)) {
        result.chr = chr;
        result.pos = String(posNum);
        result.ref = ref;
        result.alt = alt;
        result.hgvsg = buildCanonicalHgvsG(chr, posNum, ref, alt);
      }
    }

    if (typeof rec.gene_symbol === 'string' && rec.gene_symbol) {
      result.geneSymbol = rec.gene_symbol;
    }

    if (typeof rec.hgvs_transcript_variant === 'string' && rec.hgvs_transcript_variant.includes(':')) {
      const colonIdx = rec.hgvs_transcript_variant.indexOf(':');
      const tx = rec.hgvs_transcript_variant.slice(0, colonIdx).trim();
      const chg = rec.hgvs_transcript_variant.slice(colonIdx + 1).trim();
      if (tx) result.transcript = tx;
      if (chg) result.codingChange = chg;
    }

    const tlr = rec.hgvs_predicted_protein_consequence?.tlr;
    if (typeof tlr === 'string' && tlr.includes(':')) {
      const pPart = tlr.split(':')[1]?.trim();
      if (pPart && pPart.startsWith('p.') && !pPart.includes('?')) {
        result.proteinChange = unwrapProteinParens(pPart);
      }
    }

    const { tierScore, transcriptLabel } = classifyVvAnnotations(rec.annotations);
    if (transcriptLabel && (result.transcript || result.hgvsg || result.codingChange)) {
      result.transcriptLabel = transcriptLabel;
    }

    if (warnings.length > 0 && !result.hgvsg) {
      result.validationWarning = warnings[0];
    }

    if (result.hgvsg || result.geneSymbol || result.codingChange || result.validationWarning) {
      let score = tierScore;
      const tx = result.transcript ?? '';
      const txUpper = tx.trim().toUpperCase();
      const txBase = txUpper.split('.')[0];
      if (prefExact) {
        if (txUpper === prefExact) score += 10500;
      } else if (prefBase && txBase === prefBase) {
        score += 10000;
      } else if (targetCoding && result.codingChange?.trim().toUpperCase() === targetCoding) {
        score += 8000;
      }
      if (result.hgvsg || result.geneSymbol || result.codingChange) score += 1000;
      if (result.hgvsg) score += 500;
      if (/^NM_/i.test(tx)) score += 300;
      else if (/^ENST/i.test(tx)) score += 180;
      else if (/^NR_/i.test(tx)) score += 150;
      if (result.proteinChange) score += 60;
      if (result.codingChange && /^c\./i.test(result.codingChange)) score += 20;
      candidates.push({ result, score });
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].result;
  }

  // Fallback surface top-level validation_warning_* buckets when present
  for (const [key, val] of Object.entries(data)) {
    if (!/^validation_warning/i.test(key) || !val || typeof val !== 'object') continue;
    const warnList = (val as any).validation_warnings;
    if (Array.isArray(warnList)) {
      const firstWarn = warnList.find(
        (w: unknown): w is string => typeof w === 'string' && w.trim().length > 0,
      );
      if (firstWarn) return { validationWarning: firstWarn };
    }
  }

  return {};
}

/**
 * Validates and maps a RefSeq transcript or genomic variant description using VariantValidator.
 */
export async function resolveVariantValidator(
  variantDesc: string,
  build: GenomeBuild,
  performFetch: PerformFetch,
  expectedCodingChange?: string,
): Promise<VariantValidatorResult> {
  return resolveVariantValidatorDual(variantDesc, build, build, performFetch, expectedCodingChange);
}

/**
 * Queries VariantValidator on `requestBuild` (e.g. GRCh38) and extracts the
 * `targetBuild` (e.g. GRCh37) locus from the dual-assembly response payload.
 */
export async function resolveVariantValidatorDual(
  variantDesc: string,
  requestBuild: GenomeBuild,
  targetBuild: GenomeBuild,
  performFetch: PerformFetch,
  expectedCodingChange?: string,
): Promise<VariantValidatorResult> {
  const clean = variantDesc.trim();
  if (!clean) return {};

  const colonIdx = clean.indexOf(':');
  const preferredTranscript =
    colonIdx > 0 && /^(NM_|NR_|NP_|XM_|XR_|ENST)/i.test(clean)
      ? clean.slice(0, colonIdx).trim()
      : undefined;

  const url = `${VV_BASE}/${requestBuild}/${encodeURIComponent(clean)}/mane?content-type=application%2Fjson`;
  const data = await performFetch(url);
  return parseVariantValidatorResponse(data, targetBuild, preferredTranscript, expectedCodingChange);
}
