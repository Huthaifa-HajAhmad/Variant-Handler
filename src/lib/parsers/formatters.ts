/**
 * Variant Handler — Parser Formatters & Helpers
 *
 * Normalization utilities, range end calculators, and variant string format transformers.
 */

import { ParsedVariant } from './types';
import { hasRealAllele } from '../platforms';

export function cleanChrom(chrom: string): string {
  let c = chrom.toUpperCase().trim();
  if (c.startsWith('CHR')) c = c.substring(3);
  if (c.startsWith('NC_0000')) {
    const parsedCr = parseInt(c.substring(7, 9), 10);
    if (!isNaN(parsedCr) && parsedCr >= 1 && parsedCr <= 24) {
      return parsedCr === 23 ? 'X' : parsedCr === 24 ? 'Y' : String(parsedCr);
    }
  }
  if (c.startsWith('NC_012920')) {
    return 'MT';
  }
  return c;
}

/**
 * Builds the pipeline's internal genomic key from VCF-style alleles, for
 * example "chr13:g.32340300_32340301GT>G". It keeps both alleles so later
 * steps can read chromosome, position, ref and alt back out of it. It is not
 * strict HGVS for indels: use `formatGenomicKeyAsHgvs` before showing it to a
 * person or sending it to a site that expects HGVS.
 */
export function buildGenomicKey(chrom: string, pos: number, ref: string, alt: string): string {
  const cleanChr = chrom.replace(/^chr/i, '');
  if (ref.length > 1) {
    return `chr${cleanChr}:g.${pos}_${pos + ref.length - 1}${ref}>${alt}`;
  }
  return `chr${cleanChr}:g.${pos}${ref}>${alt}`;
}

function hgvsRange(start: number, end: number): string {
  return start === end ? String(start) : `${start}_${end}`;
}

/**
 * Converts VCF-style alleles to HGVS genomic nomenclature ("chr7:g.101del").
 *
 * Bases shared at the start of both alleles (the VCF "anchor") and at the end
 * are trimmed first. What remains is a substitution (one base each), a
 * deletion, an insertion, a duplication (inserted bases equal the trimmed
 * bases just before them) or a deletion-insertion ("delins").
 *
 * Limitation: HGVS places a change inside a repeat at its right-most (3')
 * position. That needs the reference sequence, which is not available here,
 * so a change inside a longer repeat keeps the position VCF gives it.
 */
export function toHgvsGenomic(chrom: string, pos: number, ref: string, alt: string): string {
  let r = ref.toUpperCase();
  let a = alt.toUpperCase();
  let start = pos;
  let anchor = '';
  while (r && a && r[0] === a[0]) {
    anchor += r[0];
    r = r.slice(1);
    a = a.slice(1);
    start++;
  }
  while (r && a && r[r.length - 1] === a[a.length - 1]) {
    r = r.slice(0, -1);
    a = a.slice(0, -1);
  }
  const end = start + r.length - 1;
  let change: string;
  if (r.length === 1 && a.length === 1) change = `${start}${r}>${a}`;
  else if (!r && !a) change = `${hgvsRange(pos, pos + ref.length - 1)}=`;
  else if (!a) change = `${hgvsRange(start, end)}del`;
  else if (r) change = `${hgvsRange(start, end)}delins${a}`;
  else if (anchor.endsWith(a)) change = `${hgvsRange(start - a.length, start - 1)}dup`;
  // An insertion needs a base on each side; before base 1 there is none.
  else if (start === 1) change = `${hgvsRange(pos, pos + ref.length - 1)}delins${alt.toUpperCase()}`;
  else change = `${start - 1}_${start}ins${a}`;
  return `${chrom}:g.${change}`;
}

const GENOMIC_KEY_ALLELES_REGEX = /^(chr[^:]+):g\.(\d+)(?:_\d+)?([ACGT]+)>([ACGT]+)$/i;

/**
 * Turns an internal genomic key into HGVS for display, copying and export.
 * Keys that are not in VCF-allele form (already HGVS, NC_ accessions,
 * structural shorthand) are returned unchanged.
 */
export function formatGenomicKeyAsHgvs(key: string): string {
  const m = key.match(GENOMIC_KEY_ALLELES_REGEX);
  if (!m) return key;
  return toHgvsGenomic(m[1], parseInt(m[2], 10), m[3], m[4]);
}

/**
 * Computes the end genomic position of a variant for range-based URLs.
 */
export function computeEndPos(pos: string, ref: string, alt: string): string {
  const start = parseInt(pos, 10);
  if (isNaN(start)) return pos;
  return String(start + Math.max(ref.length, alt.length) - 1);
}

export function getFormattedVariant(
  parsed: ParsedVariant,
  format: string,
  targetHostname?: string,
): string {
  if (!parsed.isValid) return parsed.raw;

  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';

  // Strip a trailing report annotation (e.g. "(VAF 32%)") so formatted
  // notations never leak annotation text into URLs.
  const rawBase = parsed.annotationText
    ? parsed.raw.replace(/\s*\([^()]*\)\s*$/, '').trim()
    : parsed.raw;

  const cleanRaw = rawBase
    .replace(/\s*[\(\[][A-Za-z0-9]+[\)\]]\s*/g, '')
    .trim()
    .replace(/^(?:Chr|CHR)/, 'chr')
    .replace(/([0-9]+)-([0-9]+)(del|ins|dup|inv|delins)/i, '$1_$2$3');
  switch (format) {
    case 'dash':
      if (chrom && pos && hasRealAllele(ref) && hasRealAllele(alt)) {
        return `${chrom}-${pos}-${ref}-${alt}`;
      }
      if (parsed.transcript && parsed.codingChange) {
        return `${parsed.transcript}:${parsed.codingChange}`;
      }
      return cleanRaw;
    case 'hgvs_g':
      if (chrom && pos && hasRealAllele(ref) && hasRealAllele(alt)) {
        return `chr${chrom}:g.${pos}${ref}>${alt}`;
      }
      if (parsed.transcript && parsed.codingChange) {
        return `${parsed.transcript}:${parsed.codingChange}`;
      }
      return cleanRaw;
    case 'hgvs_c':
      return parsed.transcript && parsed.codingChange
        ? `${parsed.transcript}:${parsed.codingChange}`
        : cleanRaw;
    case 'coordinate': {
      if (!chrom || !pos) return cleanRaw;
      const start = parseInt(pos, 10);
      let end = pos;
      if (parsed.endPosition) {
        end = parsed.endPosition;
      } else {
        const span = ref && alt ? Math.max(ref.length, alt.length) - 1 : 0;
        end = isNaN(start) ? pos : String(start + span);
      }
      return `chr${chrom}:${pos}-${end}`;
    }
    case 'custom': {
      if (chrom && pos && ref && alt) {
        const effectiveHost =
          targetHostname ?? (typeof window !== 'undefined' ? window.location.hostname : '');
        if (effectiveHost.includes('ncbi.nlm.nih.gov')) {
          const normChrom = chrom === 'M' ? 'MT' : chrom;
          return `${normChrom}-${pos}-${ref}-${alt}`;
        }
        return `chr${chrom}:g.${pos}${ref}>${alt}`;
      }
      if (parsed.transcript && parsed.codingChange) {
        return `${parsed.transcript}:${parsed.codingChange}`;
      }
      if (chrom && pos) {
        const start = parseInt(pos, 10);
        const endPos = parsed.endPosition ? parseInt(parsed.endPosition, 10) : NaN;
        const end = !isNaN(start) && !isNaN(endPos) && endPos > start ? String(endPos) : pos;
        return `chr${chrom}:${pos}-${end}`;
      }
      return cleanRaw;
    }
    default:
      return cleanRaw;
  }
}
