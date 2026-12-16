/**
 * Projects oversized upstream JSON payloads down to the minimal fields
 * consumed by the sidepanel before sending them across Chrome extension IPC.
 */

const DBNSFP_TAB_KEEP_COLUMNS: Record<string, readonly string[]> = {
  basic_annotation: [
    'chr',
    'pos(1-based)',
    'ref',
    'alt',
    'hg19_chr',
    'hg19_pos(1-based)',
    'aaref',
    'aaalt',
    'rs_dbSNP',
    'genename',
    'Ensembl_transcriptid',
    'Uniprot_acc',
    'HGVSc_VEP',
    'HGVSp_VEP',
    'MANE',
    'Ensembl_canonical',
    'AlphaMissense_pred',
  ],
  allele_frequency: [
    'chr',
    'pos(1-based)',
    'ref',
    'alt',
    'AllofUs_ALL_AC',
    'AllofUs_ALL_AN',
    'AllofUs_ALL_AF',
    'AllofUs_POPMAX_AF',
    'AllofUs_POPMAX_AC',
    'AllofUs_POPMAX_AN',
  ],
  function_prediction: [
    'chr',
    'pos(1-based)',
    'ref',
    'alt',
    'genename',
    'Ensembl_transcriptid',
    'MANE',
    'Ensembl_canonical',
    'REVEL_score',
    'AlphaMissense_score',
    'AlphaMissense_pred',
    'BayesDel_noAF_score',
    'BayesDel_noAF_pred',
    'BayesDel_addAF_score',
    'BayesDel_addAF_pred',
  ],
  clinvar: ['chr', 'pos(1-based)', 'ref', 'alt', 'clinvar_id', 'clinvar_clnsig', 'clinvar_review'],
};

function pickFields(row: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined && row[key] !== null) {
      out[key] = row[key];
    }
  }
  return out;
}

/** Returns true when a transcript annotation flag is boolean true or a non-empty string. */
function hasTranscriptFlagValue(val: unknown): boolean {
  return val === true || (typeof val === 'string' && val.trim().length > 0);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function projectEnrichmentPayload(hostname: string, pathname: string, data: any): any {
  if (!data || typeof data !== 'object') return data;

  // 1. dbNSFP (/data/variant/* or /api/query)
  if (
    hostname === 'query.dbnsfp.org' &&
    (pathname.startsWith('/data/variant/') || pathname === '/api/query') &&
    data.tabs &&
    typeof data.tabs === 'object'
  ) {
    const projectedTabs: Record<string, { rows: Record<string, unknown>[] }> = {};
    for (const [tabName, keepCols] of Object.entries(DBNSFP_TAB_KEEP_COLUMNS)) {
      const tab = data.tabs[tabName];
      const rows = Array.isArray(tab?.rows)
        ? tab.rows
            .filter((r: unknown): r is Record<string, unknown> => typeof r === 'object' && r !== null)
            .map((r: Record<string, unknown>) => pickFields(r, keepCols))
        : [];
      projectedTabs[tabName] = { rows };
    }
    return {
      ...(data.variant !== undefined ? { variant: data.variant } : {}),
      ...(data.build !== undefined ? { build: data.build } : {}),
      ...(data.dataset !== undefined ? { dataset: data.dataset } : {}),
      ...(data.query_id !== undefined ? { query_id: data.query_id } : {}),
      ...(data.message !== undefined ? { message: data.message } : {}),
      ...(data.detail !== undefined ? { detail: data.detail } : {}),
      tabs: projectedTabs,
    };
  }

  // 2. GeneBe (/cloud/api-public/v1/variant)
  if (
    hostname === 'api.genebe.net' &&
    pathname === '/cloud/api-public/v1/variant' &&
    Array.isArray(data.variants)
  ) {
    return {
      ...(data.message !== undefined ? { message: data.message } : {}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      variants: data.variants.map((v: any) => ({
        chr: v.chr,
        pos: v.pos,
        ref: v.ref,
        alt: v.alt,
        gene_symbol: v.gene_symbol,
        transcript: v.transcript,
        dbsnp: v.dbsnp,
        gnomad_genomes_af: v.gnomad_genomes_af,
        gnomad_genomes_ac: v.gnomad_genomes_ac,
        gnomad_genomes_an: v.gnomad_genomes_an,
        gnomad_genomes_filter: v.gnomad_genomes_filter,
        gnomad_exomes_af: v.gnomad_exomes_af,
        gnomad_exomes_ac: v.gnomad_exomes_ac,
        gnomad_exomes_an: v.gnomad_exomes_an,
        gnomad_exomes_filter: v.gnomad_exomes_filter,
        revel_score: v.revel_score,
        alphamissense_score: v.alphamissense_score,
        alphamissense_prediction: v.alphamissense_prediction,
        bayesdelnoaf_score: v.bayesdelnoaf_score,
        bayesdelnoaf_prediction: v.bayesdelnoaf_prediction,
        spliceai_max_score: v.spliceai_max_score,
        spliceai_max_prediction: v.spliceai_max_prediction,
        acmg_classification: v.acmg_classification,
        acmg_criteria: v.acmg_criteria,
        clinvar_classification: v.clinvar_classification,
        clinvar_review_status: v.clinvar_review_status,
        consequences: Array.isArray(v.consequences)
          ? [...v.consequences]
              .sort((a: any, b: any) => {
                const rank = (c: any) =>
                  (hasTranscriptFlagValue(c?.mane_select) ? 64 : 0) +
                  (hasTranscriptFlagValue(c?.mane_plus) || hasTranscriptFlagValue(c?.mane_plus_clinical)
                    ? 32
                    : 0) +
                  (c?.canonical === true ? 16 : 0) +
                  (typeof c?.transcript === 'string' && c.transcript.startsWith('NM_') ? 8 : 0) +
                  (typeof c?.transcript === 'string' && c.transcript.startsWith('ENST') ? 4 : 0) +
                  (typeof c?.transcript === 'string' && c.transcript.startsWith('NR_') ? 2 : 0) +
                  (c?.protein_coding === true || c?.biotype === 'protein_coding' ? 1 : 0);
                return rank(b) - rank(a);
              })
              .slice(0, 250)
              .map((c: any) => ({
                gene_symbol: c.gene_symbol,
                transcript: c.transcript,
                feature: c.feature,
                hgvs_c: c.hgvs_c,
                hgvs_p: c.hgvs_p,
                mane_select: c.mane_select,
                mane_plus: c.mane_plus,
                mane_plus_clinical: c.mane_plus_clinical,
                canonical: c.canonical,
                protein_coding: c.protein_coding,
                biotype: c.biotype,
              }))
          : undefined,
        acmg_by_gene: Array.isArray(v.acmg_by_gene)
          ? [...v.acmg_by_gene]
              .sort((a: any, b: any) => {
                const rank = (g: any) => (typeof g?.transcript === 'string' && g.transcript.startsWith('NM_') ? 1 : 0);
                return rank(b) - rank(a);
              })
              .slice(0, 10)
              .map((g: any) => ({
                gene_symbol: g.gene_symbol,
                transcript: g.transcript,
                hgvs_c: g.hgvs_c,
                hgvs_p: g.hgvs_p,
                verdict: g.verdict,
                criteria: g.criteria,
              }))
          : undefined,
      })),
    };
  }

  return data;
}
