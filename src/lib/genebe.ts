/**
 * Variant Handler — GeneBe Public & Authenticated REST API Client
 *
 * Replaces Ensembl VEP + MyVariant.info for:
 *   - Transcript / HGVS / Gene:c. / rsID coordinate conversion (/api-public/v2/convert, hg38)
 *   - GRCh38 <-> GRCh37 coordinate liftover (/api-public/v2/liftover)
 *   - Variant consequence, gnomAD, REVEL, AlphaMissense, BayesDel, SpliceAI, and ACMG
 *     classification (/api-public/v1/variant) on both hg38 and hg19
 *   - Per-user API key verification (/api-public/v1/whoami) to overcome shared-IP limits
 */

import { GenomeBuild } from './parser';
import { EnrichmentData, PerformFetch, TranscriptLabel } from './enrichment/types';
import { buildBasicAuthHeader } from './enrichment/providerConfig';

const GENEBE_BASE = 'https://api.genebe.net/cloud/api-public';

export interface GeneBeConvertResult {
  chr: string;
  pos: string;
  ref: string;
  alt: string;
  hgvsG: string;
  normalizedInput?: string;
}

export interface GeneBeConvertDetailedResult {
  result: GeneBeConvertResult | null;
  ambiguousCandidates?: string[];
}

export interface GeneBeLiftoverResult {
  chr: string;
  start: number;
  end: number;
  strand: 1 | -1;
}

export interface GeneBeWhoAmIResult {
  authenticated: boolean;
  identifier: string;
  accountPlan: string | null;
  login: string | null;
  requestsGetVariant: number | null;
}

function buildHeaders(authHeader?: string): Record<string, string> | undefined {
  return authHeader ? { Authorization: authHeader } : undefined;
}

function buildCanonicalHgvsG(chrom: string, pos: number, ref: string, alt: string): string {
  const cleanChr = chrom.replace(/^chr/i, '');
  if (ref.length > 1) {
    return `chr${cleanChr}:g.${pos}_${pos + ref.length - 1}${ref}>${alt}`;
  }
  return `chr${cleanChr}:g.${pos}${ref}>${alt}`;
}

/**
 * Converts an HGVS, `GENE:c.X`, `GENE:p.X`, or `rsID` string to GRCh38 coordinates
 * via GeneBe `/v2/convert`, returning any disambiguation candidates when the API
 * flags multiple alleles (`AMBIGUOUS`). Note: GeneBe `/v2/convert` only supports `genome=hg38`.
 */
export async function convertViaGeneBeDetailed(
  queryId: string,
  performFetch: PerformFetch,
  authHeader?: string,
): Promise<GeneBeConvertDetailedResult> {
  const clean = queryId.trim();
  if (!clean) return { result: null };

  const url = `${GENEBE_BASE}/v2/convert?id=${encodeURIComponent(clean)}&genome=hg38`;
  const data = await performFetch(url, { headers: buildHeaders(authHeader) });
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];

  const validCandidates: GeneBeConvertResult[] = [];
  for (const c of candidates) {
    const chr = typeof c?.chr === 'string' ? c.chr.replace(/^chr/i, '') : '';
    const posNum = typeof c?.pos === 'number' ? c.pos : parseInt(String(c?.pos ?? ''), 10);
    const ref = typeof c?.ref === 'string' ? c.ref.toUpperCase() : '';
    const alt = typeof c?.alt === 'string' ? c.alt.toUpperCase() : '';

    if (
      chr &&
      Number.isInteger(posNum) &&
      posNum >= 1 &&
      /^[ACGT]+$/i.test(ref) &&
      /^[ACGT]+$/i.test(alt)
    ) {
      validCandidates.push({
        chr,
        pos: String(posNum),
        ref,
        alt,
        hgvsG: buildCanonicalHgvsG(chr, posNum, ref, alt),
        ...(typeof data?.normalizedInput === 'string' && data.normalizedInput
          ? { normalizedInput: data.normalizedInput }
          : {}),
      });
    }
  }

  if (validCandidates.length === 1 && data?.status !== 'AMBIGUOUS') {
    return { result: validCandidates[0] };
  }
  if (validCandidates.length > 1 || (data?.status === 'AMBIGUOUS' && validCandidates.length > 0)) {
    return {
      result: null,
      ambiguousCandidates: Array.from(new Set(validCandidates.map((c) => c.hgvsG))),
    };
  }
  return { result: null };
}

/**
 * Converts an HGVS, `GENE:c.X`, `GENE:p.X`, or `rsID` string to an unambiguous
 * GRCh38 coordinate via GeneBe `/v2/convert`. Returns null when ambiguous or missing.
 */
export async function convertViaGeneBe(
  queryId: string,
  performFetch: PerformFetch,
  authHeader?: string,
): Promise<GeneBeConvertResult | null> {
  const detailed = await convertViaGeneBeDetailed(queryId, performFetch, authHeader);
  return detailed.result;
}

/**
 * Lifts a genomic locus (`chr7:140753336` or `chr7:140753336-140753339`) between
 * GRCh38 and GRCh37. Deliberately omits lifted alleles so callers derive and validate
 * destination alleles directly against reference sequence and strand.
 */
export async function liftoverViaGeneBe(
  query: string,
  fromBuild: GenomeBuild,
  toBuild: GenomeBuild,
  performFetch: PerformFetch,
  authHeader?: string,
): Promise<GeneBeLiftoverResult | null> {
  if (!query.trim() || fromBuild === toBuild) return null;
  const fromDb = fromBuild === 'GRCh37' ? 'hg19' : 'hg38';
  const toDb = toBuild === 'GRCh37' ? 'hg19' : 'hg38';
  const url = `${GENEBE_BASE}/v2/liftover?query=${encodeURIComponent(query.trim())}&from=${fromDb}&dest=${toDb}`;

  const data = await performFetch(url, { headers: buildHeaders(authHeader) });
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  if (candidates.length !== 1) return null;

  const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
  const hasAlleleWarning = warnings.some(
    (w: any) => w?.code === 'REF_MISMATCH' || w?.code === 'ALT_EQUALS_DEST_REF',
  );
  if (hasAlleleWarning && /-\d+-[ACGT]+-[ACGT]+$/i.test(query.trim())) {
    return null;
  }

  const c = candidates[0];
  const chr = typeof c?.chr === 'string' ? c.chr.replace(/^chr/i, '') : '';
  const start = typeof c?.start === 'number' ? c.start : Number(c?.start);
  const end = typeof c?.end === 'number' ? c.end : Number(c?.end ?? start);
  if (!chr || !Number.isInteger(start) || start < 1 || !Number.isInteger(end)) return null;

  return {
    chr,
    start,
    end,
    strand: c?.strand === '-' || c?.strand === -1 ? -1 : 1,
  };
}

function normaliseDbsnpId(raw: unknown): string | undefined {
  const pickOne = (val: unknown): string | undefined => {
    if (typeof val === 'string') {
      const m = val.trim().match(/^(?:rs)?(\d+)$/i);
      return m ? `rs${m[1]}` : undefined;
    }
    if (typeof val === 'number' && Number.isInteger(val) && val > 0) {
      return `rs${val}`;
    }
    return undefined;
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const found = pickOne(item);
      if (found) return found;
    }
    return undefined;
  }
  return pickOne(raw);
}

function finiteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val.trim());
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function hasConsequenceFlag(val: unknown): boolean {
  return val === true || (typeof val === 'string' && val.trim().length > 0);
}

/** Classifies a GeneBe consequence into its primary transcript ladder tier and display label. */
function classifyConsequenceTier(c: any): { tierScore: number; label?: TranscriptLabel } {
  if (hasConsequenceFlag(c?.mane_select)) {
    return { tierScore: 6000, label: 'MANE Select' };
  }
  if (hasConsequenceFlag(c?.mane_plus) || hasConsequenceFlag(c?.mane_plus_clinical)) {
    return { tierScore: 5000, label: 'MANE Plus Clinical' };
  }
  if (c?.canonical === true) {
    return { tierScore: 4000, label: 'Canonical' };
  }
  const hasExplicitFlags =
    c &&
    typeof c === 'object' &&
    ('mane_select' in c || 'mane_plus' in c || 'mane_plus_clinical' in c || 'canonical' in c);
  return {
    tierScore: 1000,
    ...(hasExplicitFlags ? { label: 'Alternative' as const } : {}),
  };
}

/** Scores a GeneBe consequence using MANE/Canonical tiers before RefSeq NM_ tie-breakers. */
function scoreConsequence(c: any): number {
  const { tierScore } = classifyConsequenceTier(c);
  const tx = typeof c?.transcript === 'string' ? c.transcript : typeof c?.feature === 'string' ? c.feature : '';
  let s = tierScore;
  if (/^NM_/i.test(tx)) s += 300;
  else if (/^ENST/i.test(tx)) s += 180;
  else if (/^NR_/i.test(tx)) s += 150;
  else if (/^X[MR]_/i.test(tx)) s += 50;
  if (c?.hgvs_p) s += 60;
  if (c?.protein_coding === true || c?.biotype === 'protein_coding') s += 40;
  if (typeof c?.hgvs_c === 'string' && /^c\./i.test(c.hgvs_c)) s += 20;
  return s;
}

function selectBestConsequence(
  v: any,
  preferredTranscript?: string,
  expectedCodingChange?: string,
): {
  geneSymbol?: string;
  transcript?: string;
  transcriptLabel?: TranscriptLabel;
  codingChange?: string;
  proteinChange?: string;
} {
  const consequences: any[] = Array.isArray(v?.consequences) ? v.consequences : [];
  if (consequences.length > 0) {
    const prefClean = preferredTranscript?.trim();
    const prefUpper = prefClean ? prefClean.toUpperCase() : '';
    const prefHasVersion = Boolean(prefClean && /\.\d+$/.test(prefClean));
    const prefBase = prefUpper ? prefUpper.split('.')[0] : '';
    let pool = consequences;
    if (prefBase) {
      const exactMatches = prefHasVersion
        ? consequences.filter((c) => {
            const raw =
              typeof c?.transcript === 'string' ? c.transcript : typeof c?.feature === 'string' ? c.feature : '';
            return raw.trim().toUpperCase() === prefUpper;
          })
        : [];
      if (exactMatches.length > 0) {
        pool = exactMatches;
      } else if (!prefHasVersion) {
        const baseMatches = consequences.filter((c) => {
          const raw =
            typeof c?.transcript === 'string' ? c.transcript : typeof c?.feature === 'string' ? c.feature : '';
          return raw.trim().split('.')[0].toUpperCase() === prefBase;
        });
        if (baseMatches.length > 0) {
          pool = baseMatches;
        }
      }
    } else if (expectedCodingChange?.trim()) {
      const targetC = expectedCodingChange.trim().toUpperCase();
      const codingMatches = consequences.filter(
        (c) => typeof c?.hgvs_c === 'string' && c.hgvs_c.trim().toUpperCase() === targetC,
      );
      if (codingMatches.length > 0) {
        pool = codingMatches;
      }
    }

    const best = [...pool].sort((a, b) => scoreConsequence(b) - scoreConsequence(a))[0];
    if (best) {
      const rawTx = typeof best.transcript === 'string' ? best.transcript : typeof best.feature === 'string' ? best.feature : undefined;
      const rawC = typeof best.hgvs_c === 'string' && /^[cn]\./i.test(best.hgvs_c) ? best.hgvs_c : undefined;
      const rawP = typeof best.hgvs_p === 'string' && best.hgvs_p.startsWith('p.') ? best.hgvs_p : undefined;
      const { label: transcriptLabel } = classifyConsequenceTier(best);
      return {
        ...(typeof best.gene_symbol === 'string' && best.gene_symbol ? { geneSymbol: best.gene_symbol } : {}),
        ...(rawTx ? { transcript: rawTx } : {}),
        ...(transcriptLabel ? { transcriptLabel } : {}),
        ...(rawC ? { codingChange: rawC } : {}),
        ...(rawP ? { proteinChange: rawP } : {}),
      };
    }
  }

  const acmgFirst = Array.isArray(v?.acmg_by_gene) ? v.acmg_by_gene[0] : undefined;
  if (acmgFirst) {
    return {
      ...(typeof acmgFirst.gene_symbol === 'string' && acmgFirst.gene_symbol ? { geneSymbol: acmgFirst.gene_symbol } : {}),
      ...(typeof acmgFirst.transcript === 'string' && acmgFirst.transcript ? { transcript: acmgFirst.transcript } : {}),
      ...(typeof acmgFirst.hgvs_c === 'string' && /^[cn]\./i.test(acmgFirst.hgvs_c) ? { codingChange: acmgFirst.hgvs_c } : {}),
      ...(typeof acmgFirst.hgvs_p === 'string' && acmgFirst.hgvs_p.startsWith('p.') ? { proteinChange: acmgFirst.hgvs_p } : {}),
    };
  }
  return {};
}

/** Parses a GeneBe `/v1/variant` JSON payload into normalized EnrichmentData fields. */
export function parseGeneBeVariant(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  _build: GenomeBuild = 'GRCh38',
  preferredTranscript?: string,
  expectedCodingChange?: string,
): Partial<EnrichmentData> {
  const v = Array.isArray(data?.variants) ? data.variants[0] : data;
  if (!v || typeof v !== 'object' || v.notfound === true || (!v.chr && !v.gene_symbol && !v.consequences)) {
    return {};
  }

  const cons = selectBestConsequence(v, preferredTranscript, expectedCodingChange);
  const geneSymbol =
    cons.geneSymbol ||
    (typeof v.gene_symbol === 'string' && v.gene_symbol ? v.gene_symbol : undefined);
  const transcript =
    cons.transcript ||
    (typeof v.transcript === 'string' && v.transcript ? v.transcript : undefined);

  const rsId = normaliseDbsnpId(v.dbsnp);

  const genomeAfRaw = finiteNumber(v.gnomad_genomes_af);
  const genomeAc = finiteNumber(v.gnomad_genomes_ac);
  const genomeAn = finiteNumber(v.gnomad_genomes_an);
  const isGenomeAc0 =
    genomeAfRaw === 0 &&
    (genomeAc === 0 || (typeof v.gnomad_genomes_filter === 'string' && v.gnomad_genomes_filter.includes('AC0')));
  const genomeAf = isGenomeAc0 ? undefined : genomeAfRaw;

  const exomeAfRaw = finiteNumber(v.gnomad_exomes_af);
  const exomeAc = finiteNumber(v.gnomad_exomes_ac);
  const exomeAn = finiteNumber(v.gnomad_exomes_an);
  const isExomeAc0 =
    exomeAfRaw === 0 &&
    (exomeAc === 0 || (typeof v.gnomad_exomes_filter === 'string' && v.gnomad_exomes_filter.includes('AC0')));
  const exomeAf = isExomeAc0 ? undefined : exomeAfRaw;

  let gnomadAf: number | undefined;
  let gnomadAc: number | undefined;
  let gnomadAn: number | undefined;
  let gnomadVersion: string | undefined;

  if (genomeAf !== undefined && (genomeAf > 0 || exomeAf === undefined || exomeAf === 0)) {
    gnomadAf = genomeAf;
    gnomadAc = genomeAc;
    gnomadAn = genomeAn;
    gnomadVersion = 'v4.1 Genome';
  } else if (exomeAf !== undefined) {
    gnomadAf = exomeAf;
    gnomadAc = exomeAc;
    gnomadAn = exomeAn;
    gnomadVersion = 'v4.1 Exome';
  }

  const revelScore = finiteNumber(v.revel_score);
  const amScore = finiteNumber(v.alphamissense_score);
  const amPred =
    typeof v.alphamissense_prediction === 'string' && v.alphamissense_prediction
      ? v.alphamissense_prediction
      : undefined;
  const bayesDelScore = finiteNumber(v.bayesdelnoaf_score);
  const bayesDelPred =
    typeof v.bayesdelnoaf_prediction === 'string' && v.bayesdelnoaf_prediction
      ? v.bayesdelnoaf_prediction
      : undefined;
  const spliceAiScore = finiteNumber(v.spliceai_max_score);
  const spliceAiPred =
    typeof v.spliceai_max_prediction === 'string' && v.spliceai_max_prediction
      ? v.spliceai_max_prediction
      : undefined;

  const acmgClassification =
    typeof v.acmg_classification === 'string' && v.acmg_classification
      ? v.acmg_classification.replace(/_/g, ' ')
      : undefined;
  const acmgCriteria =
    typeof v.acmg_criteria === 'string' && v.acmg_criteria
      ? v.acmg_criteria
      : undefined;

  const clinvarSignificance =
    typeof v.clinvar_classification === 'string' && v.clinvar_classification
      ? v.clinvar_classification
      : undefined;
  const clinvarReview =
    typeof v.clinvar_review_status === 'string' && v.clinvar_review_status
      ? v.clinvar_review_status
      : undefined;

  return {
    ...(rsId ? { rsId } : {}),
    ...(geneSymbol ? { geneSymbol } : {}),
    ...(transcript ? { transcript } : {}),
    ...(cons.transcriptLabel ? { transcriptLabel: cons.transcriptLabel } : {}),
    ...(cons.codingChange ? { codingChange: cons.codingChange } : {}),
    ...(cons.proteinChange ? { proteinChange: cons.proteinChange } : {}),
    ...(gnomadAf !== undefined ? { gnomadAf } : {}),
    ...(gnomadAc !== undefined ? { gnomadAc } : {}),
    ...(gnomadAn !== undefined ? { gnomadAn } : {}),
    ...(gnomadVersion ? { gnomadVersion } : {}),
    ...(revelScore !== undefined ? { revelScore } : {}),
    ...(amScore !== undefined ? { amScore } : {}),
    ...(amPred ? { amPred } : {}),
    ...(bayesDelScore !== undefined ? { bayesDelScore, bayesDelModel: 'noAF' as const } : {}),
    ...(bayesDelPred ? { bayesDelPred } : {}),
    ...(spliceAiScore !== undefined ? { spliceAiScore } : {}),
    ...(spliceAiPred ? { spliceAiPred } : {}),
    ...(acmgClassification ? { acmgClassification } : {}),
    ...(acmgCriteria ? { acmgCriteria } : {}),
    ...(clinvarSignificance ? { clinvarSignificance } : {}),
    ...(clinvarReview ? { clinvarReview } : {}),
  };
}

/**
 * Fetches variant annotations from GeneBe `/v1/variant` for concrete genomic coordinates.
 */
export async function resolveGeneBeVariant(
  chrom: string,
  pos: string | number,
  ref: string,
  alt: string,
  build: GenomeBuild,
  performFetch: PerformFetch,
  authHeader?: string,
  preferredTranscript?: string,
  expectedCodingChange?: string,
): Promise<Partial<EnrichmentData>> {
  const cleanChr = chrom.trim().replace(/^chr/i, '').toUpperCase();
  const normChr = cleanChr === 'M' ? 'MT' : cleanChr;
  const genome = build === 'GRCh37' ? 'hg19' : 'hg38';
  const url = `${GENEBE_BASE}/v1/variant?chr=${encodeURIComponent(normChr)}&pos=${encodeURIComponent(String(pos))}&ref=${encodeURIComponent(ref.toUpperCase())}&alt=${encodeURIComponent(alt.toUpperCase())}&genome=${genome}`;
  const data = await performFetch(url, { headers: buildHeaders(authHeader) });
  return parseGeneBeVariant(data, build, preferredTranscript, expectedCodingChange);
}

/**
 * Verifies user-supplied GeneBe email + API key via `/api-public/v1/whoami`.
 */
export async function verifyGeneBeAccount(
  email: string,
  apiKey: string,
): Promise<GeneBeWhoAmIResult> {
  const url = `${GENEBE_BASE}/v1/whoami`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  const auth = email.trim() && apiKey.trim() ? buildBasicAuthHeader(email, apiKey) : undefined;
  if (auth) {
    headers.Authorization = auth;
  }

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
    const response = await new Promise<{ success: boolean; data?: any; error?: string }>((resolve) => {
      chrome.runtime.sendMessage({ type: 'FETCH_VARIANT_ENRICHMENT', url, headers }, (res) => {
        const err = chrome.runtime?.lastError;
        if (err) resolve({ success: false, error: err.message });
        else resolve(res || { success: false, error: 'No response from background worker' });
      });
    });
    if (!response.success) {
      throw new Error(response.error || 'Failed to verify GeneBe credentials');
    }
    const d = response.data || {};
    return {
      authenticated: Boolean(d.account_id || d.login),
      identifier: String(d.identifier || d.ip || ''),
      accountPlan: typeof d.account_plan === 'string' ? d.account_plan : null,
      login: typeof d.login === 'string' ? d.login : null,
      requestsGetVariant: typeof d.requests_get_variant === 'number' ? d.requests_get_variant : null,
    };
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`GeneBe verification failed (${res.status})`);
  }
  const d = await res.json();
  return {
    authenticated: Boolean(d.account_id || d.login),
    identifier: String(d.identifier || d.ip || ''),
    accountPlan: typeof d.account_plan === 'string' ? d.account_plan : null,
    login: typeof d.login === 'string' ? d.login : null,
    requestsGetVariant: typeof d.requests_get_variant === 'number' ? d.requests_get_variant : null,
  };
}
