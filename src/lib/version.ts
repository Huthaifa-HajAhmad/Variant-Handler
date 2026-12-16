/**
 * Centralized application version and release metadata.
 * Single source of truth for all frontend UI components and badge notifications.
 */

export const APP_VERSION = '2.6.0';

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
      title: '⚡ Next-Gen Enrichment Engine',
      desc: 'Replaced Ensembl VEP, MyVariant.info, and NCBI ALFA with GeneBe, VariantValidator dual-assembly mapping, EMBL-EBI ProtVar, All of Us CDR v8, per-user dbNSFP v5.4c, and UCSC CADD v1.7.',
    },
    {
      title: '🔑 Per-User dbNSFP & API Quotas',
      desc: 'Routes GRCh38 SNVs through Cloudflare CDN permalinks with Auto, Quota Saver, Custom self-hosted HTTPS server + Bearer token, or Off modes alongside personal GeneBe & NCBI ClinVar API keys.',
    },
    {
      title: '🚀 19 Clinical Portals in Launchpad',
      desc: 'Added All of Us Data Browser, EMBL-EBI ProtVar, and dbNSFP v5.4c Launchpad deep links and active-tab content-script autofill.',
    },
    {
      title: '🛡️ Clinical Precision & Privacy Hardening',
      desc: 'Uses VariantValidator + UCSC hg19 sequence-verified point liftover on GRCh37, disambiguates multi-allelic rsIDs, labels gnomAD v4.1 & All of Us provenance, isolates 429 backoff per host, and fails closed on invalid custom endpoints.',
    },
  ],
};
