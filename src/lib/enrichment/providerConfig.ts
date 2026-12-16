/**
 * Variant Handler — Per-User Enrichment Provider Configuration
 *
 * Stores per-user credentials and quota-saving preferences locally in the
 * browser so shared institutional IP limits (GeneBe, NCBI ClinVar, dbNSFP)
 * are bypassed without any centralized backend proxy.
 */

import { isSafeUrl } from '../../utils/sanitize';

export type DbnsfpMode = 'auto' | 'fallback' | 'custom' | 'off';

export interface UserProviderConfig {
  dbnsfpMode: DbnsfpMode;
  /** Custom self-hosted dbNSFP server base URL (e.g. "https://my-dbnsfp.example.org"). */
  dbnsfpCustomUrl: string;
  /** Optional Bearer token sent to the user's custom self-hosted dbNSFP server. */
  dbnsfpApiKey: string;
  /** Registered GeneBe account email for HTTP Basic authentication. */
  genebeEmail: string;
  /** Personal GeneBe API key paired with `genebeEmail`. */
  genebeApiKey: string;
  /** Optional NCBI E-utilities API key raising ClinVar quota from 3/s to 10/s. */
  ncbiApiKey: string;
}

export const PROVIDER_CONFIG_STORAGE_KEY = 'variantstream_provider_config_v1';
export const DEFAULT_DBNSFP_BASE_URL = 'https://query.dbnsfp.org';

export const DEFAULT_PROVIDER_CONFIG: UserProviderConfig = {
  dbnsfpMode: 'auto',
  dbnsfpCustomUrl: '',
  dbnsfpApiKey: '',
  genebeEmail: '',
  genebeApiKey: '',
  ncbiApiKey: '',
};

const VALID_DBNSFP_MODES: ReadonlySet<string> = new Set(['auto', 'fallback', 'custom', 'off']);

/**
 * Strictly validates a user-configured self-hosted dbNSFP server base URL.
 * Rejects non-HTTPS schemes, embedded credentials, query/fragment components,
 * loopback/private/link-local IPs, and incomplete hostnames (e.g. `https://my`).
 */
export function isValidCustomDbnsfpUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || !isSafeUrl(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) return false;

  // Reject IPv6 loopback, unspecified, link-local, unique-local, and IPv4-mapped literals
  if (host.startsWith('[') && host.endsWith(']')) {
    const v6 = host.slice(1, -1);
    if (/^(::1?|0+:.*|fe[89ab]|f[cd]|::ffff:)/i.test(v6)) {
      return false;
    }
    return false;
  }

  // Reject private/loopback/link-local/unspecified IPv4 literals; allow public IPv4 if valid
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const octets = host.split('.').map(Number);
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = octets;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return false;
    }
    return true;
  }

  // Allow explicit `localhost` (e.g. local HTTPS tunnel) or valid multi-label domain ending in 2+ letter TLD
  if (host === 'localhost') return true;
  return /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(host);
}

/** Returns canonical origin + trimmed path for a validated custom dbNSFP server URL, else empty string. */
export function normalizeCustomDbnsfpUrl(url: string): string {
  if (!isValidCustomDbnsfpUrl(url)) return '';
  const parsed = new URL(url.trim());
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function normaliseConfig(raw: Partial<UserProviderConfig> | null | undefined): UserProviderConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PROVIDER_CONFIG };
  }
  const dbnsfpMode: DbnsfpMode =
    typeof raw.dbnsfpMode === 'string' && VALID_DBNSFP_MODES.has(raw.dbnsfpMode)
      ? (raw.dbnsfpMode as DbnsfpMode)
      : 'auto';
  const rawCustomUrl = typeof raw.dbnsfpCustomUrl === 'string' ? raw.dbnsfpCustomUrl.trim() : '';
  const dbnsfpCustomUrl = normalizeCustomDbnsfpUrl(rawCustomUrl);

  return {
    dbnsfpMode,
    dbnsfpCustomUrl,
    dbnsfpApiKey: typeof raw.dbnsfpApiKey === 'string' ? raw.dbnsfpApiKey.trim() : '',
    genebeEmail: typeof raw.genebeEmail === 'string' ? raw.genebeEmail.trim() : '',
    genebeApiKey: typeof raw.genebeApiKey === 'string' ? raw.genebeApiKey.trim() : '',
    ncbiApiKey: typeof raw.ncbiApiKey === 'string' ? raw.ncbiApiKey.trim() : '',
  };
}

/** Reads per-user provider preferences from localStorage safely. */
export function loadProviderConfig(): UserProviderConfig {
  try {
    const raw = localStorage.getItem(PROVIDER_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PROVIDER_CONFIG };
    return normaliseConfig(JSON.parse(raw) as Partial<UserProviderConfig>);
  } catch {
    return { ...DEFAULT_PROVIDER_CONFIG };
  }
}

/**
 * Persists per-user provider preferences strictly in side-panel `localStorage`
 * and scrubs any legacy `chrome.storage.local` copies so credentials are never
 * exposed to third-party content script storage.
 */
export function saveProviderConfig(cfg: UserProviderConfig): UserProviderConfig {
  const clean = normaliseConfig(cfg);
  const serialized = JSON.stringify(clean);
  try {
    localStorage.setItem(PROVIDER_CONFIG_STORAGE_KEY, serialized);
  } catch {
    // ignore storage quota errors
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.remove(PROVIDER_CONFIG_STORAGE_KEY).catch(() => {});
  }
  return clean;
}

/** Removes saved per-user provider credentials and resets preferences to defaults. */
export function clearProviderConfig(): void {
  try {
    localStorage.removeItem(PROVIDER_CONFIG_STORAGE_KEY);
  } catch {
    // ignore
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.remove(PROVIDER_CONFIG_STORAGE_KEY).catch(() => {});
  }
}

/**
 * Resolves the effective dbNSFP base URL.
 * Fails closed (`null`) when in `custom` mode with an invalid/missing URL or when `off`.
 */
export function getEffectiveDbnsfpBaseUrl(cfg: UserProviderConfig): string | null {
  if (cfg.dbnsfpMode === 'off') {
    return null;
  }
  if (cfg.dbnsfpMode === 'custom') {
    const normalized = normalizeCustomDbnsfpUrl(cfg.dbnsfpCustomUrl);
    return normalized || null;
  }
  return DEFAULT_DBNSFP_BASE_URL;
}

/** Encodes UTF-8 credentials as HTTP Basic auth for api.genebe.net when both email and API key exist. */
export function buildGeneBeAuthHeader(cfg: Pick<UserProviderConfig, 'genebeEmail' | 'genebeApiKey'>): string | undefined {
  const email = cfg.genebeEmail.trim();
  const apiKey = cfg.genebeApiKey.trim();
  if (!email || !apiKey) return undefined;
  return buildBasicAuthHeader(email, apiKey);
}

/** Builds a UTF-8 safe HTTP Basic authorization header from raw email + API key strings. */
export function buildBasicAuthHeader(email: string, apiKey: string): string {
  const raw = `${email.trim()}:${apiKey.trim()}`;
  const bytes = new TextEncoder().encode(raw);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `Basic ${btoa(binary)}`;
}
