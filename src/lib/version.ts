/**
 * Centralized application version and release metadata.
 * Single source of truth for all frontend UI components and badge notifications.
 */

export const APP_VERSION = '2.5.0';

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
      title: '⚡ 10x+ Parallel Enrichment Engine',
      desc: 'Fires MyVariant, Ensembl VEP, ClinVar direct, UCSC gnomAD v4, and ALFA concurrently with native hg38 assembly support, progressive streaming, and background payload projection.',
    },
    {
      title: '🎯 Native ClinVar, dbSNP & Portal Autofill',
      desc: 'Targets ClinVar dedicated variant and gene fields with stale-field clearing, emits gnomAD-style /clinvar/search/ and Entrez CPOS queries, and merges live enrichment into active tab autofill.',
    },
    {
      title: '🔍 Single-Pass Highlighting & Truthful Attribution',
      desc: 'Replaces quadratic DOM text scans with a visibility-aware TreeWalker highlighter supporting coding/rsID fallbacks, VCF dash syntax coloring, and accurate multi-provider source badges.',
    },
    {
      title: '🧪 Hardened MV3 Lifecycle & E2E Coverage',
      desc: 'Secures filter-clearing handoffs with nonce registration, guards CNV loading resets and 429 retries, and verifies 459 unit tests plus 11 Playwright extension E2E checks.',
    },
  ],
};
