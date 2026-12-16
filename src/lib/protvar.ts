/**
 * Variant Handler — EMBL-EBI ProtVar REST API Client
 *
 * Maps GRCh38 / GRCh37 single-nucleotide variants onto canonical UniProt protein
 * accessions and amino-acid consequences via `ebi.ac.uk/ProtVar/api/mapping`.
 */

import { GenomeBuild } from './parser';
import { PerformFetch } from './enrichment/types';

export interface ProtVarResult {
  geneSymbol?: string;
  uniprotAccession?: string;
  proteinChange?: string;
}

const PROTVAR_MAPPING_URL = 'https://www.ebi.ac.uk/ProtVar/api/mapping';

export interface ProtVarParseOptions {
  expectedChrom?: string;
  expectedPos?: number;
  expectedRef?: string;
  expectedAlt?: string;
  build?: GenomeBuild;
}

/** Parses a ProtVar `/api/mapping` JSON response. */
export function parseProtVarResponse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  opts?: ProtVarParseOptions,
): ProtVarResult {
  const inputRec = data?.content?.inputs?.[0];
  const derivedList: any[] = Array.isArray(inputRec?.derivedGenomicVariants)
    ? inputRec.derivedGenomicVariants
    : [];

  let derived = derivedList[0];
  if (derivedList.length > 1 && opts?.expectedPos !== undefined) {
    const matchedDerived = derivedList.find((d) => {
      if (!d || typeof d !== 'object') return false;
      const dPos = typeof d.position === 'number' ? d.position : typeof d.pos === 'number' ? d.pos : undefined;
      const dChr =
        typeof d.chromosome === 'string'
          ? d.chromosome.replace(/^chr/i, '').toUpperCase()
          : typeof d.chr === 'string'
          ? d.chr.replace(/^chr/i, '').toUpperCase()
          : undefined;
      const dAlt = typeof d.variantAllele === 'string' ? d.variantAllele.toUpperCase() : typeof d.alt === 'string' ? d.alt.toUpperCase() : undefined;
      if (dPos !== undefined && dPos !== opts.expectedPos) return false;
      if (dChr && opts.expectedChrom && dChr !== (opts.expectedChrom === 'MT' ? 'M' : opts.expectedChrom)) return false;
      if (dAlt && opts.expectedAlt && dAlt !== opts.expectedAlt) return false;
      return dPos !== undefined || dChr !== undefined || dAlt !== undefined;
    });
    if (matchedDerived) derived = matchedDerived;
  }

  const genes: any[] = Array.isArray(derived?.genes) ? derived.genes : [];
  const gene =
    genes.find(
      (g) =>
        g &&
        typeof g === 'object' &&
        Array.isArray(g.isoforms) &&
        g.isoforms.some((iso: any) => iso?.canonical === true && typeof iso?.isoformPosition === 'number'),
    ) || genes[0];
  if (!gene || typeof gene !== 'object') return {};

  const geneSymbol =
    typeof gene.geneName === 'string' && gene.geneName ? gene.geneName : undefined;
  const isoforms: any[] = Array.isArray(gene.isoforms) ? gene.isoforms : [];
  const isoform = isoforms.find((iso) => iso?.canonical === true) || isoforms[0];

  const uniprotAccession =
    (typeof isoform?.canonicalAccession === 'string' && isoform.canonicalAccession) ||
    (typeof isoform?.accession === 'string' && isoform.accession) ||
    undefined;

  let proteinChange: string | undefined;
  if (
    typeof isoform?.refAA === 'string' &&
    typeof isoform?.variantAA === 'string' &&
    typeof isoform?.isoformPosition === 'number' &&
    isoform.refAA &&
    isoform.variantAA
  ) {
    proteinChange = `p.${isoform.refAA}${isoform.isoformPosition}${isoform.variantAA}`;
  }

  return {
    ...(geneSymbol ? { geneSymbol } : {}),
    ...(uniprotAccession ? { uniprotAccession } : {}),
    ...(proteinChange ? { proteinChange } : {}),
  };
}

/**
 * Resolves UniProt protein context via EMBL-EBI ProtVar for concrete 1-bp SNVs.
 */
export async function resolveProtVar(
  chrom: string,
  pos: string | number,
  ref: string,
  alt: string,
  build: GenomeBuild,
  performFetch: PerformFetch,
): Promise<ProtVarResult> {
  const cleanChr = chrom.trim().replace(/^chr/i, '').toUpperCase();
  const normChr = cleanChr === 'MT' ? 'M' : cleanChr;
  const cleanRef = ref.trim().toUpperCase();
  const cleanAlt = alt.trim().toUpperCase();
  const posStr = String(pos).trim();

  if (
    !normChr ||
    !/^\d+$/.test(posStr) ||
    cleanRef.length !== 1 ||
    cleanAlt.length !== 1 ||
    !/^[ACGT]$/.test(cleanRef) ||
    !/^[ACGT]$/.test(cleanAlt) ||
    cleanRef === cleanAlt
  ) {
    return {};
  }

  const queryStr = `${normChr}-${posStr}-${cleanRef}-${cleanAlt}`;
  const url = `${PROTVAR_MAPPING_URL}?q=${encodeURIComponent(queryStr)}&assembly=${build}`;
  const data = await performFetch(url);
  return parseProtVarResponse(data, {
    expectedChrom: normChr,
    expectedPos: Number(posStr),
    expectedRef: cleanRef,
    expectedAlt: cleanAlt,
    build,
  });
}
