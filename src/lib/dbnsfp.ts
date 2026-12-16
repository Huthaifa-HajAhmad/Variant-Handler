/**
 * Variant Handler — dbNSFP v5.4c Client (query.dbnsfp.org + Per-User Custom Endpoint)
 *
 * Design principles:
 *   1. Requests originate directly from each user's local browser session.
 *   2. GRCh38 1-bp SNVs hit the Cloudflare CDN-cached `/data/variant/{chr}-{pos}-{ref}-{alt}`
 *      permalink so static lookups consume zero dynamic session quota on dbNSFP.
 *   3. GRCh37 (hg19), rsID, and GENE:p. queries use `POST /api/query` with `genome_build`.
 *   4. Users can switch between Auto (CDN), Quota Saver (`fallback` — only fills missing fields),
 *      Custom self-hosted dbNSFP server + Bearer API key, or Off in Settings.
 */

import { GenomeBuild } from './parser';
import { EnrichmentData, PerformFetch } from './enrichment/types';
import {
  DEFAULT_DBNSFP_BASE_URL,
  UserProviderConfig,
  getEffectiveDbnsfpBaseUrl,
} from './enrichment/providerConfig';

export interface DbnsfpQueryParams {
  chrom?: string;
  pos?: string | number;
  ref?: string;
  alt?: string;
  rsId?: string;
  geneProteinQuery?: string;
  preferredTranscript?: string;
  build: GenomeBuild;
  config: UserProviderConfig;
  performFetch: PerformFetch;
}

export interface DbnsfpResolveResult extends Partial<EnrichmentData> {
  skipped?: boolean;
  ambiguousCandidates?: string[];
}

function parseFirstDelimitedToken(val: unknown): string | undefined {
  if (typeof val === 'string') {
    for (const part of val.split(/[;,|]/)) {
      const clean = part.trim();
      if (clean && clean !== '.') return clean;
    }
    return undefined;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  return undefined;
}

function splitSemicolonParts(val: unknown): string[] {
  return typeof val === 'string' && val.includes(';') ? val.split(';') : [];
}

function isManeSelectToken(tok: string): boolean {
  const clean = tok.trim();
  return clean === 'Select' || clean === 'MANE_Select';
}

function isManePlusToken(tok: string): boolean {
  const clean = tok.trim();
  return clean === 'Plus_Clinical' || clean === 'MANE_Plus_Clinical' || clean === 'Plus Clinical';
}

function getEnstBasePrefix(preferredTranscript?: string): string | undefined {
  const clean = preferredTranscript?.trim().toUpperCase();
  if (!clean || !/^ENST\d+/.test(clean)) return undefined;
  return clean.split('.')[0];
}

function getTranscriptSelection(row: any, preferredTranscript?: string): { index: number; count: number } {
  if (!row || typeof row !== 'object') return { index: 0, count: 1 };
  const maneParts = splitSemicolonParts(row.MANE);
  const canonParts = splitSemicolonParts(row.Ensembl_canonical);
  const txParts = splitSemicolonParts(row.Ensembl_transcriptid);
  const count = Math.max(maneParts.length, canonParts.length, txParts.length, 1);
  if (count <= 1) return { index: 0, count: 1 };

  const prefEnst = getEnstBasePrefix(preferredTranscript);
  if (prefEnst && txParts.length > 0) {
    const prefIdx = txParts.findIndex((p) => p.trim().split('.')[0].toUpperCase() === prefEnst);
    if (prefIdx >= 0) return { index: prefIdx, count };
  }

  if (maneParts.length > 0) {
    const maneIdx = maneParts.findIndex((p) => isManeSelectToken(p));
    if (maneIdx >= 0) return { index: maneIdx, count };
    const manePlusIdx = maneParts.findIndex((p) => isManePlusToken(p));
    if (manePlusIdx >= 0) return { index: manePlusIdx, count };
  }
  if (canonParts.length > 0) {
    const canonIdx = canonParts.findIndex((p) => p.trim() === 'YES');
    if (canonIdx >= 0) return { index: canonIdx, count };
  }
  return { index: 0, count };
}

function pickAlignedToken(val: unknown, sel: { index: number; count: number }): string | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  if (typeof val !== 'string') return undefined;

  if (val.includes(';')) {
    const parts = val.split(';');
    const raw = parts[sel.index]?.trim();
    return raw && raw !== '.' ? raw : undefined;
  }

  return parseFirstDelimitedToken(val);
}

function pickAlignedFloat(val: unknown, sel: { index: number; count: number }): number | undefined {
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  const tok = pickAlignedToken(val, sel);
  if (!tok) return undefined;
  const num = Number(tok);
  return Number.isFinite(num) ? num : undefined;
}

function parseFirstFiniteFloat(val: unknown): number | undefined {
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  if (typeof val === 'string') {
    for (const part of val.split(/[;,|]/)) {
      const clean = part.trim();
      if (!clean || clean === '.') continue;
      const num = Number(clean);
      if (Number.isFinite(num)) return num;
    }
  }
  return undefined;
}

function parseStrictNonNegativeInt(val: unknown): number | undefined {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val >= 0 ? val : undefined;
  }
  const tok = parseFirstDelimitedToken(val);
  if (!tok || !/^\d+$/.test(tok)) return undefined;
  const num = Number(tok);
  return Number.isSafeInteger(num) ? num : undefined;
}

function hasTranscriptFlag(
  val: unknown,
  flagOrMatcher: string | ((tok: string) => boolean),
): boolean {
  if (typeof val !== 'string') return false;
  const pred = typeof flagOrMatcher === 'function' ? flagOrMatcher : (tok: string) => tok === flagOrMatcher;
  return val.split(/[;,|]/).some((p) => pred(p.trim()));
}

function filterRowsByAllele(rows: any[], expectedRef?: string, expectedAlt?: string): any[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const cleanRef = expectedRef?.trim().toUpperCase();
  const cleanAlt = expectedAlt?.trim().toUpperCase();

  if (cleanRef && cleanAlt) {
    return rows.filter(
      (r) =>
        typeof r?.ref === 'string' &&
        r.ref.toUpperCase() === cleanRef &&
        typeof r?.alt === 'string' &&
        r.alt.toUpperCase() === cleanAlt,
    );
  }
  return rows;
}

function pickBestRow(
  rows: any[],
  expectedRef?: string,
  expectedAlt?: string,
  preferCanonical = false,
  preferredTranscript?: string,
): any {
  const filtered = filterRowsByAllele(rows, expectedRef, expectedAlt);
  if (filtered.length === 0) return undefined;

  if (preferCanonical) {
    const prefEnst = getEnstBasePrefix(preferredTranscript);
    const preferred = prefEnst
      ? filtered.find((r) =>
          hasTranscriptFlag(r?.Ensembl_transcriptid, (tok) => tok.split('.')[0].toUpperCase() === prefEnst),
        )
      : undefined;
    const canonical =
      preferred ||
      filtered.find((r) => hasTranscriptFlag(r?.MANE, isManeSelectToken)) ||
      filtered.find((r) => hasTranscriptFlag(r?.MANE, isManePlusToken)) ||
      filtered.find((r) => hasTranscriptFlag(r?.Ensembl_canonical, 'YES'));
    if (canonical) return canonical;
  }
  return filtered[0];
}

function extractRowHgvsg(row: any, build?: GenomeBuild): string | undefined {
  const isHg19 = build === 'GRCh37';
  const rawChr = parseFirstDelimitedToken(isHg19 ? row?.hg19_chr : row?.chr);
  const rawPos = parseFirstDelimitedToken(
    isHg19 ? row?.['hg19_pos(1-based)'] : row?.['pos(1-based)'],
  );
  const rawRef = parseFirstDelimitedToken(row?.ref);
  const rawAlt = parseFirstDelimitedToken(row?.alt);
  if (
    rawChr &&
    rawPos &&
    /^\d+$/.test(rawPos) &&
    rawRef &&
    rawAlt &&
    /^[ACGT]+$/i.test(rawRef) &&
    /^[ACGT]+$/i.test(rawAlt)
  ) {
    return `chr${rawChr.replace(/^chr/i, '')}:g.${rawPos}${rawRef.toUpperCase()}>${rawAlt.toUpperCase()}`;
  }
  return undefined;
}

/** Parses dbNSFP `/data/variant/*` or `/api/query` response tables into EnrichmentData fields. */
export function parseDbnsfpResponse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  opts?: { expectedRef?: string; expectedAlt?: string; build?: GenomeBuild; preferredTranscript?: string },
): DbnsfpResolveResult {
  if (!data || typeof data !== 'object' || data.notfound === true || !data.tabs) {
    return {};
  }

  const tabs = data.tabs;
  if (!opts?.expectedRef || !opts?.expectedAlt) {
    const candRows =
      Array.isArray(tabs.basic_annotation?.rows) && tabs.basic_annotation.rows.length > 0
        ? tabs.basic_annotation.rows
        : Array.isArray(tabs.function_prediction?.rows)
        ? tabs.function_prediction.rows
        : [];
    const distinctAlleles = new Map<string, string>();
    for (const r of candRows) {
      const rRef = parseFirstDelimitedToken(r?.ref)?.toUpperCase();
      const rAlt = parseFirstDelimitedToken(r?.alt)?.toUpperCase();
      if (!rRef || !rAlt) continue;
      const rChr = parseFirstDelimitedToken(opts?.build === 'GRCh37' ? r?.hg19_chr ?? r?.chr : r?.chr);
      const rPos = parseFirstDelimitedToken(
        opts?.build === 'GRCh37' ? r?.['hg19_pos(1-based)'] ?? r?.['pos(1-based)'] : r?.['pos(1-based)'],
      );
      const identityKey = `${rChr || ''}:${rPos || ''}:${rRef}>${rAlt}`;
      const label =
        extractRowHgvsg(r, opts?.build) ||
        (rChr && rPos ? `chr${rChr.replace(/^chr/i, '')}:g.${rPos}${rRef}>${rAlt}` : `${rRef}>${rAlt}`);
      if (!distinctAlleles.has(identityKey)) {
        distinctAlleles.set(identityKey, label);
      }
    }
    if (distinctAlleles.size > 1) {
      return { ambiguousCandidates: Array.from(distinctAlleles.values()) };
    }
  }

  const basic = pickBestRow(
    tabs.basic_annotation?.rows,
    opts?.expectedRef,
    opts?.expectedAlt,
    true,
    opts?.preferredTranscript,
  );
  const fp = pickBestRow(
    tabs.function_prediction?.rows,
    opts?.expectedRef,
    opts?.expectedAlt,
    true,
    opts?.preferredTranscript,
  );
  const af = pickBestRow(tabs.allele_frequency?.rows, opts?.expectedRef, opts?.expectedAlt, false);
  const cv = pickBestRow(tabs.clinvar?.rows, opts?.expectedRef, opts?.expectedAlt, false);

  if (!basic && !fp && !af && !cv) return {};

  const basicSel = getTranscriptSelection(basic, opts?.preferredTranscript);
  const fpSel = getTranscriptSelection(fp, opts?.preferredTranscript);

  const rsRaw = parseFirstDelimitedToken(basic?.rs_dbSNP);
  const rsId = rsRaw && /^rs\d+$/i.test(rsRaw) ? rsRaw.toLowerCase() : undefined;
  const geneSymbol = parseFirstDelimitedToken(basic?.genename ?? fp?.genename);
  const uniprotAccession = pickAlignedToken(basic?.Uniprot_acc, basicSel);
  const hgvsg = basic ? extractRowHgvsg(basic, opts?.build) : undefined;

  const revelScore = pickAlignedFloat(fp?.REVEL_score, fpSel);
  const amScore = pickAlignedFloat(fp?.AlphaMissense_score, fpSel);
  const amPred =
    pickAlignedToken(fp?.AlphaMissense_pred, fpSel) ??
    (amScore === undefined ? pickAlignedToken(basic?.AlphaMissense_pred, basicSel) : undefined);

  const bayesNoAfScore = pickAlignedFloat(fp?.BayesDel_noAF_score, fpSel);
  const bayesNoAfPred = pickAlignedToken(fp?.BayesDel_noAF_pred, fpSel);
  const bayesAddAfScore = bayesNoAfScore === undefined ? pickAlignedFloat(fp?.BayesDel_addAF_score, fpSel) : undefined;
  const bayesAddAfPred = bayesNoAfScore === undefined ? pickAlignedToken(fp?.BayesDel_addAF_pred, fpSel) : undefined;
  const bayesDelScore = bayesNoAfScore ?? bayesAddAfScore;
  const bayesDelPred = bayesNoAfScore !== undefined ? bayesNoAfPred : bayesAddAfPred;
  const bayesDelModel: 'noAF' | 'addAF' | undefined =
    bayesDelScore !== undefined ? (bayesNoAfScore !== undefined ? 'noAF' : 'addAF') : undefined;

  let allOfUsAf: number | undefined;
  let allOfUsAc: number | undefined;
  let allOfUsAn: number | undefined;
  if (af) {
    const parsedAn = parseStrictNonNegativeInt(af.AllofUs_ALL_AN);
    const parsedAc = parseStrictNonNegativeInt(af.AllofUs_ALL_AC);
    const parsedAf = parseFirstFiniteFloat(af.AllofUs_ALL_AF);
    if (parsedAn !== undefined && parsedAn > 0 && parsedAf !== undefined && parsedAf >= 0 && parsedAf <= 1) {
      allOfUsAf = parsedAf;
      if (parsedAc !== undefined && parsedAc <= parsedAn) allOfUsAc = parsedAc;
      allOfUsAn = parsedAn;
    }
  }

  const clinvarIdRaw = parseFirstDelimitedToken(cv?.clinvar_id);
  const clinvarVariationId = clinvarIdRaw && /^\d+$/.test(clinvarIdRaw) ? clinvarIdRaw : undefined;

  return {
    ...(rsId ? { rsId } : {}),
    ...(geneSymbol ? { geneSymbol } : {}),
    ...(uniprotAccession ? { uniprotAccession } : {}),
    ...(hgvsg ? { hgvsg } : {}),
    ...(revelScore !== undefined ? { revelScore } : {}),
    ...(amScore !== undefined ? { amScore } : {}),
    ...(amPred ? { amPred } : {}),
    ...(bayesDelScore !== undefined ? { bayesDelScore, bayesDelModel } : {}),
    ...(bayesDelPred ? { bayesDelPred } : {}),
    ...(allOfUsAf !== undefined ? { allOfUsAf } : {}),
    ...(allOfUsAc !== undefined ? { allOfUsAc } : {}),
    ...(allOfUsAn !== undefined ? { allOfUsAn } : {}),
    ...(clinvarVariationId ? { clinvarVariationId } : {}),
  };
}

/**
 * Queries dbNSFP using Cloudflare-cached static permalinks for GRCh38 SNVs when using
 * the public host, and `POST /api/query` for GRCh37, rsID, or `GENE:p.` queries.
 */
export async function resolveDbnsfp({
  chrom,
  pos,
  ref,
  alt,
  rsId,
  geneProteinQuery,
  preferredTranscript,
  build,
  config,
  performFetch,
}: DbnsfpQueryParams): Promise<DbnsfpResolveResult> {
  if (config.dbnsfpMode === 'off') {
    return { skipped: true };
  }

  const baseUrl = getEffectiveDbnsfpBaseUrl(config);
  if (!baseUrl) {
    throw new Error('Invalid or missing custom dbNSFP server URL in Settings.');
  }
  const isCustom = config.dbnsfpMode === 'custom';
  const customHeaders: Record<string, string> | undefined =
    isCustom && config.dbnsfpApiKey ? { Authorization: `Bearer ${config.dbnsfpApiKey}` } : undefined;
  const useDirectFetch = isCustom && (baseUrl !== DEFAULT_DBNSFP_BASE_URL || Boolean(customHeaders));

  const cleanRef = ref?.trim().toUpperCase();
  const cleanAlt = alt?.trim().toUpperCase();
  const hasConcreteCoords = Boolean(chrom && pos && cleanRef && cleanAlt);
  const isSingleBaseSnv =
    hasConcreteCoords &&
    cleanRef!.length === 1 &&
    cleanAlt!.length === 1 &&
    /^[ACGT]$/.test(cleanRef!) &&
    /^[ACGT]$/.test(cleanAlt!) &&
    cleanRef !== cleanAlt;

  // dbNSFP strictly indexes single-nucleotide variants — skip indels cleanly
  if (hasConcreteCoords && !isSingleBaseSnv) {
    return { skipped: true };
  }

  const normChr = chrom ? chrom.trim().replace(/^chr/i, '').toUpperCase() : '';
  const posStr = pos !== undefined ? String(pos).trim() : '';

  if (isSingleBaseSnv && build === 'GRCh38') {
    const variantId = `${normChr}-${posStr}-${cleanRef}-${cleanAlt}`;
    const url = `${baseUrl}/data/variant/${encodeURIComponent(variantId)}`;
    const data = await performFetch(url, {
      ...(customHeaders ? { headers: customHeaders } : {}),
      directFetch: useDirectFetch,
    });
    return parseDbnsfpResponse(data, {
      expectedRef: cleanRef,
      expectedAlt: cleanAlt,
      build,
      preferredTranscript,
    });
  }

  const queryTerm = isSingleBaseSnv
    ? `${normChr}-${posStr}-${cleanRef}-${cleanAlt}`
    : rsId?.trim() || geneProteinQuery?.trim() || '';

  if (!queryTerm) {
    return { skipped: true };
  }

  const genomeBuild = build === 'GRCh37' ? 'hg19' : 'hg38';
  const url = `${baseUrl}/api/query`;
  const data = await performFetch(url, {
    method: 'POST',
    body: { variants: [queryTerm], genome_build: genomeBuild },
    ...(customHeaders ? { headers: customHeaders } : {}),
    directFetch: useDirectFetch,
  });
  return parseDbnsfpResponse(data, {
    expectedRef: cleanRef,
    expectedAlt: cleanAlt,
    build,
    preferredTranscript,
  });
}
