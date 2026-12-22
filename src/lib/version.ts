/**
 * Centralized application version and release metadata.
 * Single source of truth for all frontend UI components and badge notifications.
 */

import { whatsNewSeenKey } from './storageKeys';

export const APP_VERSION = '2.8.0';

/**
 * Version-scoped localStorage key so every release automatically
 * prompts users with the "✨ New" badge until viewed.
 */
export const WHATS_NEW_STORAGE_KEY = whatsNewSeenKey(APP_VERSION);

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
  date: '2026-12-22',
  highlights: [
    {
      title: '🔒 Clear Data on Close Now Works',
      desc: 'With the setting on, your worklist, history, last variant and lookup cache are removed when the panel closes, and the last variant is never saved to disk. "Clear all stored data" now also forgets the last variant.',
    },
    {
      title: '🧬 Valid HGVS for Copies and OncoKB',
      desc: 'Copied genomic values and OncoKB links now use proper del, ins, dup and delins notation for multi-base changes instead of an internal key format.',
    },
    {
      title: '📤 Cleaner, Safer Exports',
      desc: 'Excel cells are marked as text so values like =HYPERLINK(...) never run as formulas. The empty notes column is gone, and each slide now shows the saved lookup result (rsID, gnomAD, ClinVar).',
    },
    {
      title: '⚡ Fewer Duplicate Lookups & Smoother Updates',
      desc: 'VariantValidator and dbNSFP are no longer queried twice per variant, Refresh no longer leaves a lookup running, and your saved settings move automatically to the new storage names.',
    },
  ],
};
