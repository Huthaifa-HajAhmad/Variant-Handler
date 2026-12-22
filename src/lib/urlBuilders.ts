import { ParsedVariant, computeEndPos, getFormattedVariant } from './parser';
import { toHgvsGenomic } from './parsers/formatters';
import { PlatformAdapter, getMissingDataReason, hasRealAllele, isConcreteBase, mergeResolvedGenomic } from './platforms';
import { GenomeBuild, DEFAULT_BUILD, ucscDb, gnomadDataset, spliceAiAssembly, franklinHg, hgBuild } from '../utils/genomeBuild';
import { normaliseAlleles } from '../utils/normalize';
import { lookupGeneSymbol } from './geneSymbols';
import { formatOneLetterProtein } from './aminoAcids';

export type BuilderEnrichmentContext = {
  geneSymbol?: string;
  rsId?: string;
  hgvsg?: string;
  proteinChange?: string;
  codingChange?: string;
  transcript?: string;
  clinvarVariationId?: string;
  vcvAccession?: string;
} | null;

export type PlatformUrlBuilder = (
  parsed: ParsedVariant,
  adapter: PlatformAdapter,
  build: GenomeBuild,
  enrichment?: BuilderEnrichmentContext,
) => string | null;

const REFSEQ_NC_BY_BUILD: Record<GenomeBuild, Record<string, string>> = {
  GRCh38: {
    '1': 'NC_000001.11', '2': 'NC_000002.12', '3': 'NC_000003.12', '4': 'NC_000004.12',
    '5': 'NC_000005.10', '6': 'NC_000006.12', '7': 'NC_000007.14', '8': 'NC_000008.11',
    '9': 'NC_000009.12', '10': 'NC_000010.11', '11': 'NC_000011.10', '12': 'NC_000012.12',
    '13': 'NC_000013.11', '14': 'NC_000014.9', '15': 'NC_000015.10', '16': 'NC_000016.10',
    '17': 'NC_000017.11', '18': 'NC_000018.10', '19': 'NC_000019.10', '20': 'NC_000020.11',
    '21': 'NC_000021.9', '22': 'NC_000022.11', 'X': 'NC_000023.11', 'Y': 'NC_000024.10',
    'MT': 'NC_012920.1',
  },
  GRCh37: {
    '1': 'NC_000001.10', '2': 'NC_000002.11', '3': 'NC_000003.11', '4': 'NC_000004.11',
    '5': 'NC_000005.9', '6': 'NC_000006.11', '7': 'NC_000007.13', '8': 'NC_000008.10',
    '9': 'NC_000009.11', '10': 'NC_000010.10', '11': 'NC_000011.9', '12': 'NC_000012.11',
    '13': 'NC_000013.10', '14': 'NC_000014.8', '15': 'NC_000015.9', '16': 'NC_000016.9',
    '17': 'NC_000017.10', '18': 'NC_000018.9', '19': 'NC_000019.9', '20': 'NC_000020.10',
    '21': 'NC_000021.8', '22': 'NC_000022.10', 'X': 'NC_000023.10', 'Y': 'NC_000024.9',
    'MT': 'NC_012920.1',
  },
};

/**
 * Converts genomic SNV/MNV coordinates and alleles to NCBI RefSeq `NC_` HGVSg
 * (e.g. `NC_000019.10:g.14151082T>C`) for assembly-exact ClinVar Entrez search.
 */
export function toRefSeqGenomicHgvs(
  chrom: string,
  pos: string,
  ref: string,
  alt: string,
  build: GenomeBuild,
): string | null {
  const normChr = chrom.trim().replace(/^chr/i, '').toUpperCase();
  const key = normChr === 'M' ? 'MT' : normChr;
  const acc = REFSEQ_NC_BY_BUILD[build]?.[key];
  if (!acc || !/^\d+$/.test(pos)) return null;
  const uRef = ref.toUpperCase();
  const uAlt = alt.toUpperCase();
  if (!isConcreteBase(uRef) || !isConcreteBase(uAlt)) return null;
  if (uRef.length === 1 && uAlt.length === 1) {
    return `${acc}:g.${pos}${uRef}>${uAlt}`;
  }
  if (uRef.length === uAlt.length && uRef.length > 1) {
    const end = Number(pos) + uRef.length - 1;
    return `${acc}:g.${pos}_${end}delins${uAlt}`;
  }
  return null;
}

export const gnomadBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const dataset = gnomadDataset(build);
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(pos, ref, alt);

  if (chrom && pos && hasRealAllele(ref) && hasRealAllele(alt)) {
    return `https://gnomad.broadinstitute.org/variant/${chrom}-${nPos}-${nRef}-${nAlt}?dataset=${dataset}`;
  }
  if (gene) {
    return `https://gnomad.broadinstitute.org/gene/${encodeURIComponent(gene)}?dataset=${dataset}`;
  }
  return `https://gnomad.broadinstitute.org/search?q=${encodeURIComponent(parsed.raw)}&dataset=${dataset}`;
};

export const ucscBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';
  const endPosition = parsed.endPosition;
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const db = ucscDb(build);
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(pos, ref, alt);

  const endPos = endPosition
    ? endPosition
    : nRef && nAlt
    ? computeEndPos(nPos, nRef, nAlt)
    : nPos;

  if (chrom && pos) {
    return `https://genome.ucsc.edu/cgi-bin/hgTracks?db=${db}&position=chr${chrom}:${nPos}-${endPos}`;
  }
  if (gene) {
    return `https://genome.ucsc.edu/cgi-bin/hgTracks?db=${db}&position=${encodeURIComponent(gene)}`;
  }
  return `https://genome.ucsc.edu/cgi-bin/hgTracks?db=${db}`;
};

export const spliceaiBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const assembly = spliceAiAssembly(build);
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(pos, ref, alt);

  if (chrom && pos && hasRealAllele(ref) && hasRealAllele(alt)) {
    return `https://spliceailookup.broadinstitute.org/?variant=chr${chrom}-${nPos}-${nRef}-${nAlt}&assembly=${assembly}`;
  }
  if (gene) {
    return `https://spliceailookup.broadinstitute.org/?variant=${encodeURIComponent(gene)}&assembly=${assembly}`;
  }
  return 'https://spliceailookup.broadinstitute.org/';
};

function getCleanRaw(parsed: ParsedVariant): string {
  if (parsed.rsId) return parsed.rsId;
  if (parsed.annotationText) {
    return parsed.raw.replace(/\s*\([^()]*\)\s*$/, '').trim();
  }
  return parsed.raw;
}

export const alphamissenseBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const hgvsp = enrichment?.proteinChange || parsed.proteinChange || '';
  
  let term = '';
  if (gene && hgvsp) {
    term = `${gene} ${hgvsp}`;
  } else if (gene) {
    term = gene;
  } else if (hgvsp) {
    term = hgvsp;
  } else {
    const transcript = enrichment?.transcript || parsed.transcript;
    const codingChange = enrichment?.codingChange || parsed.codingChange;
    if (transcript && codingChange) {
      term = `${transcript}:${codingChange}`;
    } else {
      term = getCleanRaw(parsed);
    }
  }

  return `https://alphamissense.hegelab.org/search?variant=${encodeURIComponent(term)}`;
};

export const clinvarBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  // 1. Direct canonical ClinVar record when live ClinVar resolved a VCV uid
  if (enrichment?.clinvarVariationId && /^\d+$/.test(enrichment.clinvarVariationId)) {
    return `https://www.ncbi.nlm.nih.gov/clinvar/variation/${enrichment.clinvarVariationId}/`;
  }

  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const rsId = enrichment?.rsId || parsed.rsId;
  const hgvsg = enrichment?.hgvsg;
  const hgvsc = (enrichment?.transcript && enrichment?.codingChange) ? `${enrichment.transcript}:${enrichment.codingChange}` : '';
  const hgvsp = enrichment?.proteinChange || parsed.proteinChange;
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(pos, ref, alt);
  const normChrom = toMtChrom(chrom);

  // 2. Preserve explicit RefSeq NC_ genomic notation when supplied by the user
  const userSuppliedNc =
    parsed.transcript?.toUpperCase().startsWith('NC_') && parsed.codingChange
      ? `${parsed.transcript}:${parsed.codingChange}`
      : '';
  if (userSuppliedNc) {
    return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(userSuppliedNc)}&vh_clear_filters=true`;
  }

  // 3. Preserve explicit transcript coding change when user entered NM_/NR_/ENST:c.
  const fullHgvsC =
    parsed.transcript && !parsed.transcript.toUpperCase().startsWith('NC_') && parsed.codingChange
      ? `${parsed.transcript}:${parsed.codingChange}`
      : '';
  if (fullHgvsC) {
    return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(fullHgvsC)}&vh_clear_filters=true`;
  }

  // 4. Genomic SNV/MNV -> assembly-exact RefSeq NC_ HGVSg on `/clinvar/?term=`
  // (avoids `/clinvar/search/?variant=19-pos-ref-alt` hyphen-splitting & `[VARNAME]` 0-hit bugs)
  if (normChrom && nPos && isConcreteBase(nRef) && isConcreteBase(nAlt)) {
    const refSeqHgvsG = toRefSeqGenomicHgvs(normChrom, nPos, nRef, nAlt, build);
    if (refSeqHgvsG) {
      return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(refSeqHgvsG)}&vh_clear_filters=true`;
    }
  }

  // 5. Enriched HGVSc or genomic VCF indel Entrez positional query
  if (hgvsc) {
    return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(hgvsc)}&vh_clear_filters=true`;
  }
  if (normChrom && nPos && isConcreteBase(nRef) && isConcreteBase(nAlt)) {
    const posField = build === 'GRCh37' ? 'C37' : 'CHRPOS38';
    const indelQuery = `${normChrom}[CHR] AND (${nPos}[${posField}] OR ${Number(nPos) + 1}[${posField}])`;
    return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(indelQuery)}&vh_clear_filters=true`;
  }

  // 6. Fallback identifiers (gene-prefixed c., rsID, protein change, gene filter)
  const geneCodingTerm = gene && parsed.codingChange ? `${gene} ${parsed.codingChange}` : '';
  const ncFromEnrichment = hgvsg && /^NC_\d+/i.test(hgvsg) ? hgvsg : '';

  const variantTerm = ncFromEnrichment || rsId || geneCodingTerm || hgvsp;
  if (variantTerm) {
    let queryTerm = variantTerm;
    if (variantTerm === hgvsp && gene) {
      queryTerm = `${gene} ${hgvsp}`;
    }
    return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(queryTerm)}&vh_clear_filters=true`;
  }
  if (gene) {
    return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(gene)}%5Bgene%5D&vh_clear_filters=true`;
  }
  return `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(getCleanRaw(parsed))}&vh_clear_filters=true`;
};

export const dbsnpBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  // dbSNP's primary key is rsID: use it first whenever known.
  const rsId = parsed.rsId || enrichment?.rsId;
  const hgvsc = (enrichment?.transcript && enrichment?.codingChange) ? `${enrichment.transcript}:${enrichment.codingChange}` : '';
  const { pos: nPos } = normaliseAlleles(pos, ref, alt);
  const normChrom = toMtChrom(chrom);

  if (rsId) {
    return `https://www.ncbi.nlm.nih.gov/snp/?term=${encodeURIComponent(rsId)}`;
  }

  // dbSNP web Entrez returns 0 hits for chrN:g. and dash-VCF formats; official
  // positional queries use [CHR] + [CPOS] (GRCh38) or [CPOS_GRCH37] (GRCh37).
  if (normChrom && nPos) {
    const posTag = build === 'GRCh37' ? 'CPOS_GRCH37' : 'CPOS';
    return `https://www.ncbi.nlm.nih.gov/snp/?term=${encodeURIComponent(`${normChrom}[CHR] AND ${nPos}[${posTag}]`)}`;
  }

  const fullHgvsC = parsed.transcript && parsed.codingChange ? `${parsed.transcript}:${parsed.codingChange}` : '';
  // Gene-prefixed c. notation whose gene has no curated default transcript
  // (e.g. `ATM:c.5000A>G`): keep the variant in the query instead of degrading
  // to a gene-wide search.
  const geneCodingTerm = !fullHgvsC && gene && parsed.codingChange ? `${gene} ${parsed.codingChange}` : '';

  const variantTerm = fullHgvsC || hgvsc || geneCodingTerm;
  if (variantTerm) {
    return `https://www.ncbi.nlm.nih.gov/snp/?term=${encodeURIComponent(variantTerm)}`;
  }
  if (gene) {
    return `https://www.ncbi.nlm.nih.gov/snp/?term=${encodeURIComponent(gene)}%5Bgene%5D`;
  }
  return `https://www.ncbi.nlm.nih.gov/snp/?term=${encodeURIComponent(getCleanRaw(parsed))}`;
};

export const mutalyzerBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const hgvsc = (enrichment?.transcript && enrichment?.codingChange) ? `${enrichment.transcript}:${enrichment.codingChange}` : '';
  const fullHgvsC = parsed.transcript && parsed.codingChange ? `${parsed.transcript}:${parsed.codingChange}` : '';

  const variantTerm = hgvsc || fullHgvsC || (gene && parsed.codingChange ? `${gene}:${parsed.codingChange}` : '');
  if (variantTerm) {
    return `https://mutalyzer.nl/name-checker?description=${encodeURIComponent(variantTerm)}`;
  }
  if (gene) {
    return `https://mutalyzer.nl/name-checker?description=${encodeURIComponent(gene)}`;
  }
  return `https://mutalyzer.nl/name-checker?description=${encodeURIComponent(getCleanRaw(parsed))}`;
};

export const variantvalidatorBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  // VariantValidator uses a CSRF-protected POST form at /service/validate/
  // Direct GET /service/validate/<variant> 404s. Return the form base URL so the user
  // lands on the working validation page and the content script can autofill #variant_id.
  return 'https://variantvalidator.org/service/validate/';
};

/**
 * Normalises a protein change into a single-letter alteration slug
 * (`p.Val600Glu` → `V600E`). Re-exported from `aminoAcids` for URL builders;
 * the implementation lives there so the content script can share it.
 */
export { formatOneLetterProtein };

/** True when the user's input used protein or coding (c.) notation. */
function usesProteinNotation(parsed: ParsedVariant): boolean {
  return !!parsed.proteinChange || (parsed.codingChange?.startsWith('c.') ?? false);
}

/** Full HGVSc string from enrichment or parsed input, when available. */
function buildHgvsC(
  parsed: ParsedVariant,
  enrichment?: { transcript?: string; codingChange?: string } | null,
): string {
  if (enrichment?.transcript && enrichment?.codingChange) {
    return `${enrichment.transcript}:${enrichment.codingChange}`;
  }
  if (parsed.transcript && parsed.codingChange?.startsWith('c.')) {
    return `${parsed.transcript}:${parsed.codingChange}`;
  }
  return '';
}

export const franklinBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(pos, ref, alt);

  if (chrom && pos && isConcreteBase(nRef) && isConcreteBase(nAlt)) {
    const path = [encodeURIComponent(chrom), encodeURIComponent(nPos), nRef, nAlt].join('-');
    return `https://franklin.genoox.com/clinical-db/variant/snp/chr${path}?hg=${franklinHg(build)}`;
  }
  if (gene) {
    return `https://franklin.genoox.com/clinical-db/gene/${encodeURIComponent(gene)}`;
  }
  return 'https://franklin.genoox.com/clinical-db/home';
};

/**
 * Builds OncoKB's HGVSg query form (`7:g.140453136A>T`) — no `chr` prefix,
 * no whitespace. Returns null when the parsed variant has no coordinates.
 */
function toOncokbHgvsg(parsed: ParsedVariant): string | null {
  const { chromosome, position, ref, alt, endPosition } = parsed;
  if (!chromosome || !position) return null;

  if (isConcreteBase(ref) && isConcreteBase(alt)) {
    return toHgvsGenomic(chromosome, parseInt(position, 10), ref!, alt!);
  }
  // Structural shorthand is only usable with an explicit range (e.g.
  // `16:g.5145601_5151200del`); a position-only input cannot form valid HGVSg.
  if (!endPosition) return null;
  const formatted = getFormattedVariant(parsed, 'hgvs_g').replace(/\s+/g, '').replace(/^chr/i, '');
  return formatted.includes(':g.') ? formatted : null;
}

export const oncokbBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';

  // Coordinate-first: when the user supplied genomic notation, use OncoKB's
  // HGVSg route so the lookup reflects those coordinates exactly instead of a
  // transcript/protein prediction. Protein and coding inputs keep the
  // gene/alteration route below.
  if (!parsed.copyNumberChange && !usesProteinNotation(parsed)) {
    const hgvsg = toOncokbHgvsg(parsed);
    if (hgvsg) {
      return `https://www.oncokb.org/hgvsg/${hgvsg}?refGenome=${encodeURIComponent(build)}`;
    }
  }
  if (!gene) {
    return null;
  }
  const proteinChange = enrichment?.proteinChange || parsed.proteinChange || '';
  const alteration = parsed.copyNumberChange ?? formatOneLetterProtein(proteinChange);

  // Deep-link only to alteration slugs OncoKB reliably serves:
  //  - missense / in-frame indels (V600E, F508del, R273H)
  //  - copy-number amplification (ERBB2 Amplification)
  // Truncating changes (nonsense/frameshift) are grouped under "Truncating
  // Mutations", and deletion naming varies by gene ("Exon 19 Deletion",
  // "Deletion", ...), so those route to the gene page which is always valid.
  const isDeepLinkable =
    alteration !== null &&
    alteration !== 'Deletion' &&
    !/\*|fs/i.test(alteration);

  if (isDeepLinkable) {
    return `https://www.oncokb.org/gene/${encodeURIComponent(gene)}/${encodeURIComponent(alteration)}`;
  }
  return `https://www.oncokb.org/gene/${encodeURIComponent(gene)}`;
};

export const varsomeBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const protein = formatOneLetterProtein(enrichment?.proteinChange || parsed.proteinChange);
  const coding = buildHgvsC(parsed, enrichment);
  const rsId = enrichment?.rsId || parsed.rsId;
  const chrom = parsed.chromosome ?? '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(parsed.position ?? '', parsed.ref ?? '', parsed.alt ?? '');

  let query = '';
  if (usesProteinNotation(parsed)) {
    // VarSome accepts `GENE:PROTEIN`, HGVS c., rsIDs, and gene symbols.
    if (gene && protein) query = `${gene}:${protein}`;
    else if (coding) query = coding;
    else if (rsId) query = rsId;
    else query = gene;
  } else if (chrom && parsed.position && isConcreteBase(nRef) && isConcreteBase(nAlt)) {
    // VarSome's canonical genomic notation omits the `chr` prefix spacing.
    query = `chr${chrom}-${nPos}-${nRef}-${nAlt}`;
  } else if (coding) {
    query = coding;
  } else if (rsId) {
    query = rsId;
  } else {
    query = gene;
  }

  if (!query) return null;
  // Use VarSome's own search form: it accepts every variant format and lands
  // on the canonical variant page (direct slugs can 404 behind their guard).
  return `https://varsome.com/variant/search?query=${encodeURIComponent(query)}&genome=${hgBuild(build)}`;
};

export const varchatBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const protein = enrichment?.proteinChange || parsed.proteinChange || '';
  const hgvsC = buildHgvsC(parsed, enrichment);
  const geneCoding = gene && parsed.codingChange?.startsWith('c.') ? `${gene}:${parsed.codingChange}` : '';

  // VarChat supports HGVS at coding/protein level plus gene symbols.
  const term = hgvsC || geneCoding || (gene && protein ? `${gene} ${protein}` : '') || gene;
  if (!term) return null;
  return `https://varchat.engenome.com/search?text=${encodeURIComponent(term)}`;
};

export const genebeBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const hg = hgBuild(build);
  const chrom = parsed.chromosome ?? '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(parsed.position ?? '', parsed.ref ?? '', parsed.alt ?? '');

  // GeneBe's canonical form is `chrom-pos-ref-alt`.
  if (!usesProteinNotation(parsed) && chrom && parsed.position && isConcreteBase(nRef) && isConcreteBase(nAlt)) {
    const variant = `${chrom}-${nPos}-${nRef}-${nAlt}`;
    return `https://genebe.net/variant/${hg}/${encodeURIComponent(variant)}`;
  }
  const coding = buildHgvsC(parsed, enrichment);
  if (coding) {
    return `https://genebe.net/variant/${hg}/${encodeURIComponent(coding)}`;
  }
  const protein = formatOneLetterProtein(enrichment?.proteinChange || parsed.proteinChange);
  if (gene && protein) {
    return `https://genebe.net/variant/${hg}/${encodeURIComponent(`${gene}:p.${protein}`)}`;
  }
  if (gene) {
    return `https://genebe.net/gene/${hg}/${encodeURIComponent(gene)}`;
  }
  return null;
};

// InterVar is a POST form behind reCAPTCHA — no URL can encode the variant.
// Launch the form (https is required by the extension's URL safety check); the
// content script populates chr/pos/ref/alt on Autofill.
export const intervarBuilder: PlatformUrlBuilder = () => 'https://wintervar.wglab.org/';

export const opentargetsBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const chrom = parsed.chromosome ?? '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(parsed.position ?? '', parsed.ref ?? '', parsed.alt ?? '');

  // Open Targets variant IDs are `chrom_pos_ref_alt` (no `chr` prefix) and the
  // platform is GRCh38-only. Direct `/variant/{id}` links 404 for variants the
  // platform has not indexed, so route through search, which its own homepage
  // examples use for variant IDs.
  const variantId =
    build === 'GRCh38' && chrom && parsed.position && isConcreteBase(nRef) && isConcreteBase(nAlt)
      ? `${chrom}_${nPos}_${nRef}_${nAlt}`
      : '';

  const term = variantId || gene;
  if (!term) return null;
  return `https://platform.opentargets.org/search?q=${encodeURIComponent(term)}&page=1`;
};

export const mobidetailsBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  // Variant pages use internal numeric IDs and search is POST-only, so the
  // deepest linkable route is the gene's variant list. The site moved to
  // mobidetails.chu-montpellier.fr; the old host redirects there.
  if (!gene) return null;
  return `https://mobidetails.chu-montpellier.fr/vars/${encodeURIComponent(gene)}`;
};

function toMtChrom(chrom: string): string {
  const clean = chrom.trim().replace(/^chr/i, '');
  return clean.toUpperCase() === 'M' ? 'MT' : clean;
}

function toMChrom(chrom: string): string {
  const clean = chrom.trim().replace(/^chr/i, '');
  return clean.toUpperCase() === 'MT' ? 'M' : clean;
}

export const allofusBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const gene = enrichment?.geneSymbol || parsed.geneSymbol || '';
  const rsId = enrichment?.rsId || parsed.rsId;
  const chrom = parsed.chromosome ?? '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(parsed.position ?? '', parsed.ref ?? '', parsed.alt ?? '');

  // All of Us Public Data Browser indexes GRCh38 CDR v8 variants (`chrom-pos-ref-alt`).
  if (build === 'GRCh38' && chrom && parsed.position && isConcreteBase(nRef) && isConcreteBase(nAlt)) {
    const variantId = `${toMtChrom(chrom)}-${nPos}-${nRef}-${nAlt}`;
    return `https://databrowser.researchallofus.org/snvsindels/${encodeURIComponent(variantId)}`;
  }
  const fallback = rsId || gene;
  if (!fallback) return null;
  return `https://databrowser.researchallofus.org/snvsindels/${encodeURIComponent(fallback)}`;
};

export const protvarBuilder: PlatformUrlBuilder = (parsed, adapter, build) => {
  const chrom = parsed.chromosome ?? '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(parsed.position ?? '', parsed.ref ?? '', parsed.alt ?? '');
  if (!chrom || !parsed.position || !isConcreteBase(nRef) || !isConcreteBase(nAlt) || nRef === nAlt) return null;
  const query = `${toMChrom(chrom)}-${nPos}-${nRef}-${nAlt}`;
  return `https://www.ebi.ac.uk/ProtVar/query?search=${encodeURIComponent(query)}&assembly=${build}`;
};

export const dbnsfpBuilder: PlatformUrlBuilder = (parsed, _adapter, build) => {
  const chrom = parsed.chromosome ?? '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(parsed.position ?? '', parsed.ref ?? '', parsed.alt ?? '');
  if (!chrom || !parsed.position || !isConcreteBase(nRef) || !isConcreteBase(nAlt)) return null;
  if (build === 'GRCh38' && nRef.length === 1 && nAlt.length === 1 && nRef !== nAlt) {
    const slug = `${toMChrom(chrom)}-${nPos}-${nRef}-${nAlt}`;
    return `https://query.dbnsfp.org/variant/${encodeURIComponent(slug)}`;
  }
  return null;
};

export const defaultBuilder: PlatformUrlBuilder = (parsed, adapter, build, enrichment) => {
  const chrom = parsed.chromosome ?? '';
  const pos = parsed.position ?? '';
  const ref = parsed.ref ?? '';
  const alt = parsed.alt ?? '';
  const endPosition = parsed.endPosition;
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(pos, ref, alt);

  const endPos = endPosition
    ? endPosition
    : nRef && nAlt
    ? computeEndPos(nPos, nRef, nAlt)
    : nPos;

  const fullHgvsC = parsed.transcript && parsed.codingChange ? `${parsed.transcript}:${parsed.codingChange}` : '';
  const fullHgvsG = chrom && nPos && hasRealAllele(nRef) && hasRealAllele(nAlt) ? `chr${chrom}:g.${nPos}${nRef}>${nAlt}` : '';

  const geneSymbol = parsed.transcript ? lookupGeneSymbol(parsed.transcript) : null;
  const cleanRaw = getCleanRaw(parsed);
  const variantFormatted = fullHgvsG || fullHgvsC || geneSymbol || cleanRaw;

  const db = ucscDb(build);
  const dataset = gnomadDataset(build);
  const assembly = spliceAiAssembly(build);

  let url = adapter.urlTemplate;
  url = url.replace(/\{\{variant\}\}/g,    encodeURIComponent(variantFormatted));
  url = url.replace(/\{\{raw\}\}/g,        encodeURIComponent(cleanRaw));
  url = url.replace(/\{\{chrom\}\}/g,      encodeURIComponent(chrom));
  url = url.replace(/\{\{pos\}\}/g,        encodeURIComponent(nPos));
  url = url.replace(/\{\{endPos\}\}/g,     encodeURIComponent(endPos));
  url = url.replace(/\{\{ref\}\}/g,        encodeURIComponent(nRef));
  url = url.replace(/\{\{alt\}\}/g,        encodeURIComponent(nAlt));
  url = url.replace(/\{\{dashFormat\}\}/g, `${encodeURIComponent(chrom)}-${encodeURIComponent(nPos)}-${encodeURIComponent(nRef)}-${encodeURIComponent(nAlt)}`);
  url = url.replace(/\{\{g\}\}/g,          encodeURIComponent(fullHgvsG));
  url = url.replace(/\{\{c\}\}/g,          encodeURIComponent(fullHgvsC));
  url = url.replace(/\{\{p\}\}/g,          encodeURIComponent(parsed.proteinChange ?? ''));
  url = url.replace(/\{\{transcript\}\}/g, encodeURIComponent(parsed.transcript ?? ''));
  url = url.replace(/\{\{gene\}\}/g,      encodeURIComponent(enrichment?.geneSymbol || parsed.geneSymbol || ''));
  url = url.replace(/\{\{hg\}\}/g,        franklinHg(build));
  url = url.replace(/\{\{db\}\}/g,         db);
  url = url.replace(/\{\{dataset\}\}/g,    dataset);
  url = url.replace(/\{\{assembly\}\}/g,   assembly);

  return url;
};

const builders = new Map<string, PlatformUrlBuilder>([
  ['gnomad', gnomadBuilder],
  ['ucsc', ucscBuilder],
  ['spliceai', spliceaiBuilder],
  ['alphamissense', alphamissenseBuilder],
  ['clinvar', clinvarBuilder],
  ['dbsnp', dbsnpBuilder],
  ['mutalyzer', mutalyzerBuilder],
  ['variantvalidator', variantvalidatorBuilder],
  ['franklin', franklinBuilder],
  ['oncokb', oncokbBuilder],
  ['varsome', varsomeBuilder],
  ['varchat', varchatBuilder],
  ['genebe', genebeBuilder],
  ['intervar', intervarBuilder],
  ['opentargets', opentargetsBuilder],
  ['mobidetails', mobidetailsBuilder],
  ['allofus', allofusBuilder],
  ['protvar', protvarBuilder],
  ['dbnsfp', dbnsfpBuilder],
]);

export function buildPlatformUrl(
  parsed: ParsedVariant,
  adapter: PlatformAdapter,
  build: GenomeBuild = DEFAULT_BUILD,
  enrichment?: BuilderEnrichmentContext,
): string | null {
  const missingReason = getMissingDataReason(parsed, adapter, enrichment);
  if (missingReason) return null;

  // User-supplied data always wins; enrichment only fills gaps. The same merge
  // is used by getMissingDataReason so eligibility and URL building cannot
  // disagree.
  const effectiveParsed = mergeResolvedGenomic(parsed, enrichment);
  const effectiveBuild = effectiveParsed.genomeBuild ?? build;

  const builder = builders.get(adapter.id) || defaultBuilder;
  return builder(effectiveParsed, adapter, effectiveBuild, enrichment);
}

/**
 * Formats an active variant + live enrichment payload for in-page search box
 * autofill on the target portal, returning both the formatted query string and
 * the enrichment-merged variant so coordinate forms (InterVar, etc.) work when
 * coords were resolved asynchronously.
 */
export interface ClinVarMultiFieldPayload {
  variant?: string;
  gene?: string;
  location?: string;
}

export interface AutofillVariantPlatformResult {
  formatted: string;
  effectiveParsed: ParsedVariant;
  effectiveBuild: GenomeBuild;
  autofillMode: 'variant' | 'gene';
  clinvarFields?: ClinVarMultiFieldPayload;
  directUrl?: string;
}

export function formatAutofillVariantForPlatform(
  rawParsed: ParsedVariant,
  adapter: PlatformAdapter | undefined,
  build: GenomeBuild,
  enrichment?: BuilderEnrichmentContext,
  activeInput = '',
  targetHostname?: string,
): AutofillVariantPlatformResult {
  const merged = mergeResolvedGenomic(rawParsed, enrichment);
  const effectiveParsed: ParsedVariant = {
    ...merged,
    geneSymbol: merged.geneSymbol || enrichment?.geneSymbol,
    transcript: merged.transcript || enrichment?.transcript,
    codingChange: merged.codingChange || enrichment?.codingChange,
    proteinChange: merged.proteinChange || enrichment?.proteinChange,
    rsId: merged.rsId || enrichment?.rsId,
  };

  const effectiveBuild: GenomeBuild = effectiveParsed.genomeBuild ?? build;
  const chrom = effectiveParsed.chromosome ?? '';
  const { pos: nPos, ref: nRef, alt: nAlt } = normaliseAlleles(
    effectiveParsed.position ?? '',
    effectiveParsed.ref ?? '',
    effectiveParsed.alt ?? '',
  );
  if (effectiveParsed.position && isConcreteBase(nRef) && isConcreteBase(nAlt)) {
    effectiveParsed.position = nPos;
    effectiveParsed.ref = nRef;
    effectiveParsed.alt = nAlt;
  }

  const normChrom = toMtChrom(chrom);
  const gene = effectiveParsed.geneSymbol || '';
  const hgvsp = effectiveParsed.proteinChange || '';
  const oneLetter = formatOneLetterProtein(hgvsp);
  const hgvsC =
    effectiveParsed.transcript &&
    !effectiveParsed.transcript.toUpperCase().startsWith('NC_') &&
    effectiveParsed.codingChange
      ? `${effectiveParsed.transcript}:${effectiveParsed.codingChange}`
      : '';
  const geneCodingTerm =
    !hgvsC && gene && effectiveParsed.codingChange
      ? `${gene} ${effectiveParsed.codingChange}`
      : '';
  const rsId = effectiveParsed.rsId;
  const cleanRaw = getCleanRaw(effectiveParsed) || activeInput.trim();
  const hasConcreteGenomic = !!(normChrom && nPos && isConcreteBase(nRef) && isConcreteBase(nAlt));

  let formatted = '';
  let autofillMode: 'variant' | 'gene' = 'variant';
  let clinvarFields: ClinVarMultiFieldPayload | undefined;
  let directUrl: string | undefined;

  switch (adapter?.id) {
    case 'clinvar': {
      if (enrichment?.clinvarVariationId && /^\d+$/.test(enrichment.clinvarVariationId)) {
        directUrl = `https://www.ncbi.nlm.nih.gov/clinvar/variation/${enrichment.clinvarVariationId}/`;
        formatted = enrichment.vcvAccession || `VCV${enrichment.clinvarVariationId.padStart(9, '0')}`;
        break;
      }

      const userSuppliedNc =
        rawParsed.transcript?.toUpperCase().startsWith('NC_') && rawParsed.codingChange
          ? `${rawParsed.transcript}:${rawParsed.codingChange}`
          : '';
      if (userSuppliedNc) {
        formatted = userSuppliedNc;
        directUrl = `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(userSuppliedNc)}`;
      } else if (effectiveParsed.codingChange?.startsWith('c.') && gene) {
        // On ClinVar's 3-box `/clinvar/search/` form, separating gene and short c. change
        // compiles to `GENE[GENE] AND c.XXX[VARNAME]` (bypassing full-HGVS `[VARNAME]` 0-hits).
        clinvarFields = { variant: effectiveParsed.codingChange, gene, location: '' };
        formatted = hgvsC || `${gene} ${effectiveParsed.codingChange}`;
      } else if (hgvsp && gene) {
        clinvarFields = { variant: hgvsp, gene, location: '' };
        formatted = `${gene} ${hgvsp}`;
      } else if (hasConcreteGenomic) {
        const refSeqHgvsG = toRefSeqGenomicHgvs(normChrom, nPos, nRef, nAlt, effectiveBuild);
        const posField = effectiveBuild === 'GRCh37' ? 'C37' : 'CHRPOS38';
        formatted = refSeqHgvsG || `${normChrom}[CHR] AND ${nPos}[${posField}]`;
        clinvarFields = { variant: '', gene: '', location: `chr${normChrom}:${nPos}` };
        if (refSeqHgvsG) {
          directUrl = `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(refSeqHgvsG)}`;
        }
      } else if (hgvsC || rsId) {
        formatted = hgvsC || rsId!;
        directUrl = `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(formatted)}`;
      } else if (geneCodingTerm) {
        formatted = geneCodingTerm;
        directUrl = `https://www.ncbi.nlm.nih.gov/clinvar/?term=${encodeURIComponent(geneCodingTerm)}`;
      } else if (hgvsp) {
        formatted = hgvsp;
      } else if (gene) {
        // Gene-only / CNV shorthands (e.g. ERBB2 amplification) must target
        // ClinVar's dedicated `gene` field rather than poisoning `variant`.
        formatted = gene;
        autofillMode = 'gene';
      } else {
        formatted = cleanRaw;
      }
      break;
    }
    case 'dbsnp': {
      if (rsId) {
        formatted = rsId;
      } else if (normChrom && nPos) {
        const posTag = effectiveBuild === 'GRCh37' ? 'CPOS_GRCH37' : 'CPOS';
        formatted = `${normChrom}[CHR] AND ${nPos}[${posTag}]`;
      } else {
        formatted = hgvsC || geneCodingTerm || (gene ? `${gene}[gene]` : cleanRaw);
      }
      break;
    }
    case 'spliceai': {
      formatted = hasConcreteGenomic ? `chr${chrom}-${nPos}-${nRef}-${nAlt}` : gene || cleanRaw;
      break;
    }
    case 'alphamissense': {
      formatted = (gene && hgvsp ? `${gene} ${hgvsp}` : '') || gene || hgvsp || hgvsC || cleanRaw;
      break;
    }
    case 'mutalyzer': {
      const ncHgvs =
        rawParsed.transcript?.toUpperCase().startsWith('NC_') && rawParsed.codingChange
          ? `${rawParsed.transcript}:${rawParsed.codingChange}`
          : '';
      formatted =
        hgvsC ||
        (gene && effectiveParsed.codingChange ? `${gene}:${effectiveParsed.codingChange}` : '') ||
        ncHgvs ||
        cleanRaw;
      break;
    }
    case 'variantvalidator': {
      formatted = hgvsC || getFormattedVariant(effectiveParsed, 'hgvs_c', targetHostname);
      break;
    }
    case 'franklin': {
      formatted = hasConcreteGenomic ? `chr${chrom}-${nPos}-${nRef}-${nAlt}` : hgvsC || gene || cleanRaw;
      break;
    }
    case 'varsome': {
      if (usesProteinNotation(rawParsed)) {
        formatted = (gene && oneLetter ? `${gene}:${oneLetter}` : '') || hgvsC || rsId || gene;
      } else if (hasConcreteGenomic) {
        formatted = `chr${chrom}-${nPos}-${nRef}-${nAlt}`;
      } else {
        formatted = hgvsC || rsId || gene;
      }
      if (!formatted) formatted = cleanRaw;
      break;
    }
    case 'varchat': {
      formatted =
        hgvsC ||
        (gene && effectiveParsed.codingChange?.startsWith('c.')
          ? `${gene}:${effectiveParsed.codingChange}`
          : '') ||
        (gene && hgvsp ? `${gene} ${hgvsp}` : '') ||
        gene ||
        cleanRaw;
      break;
    }
    case 'genebe': {
      if (!usesProteinNotation(rawParsed) && hasConcreteGenomic) {
        formatted = `${chrom}-${nPos}-${nRef}-${nAlt}`;
      } else {
        formatted =
          hgvsC ||
          (gene && oneLetter ? `${gene}:p.${oneLetter}` : '') ||
          gene ||
          cleanRaw;
      }
      break;
    }
    case 'opentargets': {
      formatted =
        effectiveBuild === 'GRCh38' && hasConcreteGenomic
          ? `${chrom}_${nPos}_${nRef}_${nAlt}`
          : gene || cleanRaw;
      break;
    }
    case 'allofus': {
      formatted =
        effectiveBuild === 'GRCh38' && hasConcreteGenomic
          ? `${normChrom}-${nPos}-${nRef}-${nAlt}`
          : rsId || gene || cleanRaw;
      break;
    }
    case 'protvar': {
      formatted =
        hasConcreteGenomic && nRef.length === 1 && nAlt.length === 1 && nRef !== nAlt
          ? `${toMChrom(chrom)}-${nPos}-${nRef}-${nAlt}`
          : oneLetter && gene
          ? `${gene} ${oneLetter}`
          : gene || cleanRaw;
      break;
    }
    case 'dbnsfp': {
      formatted =
        effectiveBuild === 'GRCh38' &&
        hasConcreteGenomic &&
        nRef.length === 1 &&
        nAlt.length === 1 &&
        nRef !== nAlt
          ? `${toMChrom(chrom)}-${nPos}-${nRef}-${nAlt}`
          : rsId || (gene && hgvsp ? `${gene}:${hgvsp}` : '') || '';
      break;
    }
    default: {
      formatted = adapter
        ? getFormattedVariant(effectiveParsed, adapter.requiredFormat, targetHostname)
        : activeInput || cleanRaw;
      break;
    }
  }

  return {
    formatted,
    effectiveParsed,
    effectiveBuild,
    autofillMode,
    ...(clinvarFields ? { clinvarFields } : {}),
    ...(directUrl ? { directUrl } : {}),
  };
}
