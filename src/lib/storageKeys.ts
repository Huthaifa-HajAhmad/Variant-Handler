/**
 * Variant Handler — Storage Keys & Legacy Migration
 *
 * Every key the side panel saves in browser storage lives here, so a rename or
 * an audit touches one file. Keys share the `variant_handler_` prefix.
 *
 * Releases up to v2.7.0 used the old project name as the prefix
 * (`variantstream_`). The migration below runs once at start-up and moves
 * those saved values to the new names, so users keep their worklist, history,
 * theme and settings.
 */

const PREFIX = 'variant_handler_';
const LEGACY_PREFIX = 'variantstream_';

export const STORAGE_KEYS = {
  // Side panel localStorage
  worklist: `${PREFIX}sidepanel_queue`,
  history: `${PREFIX}sidepanel_history`,
  historyCap: `${PREFIX}history_cap`,
  themeId: `${PREFIX}theme_id`,
  lastDarkThemeId: `${PREFIX}last_dark_theme_id`,
  genomeBuild: `${PREFIX}genome_build`,
  liveEnrichmentEnabled: `${PREFIX}live_enrichment_enabled`,
  clearOnClose: `${PREFIX}clear_on_close`,
  providerConfig: `${PREFIX}provider_config_v1`,
  /** Enrichment cache: chrome.storage.session in the extension, localStorage in dev. */
  enrichmentCache: `${PREFIX}enrichment_cache_v11`,
  // chrome.storage.local: restores the last variant when the panel reopens
  activeInput: `${PREFIX}active_input`,
} as const;

/** Version-scoped key, so each release shows the "New" badge once. */
export function whatsNewSeenKey(version: string): string {
  return `${PREFIX}whats_new_seen_v${version}`;
}

/** Deletes the saved active variant, so it is not restored when the panel reopens. */
export function forgetSavedActiveInput(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return Promise.resolve();
  return chrome.storage.local.remove(STORAGE_KEYS.activeInput).catch(() => {});
}

/**
 * Moves every `variantstream_*` localStorage value to its `variant_handler_*`
 * name. A value already saved under the new name wins. Synchronous, so it can
 * run before React reads any setting.
 */
export function migrateLegacyLocalStorage(storage: Storage = localStorage): void {
  // The old lookup cache can be large and is rebuilt on demand. Copying it
  // would briefly need twice its space and could hit the storage quota, which
  // throws before the panel renders. So it is deleted, not moved, and first.
  storage.removeItem(`${LEGACY_PREFIX}enrichment_cache_v11`);
  const legacyKeys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(LEGACY_PREFIX)) legacyKeys.push(key);
  }
  for (const legacyKey of legacyKeys) {
    const newKey = PREFIX + legacyKey.slice(LEGACY_PREFIX.length);
    const value = storage.getItem(legacyKey);
    storage.removeItem(legacyKey);
    if (value === null || storage.getItem(newKey) !== null) continue;
    // Removing the old copy first frees its space. If the value still does not
    // fit (the new name is longer), put it back under the old name: it fits
    // there, the panel still opens, and the next start tries again.
    try {
      storage.setItem(newKey, value);
    } catch {
      storage.setItem(legacyKey, value);
    }
  }
}

/**
 * Old chrome.storage values. Only the active input was ever read back; the
 * rest were write-only copies of variant data that nothing used, so they are
 * deleted rather than moved. `variantHandlerPanelOpen` was write-only too.
 */
const LEGACY_LOCAL_ACTIVE_INPUT = `${LEGACY_PREFIX}active_input`;
const LEGACY_LOCAL_KEYS = [
  LEGACY_LOCAL_ACTIVE_INPUT,
  `${LEGACY_PREFIX}active_gene`,
  `${LEGACY_PREFIX}active_protein`,
  `${LEGACY_PREFIX}resolved_hgvsg`,
  `${LEGACY_PREFIX}resolved_transcript`,
  `${LEGACY_PREFIX}resolved_coding_change`,
  `${LEGACY_PREFIX}live_enrichment_enabled`,
  `${LEGACY_PREFIX}genome_build`,
  `${LEGACY_PREFIX}provider_config_v1`,
  'variantHandlerPanelOpen',
];
const LEGACY_SESSION_KEYS = [`${LEGACY_PREFIX}enrichment_cache_v11`];

let chromeMigration: Promise<void> | null = null;

async function runChromeMigration(): Promise<void> {
  const local = chrome.storage.local;
  const saved = await local.get([LEGACY_LOCAL_ACTIVE_INPUT, STORAGE_KEYS.activeInput]);
  const legacyInput = saved[LEGACY_LOCAL_ACTIVE_INPUT];
  if (typeof legacyInput === 'string' && saved[STORAGE_KEYS.activeInput] === undefined) {
    await local.set({ [STORAGE_KEYS.activeInput]: legacyInput });
  }
  await local.remove(LEGACY_LOCAL_KEYS);
  await chrome.storage.session?.remove(LEGACY_SESSION_KEYS);
}

/**
 * Migrates the extension's chrome.storage areas once per page. Callers that
 * read chrome.storage.local await this first. Failures are logged, not thrown:
 * a failed migration must never block the panel from loading.
 */
export function migrateLegacyChromeStorage(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return Promise.resolve();
  chromeMigration ??= runChromeMigration().catch((err) => {
    console.warn('[VariantHandler] Legacy storage migration failed:', err);
  });
  return chromeMigration;
}

/** Lets tests run the chrome.storage migration again with fresh mocks. */
export function _resetChromeMigrationForTests(): void {
  chromeMigration = null;
}
