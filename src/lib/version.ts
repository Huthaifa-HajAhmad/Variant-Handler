/**
 * Centralized application version and release metadata.
 * Single source of truth for all frontend UI components and badge notifications.
 */

export const APP_VERSION = '2.7.0';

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
      title: '🧬 MANE Transcript Ladder & Designation Badge',
      desc: 'Arbitrates transcripts along MANE Select > MANE Plus Clinical > Canonical / RefSeq Select > Alternative (NM_ > ENST > NR_), enforces version-exact transcript pinning and anti-chimera GENE:c. guards, and displays #coding-transcript-badge on Coding Sequence.',
    },
    {
      title: '📡 Dedicated Query Status Card',
      desc: 'Moves live lookup telemetry into a dedicated Query Status card displaying Resolved, Partial, Warning, Ambiguous, Unavailable, No match, Failed, Querying, and Idle states alongside the build readout, borderless provider chain, and Refresh control.',
    },
    {
      title: '🔬 ClinGen SVI Calibrated In Silico Predictors',
      desc: 'Always-expanded single-spine tabular-nums card using Pejaver et al. (2022) calibrated bands for REVEL and CADD v1.7, model-aware BayesDel (noAF vs addAF) thresholds, fail-safe Uncertain handling, and Loading / Unavailable / No data row states.',
    },
    {
      title: '✨ Workbench Alignment, Theme & Accessibility Polish',
      desc: 'Top-aligns ClinVar Status, adds a copyable Gene Symbol without false Live badges, fixes Tailwind v4 dark variant detection for Slate/Emerald dark themes, and hardens PlatformUnavailableModal focus and synchronous Escape dismissal.',
    },
  ],
};
