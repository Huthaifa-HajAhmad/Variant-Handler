/**
 * Centralized application version and release metadata.
 * Single source of truth for all frontend UI components and badge notifications.
 */

export const APP_VERSION = '2.5.1';

/**
 * Version-scoped localStorage key so every release automatically
 * prompts users with the "✨ New" badge until viewed.
 */
export const WHATS_NEW_STORAGE_KEY = `variantstream_whats_new_seen_v${APP_VERSION}`;

export interface ReleaseFeature {
  title: string;
  desc: string;
}

export interface ReleaseNote {
  version: string;
  date: string;
  highlights: ReleaseFeature[];
}

export const LATEST_RELEASE: ReleaseNote = {
  version: APP_VERSION,
  date: '2026-12-16',
  highlights: [
    {
      title: '🧬 Minus-Strand VEP Fix',
      desc: 'Requests vcf_string=1 and reverse-complements minus-strand Ensembl VEP alleles so minus-strand genes (such as ADGRL1, BRAF, BRCA1) map to true forward-strand genomic coordinates, gnomAD, and MyVariant predictors.',
    },
    {
      title: '🎯 Direct ClinVar VCV & RefSeq Routing',
      desc: 'Routes ClinVar lookups straight to /clinvar/variation/<UID>/ when matched live, converts genomic SNVs/MNVs to assembly-exact RefSeq NC_ HGVSg on /clinvar/?term=, and splits gene + c. change across the 3-box search form to bypass ClinVar [VARNAME] and hyphen-splitting failures.',
    },
    {
      title: '🔬 Offline Parenthesized Gene Extraction',
      desc: 'Extracts parenthesized HGNC gene symbols from ClinVar labels such as NM_014921.5(ADGRL1):c.4201A>G immediately in the local parser while ignoring genome build annotations.',
    },
    {
      title: '📊 Accurate gnomAD vs. ALFA Status',
      desc: 'Decouples transient NCBI ALFA HTTP 502 errors from the gnomAD (AC/AN) card so empty gnomAD lookups honestly show Not found in gnomAD and core results remain cached.',
    },
  ],
};
