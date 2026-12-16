/**
 * One-shot registry of extension-initiated navigations that need in-page setup
 * (e.g. ClinVar's clear-filters handoff).
 *
 * MV3 service workers are terminated after ~30 s idle, so an in-memory Map loses
 * registrations while the destination page is still loading. State therefore
 * lives in a storage area (`chrome.storage.session` in production), which
 * survives worker restarts for the browser session but is never persisted to disk.
 *
 * The storage area is injected so the logic is unit-testable without Chrome.
 */

export const PENDING_NAV_TTL_MS = 60_000;
const STORAGE_KEY = 'variantHandlerPendingNavs';

export interface KeyValueArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

type Registry = Record<string, number>;

/** In-memory fallback / test double. */
export function createMemoryArea(): KeyValueArea {
  const data: Record<string, unknown> = {};
  return {
    get: async (key) => (key in data ? { [key]: data[key] } : {}),
    set: async (items) => {
      Object.assign(data, items);
    },
  };
}

async function read(area: KeyValueArea, now: number): Promise<Registry> {
  const stored = (await area.get(STORAGE_KEY))[STORAGE_KEY];
  const registry: Registry = {};
  if (stored && typeof stored === 'object') {
    for (const [url, ts] of Object.entries(stored as Record<string, unknown>)) {
      if (typeof ts === 'number' && now - ts <= PENDING_NAV_TTL_MS) registry[url] = ts;
    }
  }
  return registry;
}

// Read-modify-write on a shared key must be serialised, otherwise concurrent
// registrations overwrite each other.
let queue: Promise<unknown> = Promise.resolve();
function serialise<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Normalizes URL keys across `www.` / trailing-slash / query-parameter ordering
 * variations and strips `vh_clear_filters` so server redirects never defeat
 * one-shot extension-initiated navigation checks. Nonce keys (`nonce:...`)
 * pass through unchanged.
 */
export function normalisePendingNavKey(rawKey: string): string {
  if (rawKey.startsWith('nonce:')) return rawKey;
  try {
    const u = new URL(rawKey);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname || '/';
    u.searchParams.delete('vh_clear_filters');
    const sorted = new URLSearchParams(
      Array.from(u.searchParams.entries()).sort(([a, av], [b, bv]) =>
        a === b ? av.localeCompare(bv) : a.localeCompare(b),
      ),
    ).toString();
    return `${u.protocol}//${host}${u.port ? `:${u.port}` : ''}${path}${sorted ? `?${sorted}` : ''}`;
  } catch {
    return rawKey;
  }
}

export function registerPendingNav(area: KeyValueArea, url: string, now = Date.now()): Promise<void> {
  const key = normalisePendingNavKey(url);
  return serialise(async () => {
    const registry = await read(area, now);
    registry[key] = now;
    await area.set({ [STORAGE_KEY]: registry });
  });
}

/** Returns true (and removes the entry) only if `url` was registered and has not expired. */
export function consumePendingNav(area: KeyValueArea, url: string, now = Date.now()): Promise<boolean> {
  const key = normalisePendingNavKey(url);
  return serialise(async () => {
    const registry = await read(area, now);
    const authorised = typeof registry[key] === 'number';
    if (authorised) delete registry[key];
    await area.set({ [STORAGE_KEY]: registry });
    return authorised;
  });
}
