import { GenomeBuild } from './parser';
import { PerformFetch } from './enrichment/types';

export interface UcscGnomadResult {
  gnomadV4ExomeAf?: number;
  gnomadV4ExomeAc?: number;
  gnomadV4ExomeAn?: number;
  gnomadV4GenomeAf?: number;
  gnomadV4GenomeAc?: number;
  gnomadV4GenomeAn?: number;
}

/**
 * Resolve gnomAD v4.1 allele frequencies (exomes and genomes) from UCSC Genome Browser track data.
 * Requires an HGVSg string representing the GRCh38 position (e.g., "chr7:g.140753336A>T").
 */
export async function resolveGnomadV4(
  hgvsg: string,
  performFetch: (url: string) => Promise<any>
): Promise<UcscGnomadResult> {
  // Indels (del, ins, dup, delins, inv) in UCSC gnomAD v4 tracks are indexed using VCF-style
  // representation with anchor/padding bases and VCF left-alignment (e.g. ref='AT', alt='A').
  // HGVSg indel expressions lack padding bases and require reference sequence lookup and VCF
  // normalization to reliably match UCSC track items. Therefore, we deliberately return {}
  // for indels to prevent mismatched frequencies or invalid track queries.
  if (/^chr[^:]+:g\.\d+(?:_\d+)?(?:delins|del|ins|dup|inv)/i.test(hgvsg)) {
    return {};
  }

  // Parse HGVSg, e.g. "chr7:g.140753336A>T"
  const match = hgvsg.match(/^chr([^:]+):g\.(\d+)([A-Z]+)>([A-Z]+)$/i);
  if (!match) return {};

  let chrom = match[1];
  if (chrom.toUpperCase() === 'MT') chrom = 'M';
  const pos = parseInt(match[2], 10);
  if (isNaN(pos) || pos < 1) return {};
  const ref = match[3].toUpperCase();
  const alt = match[4].toUpperCase();

  const chrName = `chr${chrom}`;
  // 0-based coordinate is pos - 1. Query a small window to capture potential offsets.
  // Clamp start to 0 to prevent negative coordinates for pos <= 1 which triggers UCSC 400 Bad Request.
  const start = Math.max(0, pos - 2);
  const end = pos + 2;

  const urlExomes = `https://api.genome.ucsc.edu/getData/track?genome=hg38&track=gnomadExomesVariantsV4_1&chrom=${chrName}&start=${start}&end=${end}`;
  const urlGenomes = `https://api.genome.ucsc.edu/getData/track?genome=hg38&track=gnomadGenomesVariantsV4_1&chrom=${chrName}&start=${start}&end=${end}`;

  const result: UcscGnomadResult = {};

  try {
    const [exomesData, genomesData] = await Promise.all([
      performFetch(urlExomes).catch((err) => {
        if (err?.name === 'AbortError' || err?.is429) throw err;
        console.warn('[VariantHandler] UCSC exomes query failed:', err);
        return null;
      }),
      performFetch(urlGenomes).catch((err) => {
        if (err?.name === 'AbortError' || err?.is429) throw err;
        console.warn('[VariantHandler] UCSC genomes query failed:', err);
        return null;
      }),
    ]);

    if (exomesData && Array.isArray(exomesData.gnomadExomesVariantsV4_1)) {
      const items = exomesData.gnomadExomesVariantsV4_1;
      const matched = items.find(
        (item: any) =>
          item.chromStart === pos - 1 &&
          typeof item.ref === 'string' &&
          item.ref.toUpperCase() === ref &&
          typeof item.alt === 'string' &&
          item.alt.toUpperCase() === alt
      );
      if (matched) {
        if (typeof matched.AF === 'string') {
          const val = parseFloat(matched.AF);
          if (!isNaN(val)) result.gnomadV4ExomeAf = val;
        }
        if (typeof matched.AC === 'string') {
          const val = parseInt(matched.AC, 10);
          if (!isNaN(val)) result.gnomadV4ExomeAc = val;
        }
        if (typeof matched.AN === 'string') {
          const val = parseInt(matched.AN, 10);
          if (!isNaN(val)) result.gnomadV4ExomeAn = val;
        }
      }
    }

    if (genomesData && Array.isArray(genomesData.gnomadGenomesVariantsV4_1)) {
      const items = genomesData.gnomadGenomesVariantsV4_1;
      const matched = items.find(
        (item: any) =>
          item.chromStart === pos - 1 &&
          typeof item.ref === 'string' &&
          item.ref.toUpperCase() === ref &&
          typeof item.alt === 'string' &&
          item.alt.toUpperCase() === alt
      );
      if (matched) {
        if (typeof matched.AF === 'string') {
          const val = parseFloat(matched.AF);
          if (!isNaN(val)) result.gnomadV4GenomeAf = val;
        }
        if (typeof matched.AC === 'string') {
          const val = parseInt(matched.AC, 10);
          if (!isNaN(val)) result.gnomadV4GenomeAc = val;
        }
        if (typeof matched.AN === 'string') {
          const val = parseInt(matched.AN, 10);
          if (!isNaN(val)) result.gnomadV4GenomeAn = val;
        }
      }
    }
  } catch (e: any) {
    if (e?.name === 'AbortError' || e?.is429) throw e;
    console.warn('[VariantHandler] resolveGnomadV4 failed:', e);
  }

  return result;
}

/**
 * Resolves CADD v1.7 PHRED scores from UCSC Genome Browser bigWig tracks on both GRCh38 (hg38) and GRCh37 (hg19).
 * Only concrete 1-bp SNVs are supported (`cadd1_7_{A|C|G|T}`).
 */
export async function resolveUcscCadd17(
  chrom: string,
  pos: string | number,
  ref: string,
  alt: string,
  build: GenomeBuild,
  performFetch: PerformFetch,
): Promise<number | undefined> {
  let cleanChrom = chrom.trim().replace(/^chr/i, '');
  if (cleanChrom.toUpperCase() === 'MT') cleanChrom = 'M';
  const posNum = typeof pos === 'number' ? pos : parseInt(String(pos).trim(), 10);
  const cleanRef = ref.trim().toUpperCase();
  const cleanAlt = alt.trim().toUpperCase();

  if (
    !cleanChrom ||
    !Number.isInteger(posNum) ||
    posNum < 1 ||
    cleanRef.length !== 1 ||
    cleanAlt.length !== 1 ||
    !/^[ACGT]$/.test(cleanRef) ||
    !/^[ACGT]$/.test(cleanAlt) ||
    cleanRef === cleanAlt
  ) {
    return undefined;
  }

  const genome = build === 'GRCh37' ? 'hg19' : 'hg38';
  const track = `cadd1_7_${cleanAlt}`;
  const url = `https://api.genome.ucsc.edu/getData/track?genome=${genome};track=${track};chrom=chr${cleanChrom};start=${posNum - 1};end=${posNum}`;

  try {
    const data = await performFetch(url);
    const entries = data?.[track];
    if (Array.isArray(entries) && entries.length > 0) {
      const expectedChromUpper = cleanChrom.toUpperCase();
      const matched = entries.find((entry: any) => {
        if (!entry || typeof entry !== 'object') return false;
        if (entry.chrom !== undefined) {
          const entryChrom = String(entry.chrom).replace(/^chr/i, '').toUpperCase();
          if (entryChrom !== expectedChromUpper) return false;
        }
        if (entry.start !== undefined && entry.start > posNum - 1) return false;
        if (entry.end !== undefined && entry.end < posNum) return false;
        return typeof entry.value === 'number' && Number.isFinite(entry.value);
      });
      if (matched) {
        return matched.value;
      }
    }
  } catch (e: any) {
    if (e?.name === 'AbortError' || e?.is429) throw e;
    console.warn('[VariantHandler] resolveUcscCadd17 failed:', e);
  }

  return undefined;
}
