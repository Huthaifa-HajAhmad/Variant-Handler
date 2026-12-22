// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import {
  STORAGE_KEYS,
  migrateLegacyLocalStorage,
  migrateLegacyChromeStorage,
  _resetChromeMigrationForTests,
} from '../lib/storageKeys';
import { clearAllSavedData } from '../sidepanel/hooks/useSidepanelPreferences';
import { useSidepanelStateSync } from '../sidepanel/hooks/useSidepanelStateSync';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/** A tiny in-memory stand-in for one chrome.storage area. */
function createArea(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial));
  return {
    data,
    get: vi.fn(async (keys?: string | string[] | null) => {
      const list = keys == null ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) if (data.has(k)) out[k] = data.get(k);
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    }),
  };
}

function installChrome(local: ReturnType<typeof createArea>, session = createArea()) {
  (globalThis as any).chrome = {
    storage: { local, session },
    runtime: { id: 'test', connect: () => ({ onDisconnect: { addListener() {} }, disconnect() {} }) },
  };
}

/** A Storage stand-in with a small quota, like a browser near its limit. */
function createQuotaStorage(quota: number): Storage {
  const data = new Map<string, string>();
  const used = () => [...data].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (used() - (data.has(k) ? k.length + data.get(k)!.length : 0) + k.length + v.length > quota) {
        throw new Error('QuotaExceededError');
      }
      data.set(k, v);
    },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => data.clear(),
  } as Storage;
}

describe('legacy storage migration (variantstream_* → variant_handler_*)', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetChromeMigrationForTests();
  });
  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('moves every legacy localStorage value to its new key and removes the old one', () => {
    localStorage.setItem('variantstream_sidepanel_queue', '[{"id":"1"}]');
    localStorage.setItem('variantstream_sidepanel_history', '["chr7:g.1A>T"]');
    localStorage.setItem('variantstream_theme_id', 'light-clean');
    localStorage.setItem('variantstream_provider_config_v1', '{"ncbiApiKey":"k"}');
    localStorage.setItem('unrelated_key', 'keep');

    migrateLegacyLocalStorage();

    expect(localStorage.getItem(STORAGE_KEYS.worklist)).toBe('[{"id":"1"}]');
    expect(localStorage.getItem(STORAGE_KEYS.history)).toBe('["chr7:g.1A>T"]');
    expect(localStorage.getItem(STORAGE_KEYS.themeId)).toBe('light-clean');
    expect(localStorage.getItem(STORAGE_KEYS.providerConfig)).toBe('{"ncbiApiKey":"k"}');
    expect(localStorage.getItem('unrelated_key')).toBe('keep');
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.key(i)).not.toMatch(/^variantstream_/);
    }
  });

  it('drops the old lookup cache instead of copying it, so a nearly full storage cannot crash start-up', () => {
    const storage = createQuotaStorage(140);
    storage.setItem('variantstream_enrichment_cache_v11', 'x'.repeat(60));
    storage.setItem('variantstream_theme_id', 'light-clean');

    expect(() => migrateLegacyLocalStorage(storage)).not.toThrow();

    expect(storage.getItem('variantstream_enrichment_cache_v11')).toBeNull();
    expect(storage.getItem(STORAGE_KEYS.enrichmentCache)).toBeNull();
    expect(storage.getItem(STORAGE_KEYS.themeId)).toBe('light-clean');
  });

  it('keeps a worklist that is too big to copy, without crashing start-up', () => {
    // The new key name is 2 characters longer, so a value that nearly fills
    // the quota cannot be stored under it even after the old copy is deleted.
    const storage = createQuotaStorage(100);
    const worklist = 'x'.repeat(100 - 'variantstream_sidepanel_queue'.length - 1);
    storage.setItem('variantstream_sidepanel_queue', worklist);

    expect(() => migrateLegacyLocalStorage(storage)).not.toThrow();

    const kept = storage.getItem(STORAGE_KEYS.worklist) ?? storage.getItem('variantstream_sidepanel_queue');
    expect(kept).toBe(worklist);
  });

  it('never overwrites a value already saved under the new key', () => {
    localStorage.setItem('variantstream_theme_id', 'light-clean');
    localStorage.setItem(STORAGE_KEYS.themeId, 'emerald-science');

    migrateLegacyLocalStorage();

    expect(localStorage.getItem(STORAGE_KEYS.themeId)).toBe('emerald-science');
    expect(localStorage.getItem('variantstream_theme_id')).toBeNull();
  });

  it('keeps the last active variant and deletes write-only legacy chrome.storage values', async () => {
    const local = createArea({
      variantstream_active_input: 'BRAF V600E',
      variantstream_active_gene: 'BRAF',
      variantstream_resolved_hgvsg: 'chr7:g.140753336A>T',
      variantstream_genome_build: 'GRCh38',
      variantstream_provider_config_v1: '{"genebeApiKey":"secret"}',
      variantHandlerPanelOpen: true,
    });
    const session = createArea({ variantstream_enrichment_cache_v11: '{}' });
    installChrome(local, session);

    await migrateLegacyChromeStorage();

    expect(Object.fromEntries(local.data)).toEqual({ [STORAGE_KEYS.activeInput]: 'BRAF V600E' });
    expect(session.data.size).toBe(0);
  });
});

function SyncHarness({ activeInput, setActiveInput = () => {} }: { activeInput: string; setActiveInput?: (v: string) => void }) {
  useSidepanelStateSync({
    activeInput,
    setActiveInput,
    enrichment: null,
    batchQueue: [],
    upsertItem: () => {},
  });
  return null;
}

describe('clear data on close', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    _resetChromeMigrationForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as any).chrome;
  });

  it('wipes the worklist, history and last active variant when the panel page is hidden', async () => {
    const local = createArea();
    installChrome(local);
    localStorage.setItem(STORAGE_KEYS.clearOnClose, 'true');
    localStorage.setItem(STORAGE_KEYS.worklist, '[{"id":"1"}]');
    localStorage.setItem(STORAGE_KEYS.history, '["x"]');

    await act(async () => root.render(<SyncHarness activeInput="BRAF V600E" />));
    // With the setting on, the active variant is never written to disk.
    expect(local.data.has(STORAGE_KEYS.activeInput)).toBe(false);

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(localStorage.getItem(STORAGE_KEYS.worklist)).toBeNull();
    expect(localStorage.getItem(STORAGE_KEYS.history)).toBeNull();
    expect(local.data.has(STORAGE_KEYS.activeInput)).toBe(false);
  });

  it('does not restore leftovers on the next open if the last close could not finish clearing', async () => {
    // Chrome can shut the page before the async removals complete.
    const local = createArea({ [STORAGE_KEYS.activeInput]: 'BRAF V600E' });
    const session = createArea({ [STORAGE_KEYS.enrichmentCache]: '{"k":{}}' });
    installChrome(local, session);
    localStorage.setItem(STORAGE_KEYS.clearOnClose, 'true');
    const restored: string[] = [];

    await act(async () => root.render(<SyncHarness activeInput="" setActiveInput={(v) => restored.push(v)} />));

    expect(restored).toEqual([]);
    expect(local.data.has(STORAGE_KEYS.activeInput)).toBe(false);
    expect(session.data.has(STORAGE_KEYS.enrichmentCache)).toBe(false);
  });

  it('still deletes old-version chrome.storage keys (including saved API keys) when the setting is on', async () => {
    const local = createArea({
      variantstream_active_input: 'BRAF V600E',
      variantstream_provider_config_v1: '{"genebeApiKey":"secret"}',
      variantstream_resolved_hgvsg: 'chr7:g.1A>T',
    });
    const session = createArea({ variantstream_enrichment_cache_v11: '{}' });
    installChrome(local, session);
    localStorage.setItem(STORAGE_KEYS.clearOnClose, 'true');

    await act(async () => root.render(<SyncHarness activeInput="" />));

    expect([...local.data.keys()]).toEqual([]);
    expect([...session.data.keys()]).toEqual([]);
  });

  it('restores the last active variant when the setting is off', async () => {
    installChrome(createArea({ [STORAGE_KEYS.activeInput]: 'BRAF V600E' }));
    const restored: string[] = [];

    await act(async () => root.render(<SyncHarness activeInput="" setActiveInput={(v) => restored.push(v)} />));

    expect(restored).toEqual(['BRAF V600E']);
  });

  it('keeps everything when the setting is off', async () => {
    const local = createArea();
    installChrome(local);
    localStorage.setItem(STORAGE_KEYS.worklist, '[{"id":"1"}]');

    await act(async () => root.render(<SyncHarness activeInput="BRAF V600E" />));
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });

    expect(localStorage.getItem(STORAGE_KEYS.worklist)).toBe('[{"id":"1"}]');
    expect(local.data.get(STORAGE_KEYS.activeInput)).toBe('BRAF V600E');
  });

  it('stores only the active variant in chrome.storage, nothing else', async () => {
    const local = createArea();
    installChrome(local);

    await act(async () => root.render(<SyncHarness activeInput="BRAF V600E" />));

    expect(Object.keys(Object.fromEntries(local.data))).toEqual([STORAGE_KEYS.activeInput]);
  });
});

describe('clear all stored data', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('also forgets the saved active variant, not just the worklist, history and credentials', async () => {
    const local = createArea({ [STORAGE_KEYS.activeInput]: 'BRAF V600E' });
    installChrome(local);
    localStorage.setItem(STORAGE_KEYS.providerConfig, '{"ncbiApiKey":"k"}');
    const clearQueue = vi.fn();
    const clearHistory = vi.fn();

    await clearAllSavedData({ clearQueue, clearHistory });

    expect(clearQueue).toHaveBeenCalled();
    expect(clearHistory).toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEYS.providerConfig)).toBeNull();
    expect(local.data.has(STORAGE_KEYS.activeInput)).toBe(false);
  });
});
