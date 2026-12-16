/**
 * Variant Handler — ClinVar E-utilities direct layer (R2)
 *
 * Authoritative ClinVar access via NCBI E-utilities. Replaces the MyVariant.info
 * ClinVar snapshot (which lags live ClinVar) and provides genomic coordinates
 * for BOTH GRCh38 and GRCh37 ( ClinVar `variation_loc[]` carries both ) — which
 * also replaces the coordinate-backfill role the static canonical DB used to play.
 *
 * Field coverage (verified live 2026-06-21 against esummary):
 *   - clinical significance + review status  (current — no MyVariant lag)
 *   - genomic coordinates (GRCh38 + GRCh37)  — supports patch releases (e.g. GRCh38.p14)
 *   - dbSNP rsID (via variation_xrefs.db_source === 'dbSNP')
 *   - coding and protein canonical HGVS notations (extracted from record title)
 *
 * All fetches are routed through the background service worker
 * (FETCH_VARIANT_ENRICHMENT message) so they benefit from the domain allowlist
 * and CSP. The `fetchViaBackground` helper abstracts the chrome.runtime vs. dev
 * `fetch` split.
 */
import { GenomeBuild } from './parser';

export interface ClinVarDirectResult {
  clinvarSignificance?: string;
  clinvarReview?: string;
  rcvAccession?: string;
  /** Genomic position for the requested build ( ClinVar variation_loc ). */
  position?: string;
  /** Chromosome for the requested build. */
  chromosome?: string;
  /** dbSNP rsID extracted from variation_xrefs (prefixed with 'rs'). */
  rsId?: string;
  /** True when a ClinVar record exists but has no germline classification. */
  foundUnclassified?: boolean;
  /** ClinVar numeric Variation ID (VCV uid), e.g. "2244506". */
  clinvarVariationId?: string;
  /** Canonical VCV accession from esummary, e.g. "VCV002244506". */
  vcvAccession?: string;
  /** Extracted canonical c. coding sequence change (e.g. c.4135_4137del). */
  codingChange?: string;
  /** Extracted canonical p. protein alteration (e.g. p.Thr1379del). */
  proteinChange?: string;
}

interface ClinVarEsSummaryRecord {
  uid?: string;
  accession?: string;
  title?: string;
  germline_classification?: { description?: string; review_status?: string };
  clinical_impact_classification?: { description?: string };
  supporting_submissions?: { rcv?: string[] };
  variation_set?: Array<{
    variation_loc?: Array<{
      assembly_name?: string;
      chr?: string;
      start?: string;
      stop?: string;
      ref?: string;
      alt?: string;
    }>;
    variation_xrefs?: Array<{ db_source?: string; db_id?: string }>;
  }>;
}

export interface ExpectedGenomicCoord {
  chromosome: string;
  position: string;
  endPosition?: string;
  ref?: string;
  alt?: string;
}

export interface ClinVarDirectOptions {
  performFetch?: (url: string) => Promise<any>;
  build?: GenomeBuild;
  expectedGenomic?: ExpectedGenomicCoord;
  throwOnError?: boolean;
  /** Optional user-supplied NCBI API key raising E-utilities quota from 3 req/s to 10 req/s. */
  ncbiApiKey?: string;
}

const EUTILS_BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';

function appendNcbiApiKey(url: string, apiKey?: string): string {
  const clean = apiKey?.trim();
  if (!clean) return url;
  return `${url}&api_key=${encodeURIComponent(clean)}`;
}

/**
 * Fetch a URL via the background service worker when running as an extension,
 * or via direct fetch in dev. Returns parsed JSON or throws.
 */
async function fetchViaBackground(url: string): Promise<any> {
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
    const response = await new Promise<{ success: boolean; data?: any; error?: string; is429?: boolean; retryAfter?: number }>((resolve) => {
      chrome.runtime.sendMessage({ type: 'FETCH_VARIANT_ENRICHMENT', url }, (res) => {
        const err = chrome.runtime.lastError;
        if (err) resolve({ success: false, error: err.message });
        else resolve(res || { success: false, error: 'No response from background worker' });
      });
    });
    if (!response.success) {
      if (response.is429) {
        const errObj = new Error('Too many requests') as any;
        errObj.is429 = true;
        errObj.retryAfter = response.retryAfter;
        throw errObj;
      }
      throw new Error(response.error || 'ClinVar direct fetch failed');
    }
    return response.data;
  }
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (res.status === 429) {
    const retryAfterHeader = res.headers.get('Retry-After');
    const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 5;
    const errObj = new Error('Too many requests') as any;
    errObj.is429 = true;
    errObj.retryAfter = isNaN(retryAfter) ? 5 : retryAfter;
    throw errObj;
  }
  if (!res.ok) throw new Error(`ClinVar E-utilities error ${res.status}: ${res.statusText}`);
  return await res.json();
}

/**
 * Search ClinVar for a variant by dbSNP rsID (e.g. "rs121913529" or "121913529").
 * Returns the first ClinVar variation ID (VCV uid), or null if no match.
 */
export async function searchClinVarByRsId(
  rsId: string,
  options?: ClinVarDirectOptions,
): Promise<string | null> {
  const fetcher = options?.performFetch ?? fetchViaBackground;
  const clean = rsId.trim().toLowerCase();
  const rsWithPrefix = clean.startsWith('rs') ? clean : `rs${clean}`;
  if (!/^rs\d+$/i.test(rsWithPrefix)) return null;

  // Try 1: Exact quoted rsID term
  const term = `"${rsWithPrefix}"`;
  const url = appendNcbiApiKey(
    `${EUTILS_BASE}/esearch.fcgi?db=clinvar&term=${encodeURIComponent(term)}&retmode=json&retmax=1`,
    options?.ncbiApiKey,
  );
  let try1Err: unknown = null;
  try {
    const data = await fetcher(url);
    const ids = data?.esearchresult?.idlist;
    if (Array.isArray(ids) && ids.length > 0) return String(ids[0]);
  } catch (err: any) {
    if (err?.name === 'AbortError' || err?.is429) throw err;
    try1Err = err;
    console.warn('[VariantHandler] ClinVar exact rsID search failed:', err);
  }

  // Try 2: Unquoted rsID term fallback
  const fallbackUrl = appendNcbiApiKey(
    `${EUTILS_BASE}/esearch.fcgi?db=clinvar&term=${encodeURIComponent(rsWithPrefix)}&retmode=json&retmax=1`,
    options?.ncbiApiKey,
  );
  try {
    const data = await fetcher(fallbackUrl);
    const ids = data?.esearchresult?.idlist;
    if (Array.isArray(ids) && ids.length > 0) return String(ids[0]);
    if (try1Err && options?.throwOnError) throw try1Err;
  } catch (err: any) {
    if (err?.name === 'AbortError' || err?.is429) throw err;
    console.warn('[VariantHandler] ClinVar fallback rsID search failed:', err);
    if (options?.throwOnError) throw err;
  }

  return null;
}

async function searchClinVarIdsByHgvs(
  hgvs: string,
  options?: ClinVarDirectOptions,
): Promise<string[]> {
  const fetcher = options?.performFetch ?? fetchViaBackground;
  const clean = hgvs.trim();
  if (/^rs\d+$/i.test(clean)) {
    const rsMatch = await searchClinVarByRsId(clean, options);
    return rsMatch ? [rsMatch] : [];
  }
  const colonIdx = clean.indexOf(':');
  if (colonIdx < 0) return [];
  const accession = clean.slice(0, colonIdx).trim();
  const change = clean.slice(colonIdx + 1).trim();
  if (!accession || !change) return [];

  const isGenomicChr = /^chr/i.test(accession) && /^g\./i.test(change);

  // Try 1: Exact quoted accession:change term (single-hop build-scoped OR for chr genomic HGVSg)
  let term = `"${accession}:${change}"`;
  if (isGenomicChr) {
    const rawChrom = accession.replace(/^chr/i, '');
    const chrom = rawChrom.toUpperCase() === 'M' ? 'MT' : rawChrom;
    const posMatch = change.match(/^g\.(\d+)/i);
    const posField = options?.build === 'GRCh37' ? 'CHRPOS37' : 'CHRPOS38';
    const posClause = posMatch && chrom !== 'MT' ? ` AND ${posMatch[1]}[${posField}]` : '';
    term = `("${accession}:${change}") OR ("${change}" AND ${chrom}[CHR]${posClause})`;
  }
  const retmax = isGenomicChr ? 5 : 1;
  const url = appendNcbiApiKey(
    `${EUTILS_BASE}/esearch.fcgi?db=clinvar&term=${encodeURIComponent(term)}&retmode=json&retmax=${retmax}`,
    options?.ncbiApiKey,
  );
  let try1Err: unknown = null;
  try {
    const data = await fetcher(url);
    const ids = data?.esearchresult?.idlist;
    if (Array.isArray(ids) && ids.length > 0) return ids.map((id: any) => String(id));
    if (isGenomicChr) return [];
  } catch (err: any) {
    if (err?.name === 'AbortError' || err?.is429) throw err;
    try1Err = err;
    console.warn('[VariantHandler] ClinVar exact HGVS search failed:', err);
    if (isGenomicChr) {
      if (options?.throwOnError) throw err;
      return [];
    }
  }

  // Try 2: Fallback to "Accession" AND "change" (strip c., p., or g. prefix), combined with stripped-chr if applicable
  const changeWithoutPrefix = change.replace(/^[cpg]\./i, '');
  let fallbackTerm = `"${accession}" AND "${changeWithoutPrefix}"`;
  if (/^chr/i.test(accession)) {
    const chrom = accession.replace(/^chr/i, '');
    fallbackTerm = `(${fallbackTerm}) OR "${chrom}:${change}"`;
  }
  const fallbackUrl = appendNcbiApiKey(
    `${EUTILS_BASE}/esearch.fcgi?db=clinvar&term=${encodeURIComponent(fallbackTerm)}&retmode=json&retmax=1`,
    options?.ncbiApiKey,
  );
  try {
    const data = await fetcher(fallbackUrl);
    const ids = data?.esearchresult?.idlist;
    if (Array.isArray(ids) && ids.length > 0) return ids.map((id: any) => String(id));
    if (try1Err && options?.throwOnError) throw try1Err;
  } catch (err: any) {
    if (err?.name === 'AbortError' || err?.is429) throw err;
    console.warn('[VariantHandler] ClinVar fallback HGVS search failed:', err);
    if (options?.throwOnError) throw err;
  }

  return [];
}

/**
 * Search ClinVar for a variant by HGVS notation. Returns the first ClinVar
 * variation ID (VCV uid), or null if no match.
 */
export async function searchClinVarByHgvs(
  hgvs: string,
  options?: ClinVarDirectOptions,
): Promise<string | null> {
  const ids = await searchClinVarIdsByHgvs(hgvs, options);
  return ids[0] ?? null;
}

function normClinVarChr(chr?: string): string {
  const stripped = (chr || '').trim().replace(/^chr/i, '').toUpperCase();
  return stripped === 'M' ? 'MT' : stripped;
}

function isTargetAssemblyMatch(assemblyName: string, targetAssembly: string): boolean {
  return (
    assemblyName === targetAssembly ||
    assemblyName.startsWith(targetAssembly) ||
    assemblyName.includes(targetAssembly)
  );
}

function matchesExpectedGenomic(
  rec: ClinVarEsSummaryRecord,
  targetAssembly: string,
  expected: ExpectedGenomicCoord,
): boolean {
  const expChr = normClinVarChr(expected.chromosome);
  const expStop = expected.endPosition ?? expected.position;

  if (expected.ref && expected.alt && typeof rec.title === 'string') {
    const gTitleRegex = new RegExp(`:g\\.${expected.position}([ACGTN]+)>([ACGTN]+)`, 'i');
    const gMatch = rec.title.match(gTitleRegex);
    if (
      gMatch &&
      (gMatch[1].toUpperCase() !== expected.ref.toUpperCase() ||
        gMatch[2].toUpperCase() !== expected.alt.toUpperCase())
    ) {
      return false;
    }
  }

  for (const vs of rec.variation_set ?? []) {
    for (const loc of vs.variation_loc ?? []) {
      const assembly = loc.assembly_name || '';
      const locChr = normClinVarChr(loc.chr);
      const assemblyOk =
        isTargetAssemblyMatch(assembly, targetAssembly) ||
        (expChr === 'MT' && locChr === 'MT');
      if (!assemblyOk) continue;
      if (locChr !== expChr) continue;
      if (loc.start !== expected.position) continue;
      if (loc.stop && loc.stop !== expStop) continue;
      if (loc.ref && expected.ref && loc.ref.toUpperCase() !== expected.ref.toUpperCase()) continue;
      if (loc.alt && expected.alt && loc.alt.toUpperCase() !== expected.alt.toUpperCase()) continue;
      return true;
    }
  }
  return false;
}

/**
 * Fetch the ClinVar variation summary for a VCV uid (or comma-separated candidate
 * uids) and extract the fields the enrichment layer needs for the requested genome build.
 */
export async function fetchClinVarSummary(
  vcvId: string,
  build: GenomeBuild,
  options?: ClinVarDirectOptions,
): Promise<ClinVarDirectResult> {
  const fetcher = options?.performFetch ?? fetchViaBackground;
  const candidateIds = vcvId
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (candidateIds.length === 0) return {};

  const url = appendNcbiApiKey(
    `${EUTILS_BASE}/esummary.fcgi?db=clinvar&id=${encodeURIComponent(candidateIds.join(','))}&retmode=json`,
    options?.ncbiApiKey,
  );
  const data = await fetcher(url);

  const targetAssembly = build === 'GRCh37' ? 'GRCh37' : 'GRCh38';
  let rec: ClinVarEsSummaryRecord | undefined;
  let matchedId = '';
  for (const cid of candidateIds) {
    const candidateRec: ClinVarEsSummaryRecord | undefined = data?.result?.[cid];
    if (!candidateRec) continue;
    if (options?.expectedGenomic && !matchesExpectedGenomic(candidateRec, targetAssembly, options.expectedGenomic)) {
      continue;
    }
    rec = candidateRec;
    matchedId = cid;
    break;
  }
  if (!rec) return {};

  const result: ClinVarDirectResult = {};
  const uidRaw = (typeof rec.uid === 'string' && rec.uid) || matchedId;
  if (/^\d+$/.test(uidRaw)) {
    result.clinvarVariationId = uidRaw;
  }
  if (typeof rec.accession === 'string' && /^VCV\d+/i.test(rec.accession)) {
    result.vcvAccession = rec.accession;
  }

  // Extract c. coding change and p. protein alteration from title if present
  if (typeof rec.title === 'string' && rec.title) {
    const cMatch = rec.title.match(/:(c\.[0-9A-Za-z+_*\-]+(?:delins|del|ins|dup|inv|>)[A-Za-z0-9_]*)/i);
    if (cMatch) {
      result.codingChange = cMatch[1];
    }
    const pMatch = rec.title.match(/\((p\.[A-Za-z0-9_*?]+)\)/i);
    if (pMatch) {
      result.proteinChange = pMatch[1];
    }
  }

  // Clinical significance + review status (prefer germline; fall back to clinical-impact)
  const gc = rec.germline_classification;
  if (gc) {
    if (typeof gc.description === 'string' && gc.description) {
      result.clinvarSignificance = gc.description;
    }
    if (typeof gc.review_status === 'string' && gc.review_status) {
      result.clinvarReview = gc.review_status;
    }
  }
  if (!result.clinvarSignificance && rec.clinical_impact_classification?.description) {
    result.clinvarSignificance = rec.clinical_impact_classification.description;
  }
  if (!result.clinvarSignificance) {
    result.foundUnclassified = true;
  }

  // RCV accession (first supporting RCV)
  const rcvs = rec.supporting_submissions?.rcv;
  if (Array.isArray(rcvs) && rcvs.length > 0) {
    result.rcvAccession = rcvs[0];
  }

  // Genomic coordinates for the requested build + dbSNP rsID
  for (const vs of rec.variation_set ?? []) {
    // dbSNP rsID
    if (!result.rsId) {
      for (const xr of vs.variation_xrefs ?? []) {
        if (xr.db_source === 'dbSNP' && typeof xr.db_id === 'string') {
          result.rsId = xr.db_id.startsWith('rs') ? xr.db_id : `rs${xr.db_id}`;
          break;
        }
      }
    }
    // Coordinates for the requested build (relaxed to match patch releases e.g. GRCh38.p14)
    if (!result.position) {
      for (const loc of vs.variation_loc ?? []) {
        const assembly = loc.assembly_name || '';
        if (isTargetAssemblyMatch(assembly, targetAssembly) && loc.chr && loc.start) {
          result.chromosome = loc.chr.replace(/^chr/i, '');
          result.position = loc.start;
          break;
        }
      }
    }
    if (result.rsId && result.position) break;
  }

  return result;
}

/**
 * One-shot helper: search by HGVS, HGVSg, or rsID then fetch the summary.
 */
export async function resolveClinVarDirect(
  query: string,
  build: GenomeBuild,
  options?: ClinVarDirectOptions,
): Promise<ClinVarDirectResult> {
  try {
    const clean = query.trim();
    let expectedGenomic = options?.expectedGenomic;
    if (!expectedGenomic) {
      const gMatch = clean.match(
        /^chr(2[0-2]|1[0-9]|[1-9]|X|Y|MT|M):g\.(\d+)(?:_(\d+))?(?:([ACGTN]+)>([ACGTN]+))?/i,
      );
      if (gMatch) {
        const pos = gMatch[2];
        const ref = gMatch[4];
        const alt = gMatch[5];
        const endPosition =
          gMatch[3] || (ref && ref.length > 1 ? String(Number(pos) + ref.length - 1) : pos);
        expectedGenomic = {
          chromosome: gMatch[1],
          position: pos,
          endPosition,
          ...(ref ? { ref } : {}),
          ...(alt ? { alt } : {}),
        };
      }
    }

    const mergedOpts: ClinVarDirectOptions = {
      ...options,
      build: options?.build ?? build,
      ...(expectedGenomic ? { expectedGenomic } : {}),
    };

    if (/^rs\d+$/i.test(clean)) {
      const vcvId = await searchClinVarByRsId(clean, mergedOpts);
      if (!vcvId) return {};
      return await fetchClinVarSummary(vcvId, build, mergedOpts);
    }

    const candidateIds = await searchClinVarIdsByHgvs(clean, mergedOpts);
    if (candidateIds.length === 0) return {};
    return await fetchClinVarSummary(candidateIds.join(','), build, mergedOpts);
  } catch (err: any) {
    if (err?.name === 'AbortError' || err?.is429 || options?.throwOnError) throw err;
    console.warn('[VariantHandler] ClinVar direct resolution failed:', err);
    return {};
  }
}
