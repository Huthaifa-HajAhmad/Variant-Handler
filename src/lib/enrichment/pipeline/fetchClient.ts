/**
 * Variant Handler — Enrichment fetch client
 *
 * Sends annotation requests either through the MV3 background worker (the
 * normal path inside the extension, which avoids CORS limits) or with a direct
 * `fetch` (dev mode and endpoints that allow CORS). Both paths share
 * per-host rate-limit backoff: after an HTTP 429 ("too many requests") every
 * later request to that host waits until the backoff ends.
 */
import { FetchRequestOptions, PerformFetch } from '../types';
import { abortableSleep, parseRetryAfterSeconds } from '../networkServices';

const DIRECT_FETCH_TIMEOUT_MS = 20_000;

/** An error carrying the rate-limit details a 429 response provides. */
export type RateLimitError = Error & { is429: true; retryAfter?: number; rateLimitHost?: string };

const hostRateLimitResetTimes = new Map<string, number>();
const fallbackContextPrefix = Math.random().toString(36).slice(2, 10);
let requestCounter = 0;

function nextRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `vh_${globalThis.crypto.randomUUID()}`;
  }
  return `vh_${fallbackContextPrefix}_${++requestCounter}`;
}

/** Clears all per-host backoff timers (used by tests). */
export function _resetRateLimits(): void {
  hostRateLimitResetTimes.clear();
}

export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError';
}

export function isRateLimitError(err: unknown): err is RateLimitError {
  return typeof err === 'object' && err !== null && (err as { is429?: boolean }).is429 === true;
}

/** Re-throws errors that must stop the whole attempt: cancellation and 429s. */
export function rethrowIfFatal(err: unknown): void {
  if (isAbortError(err) || isRateLimitError(err)) throw err;
}

export function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function rateLimitError(retryAfter: number | undefined, host: string): RateLimitError {
  const err = new Error('Too many requests') as RateLimitError;
  err.is429 = true;
  err.retryAfter = retryAfter;
  err.rateLimitHost = host || 'global';
  return err;
}

/**
 * Records a growing, slightly randomised backoff for the host that sent a 429
 * and returns its length in seconds. `attempt` counts from 1.
 */
export function recordRateLimitBackoff(err: RateLimitError, attempt: number): { host: string; backoffSec: number } {
  const host = typeof err.rateLimitHost === 'string' && err.rateLimitHost ? err.rateLimitHost : 'global';
  const baseRetrySec = err.retryAfter || 5;
  const backoffSec = Math.round(baseRetrySec * Math.pow(1.5, attempt - 1) + Math.random() * 2);
  hostRateLimitResetTimes.set(host, Date.now() + backoffSec * 1000);
  return { host, backoffSec };
}

/**
 * Runs an optional provider call, retrying up to twice after a 429 so one
 * slow provider does not restart the whole lookup.
 */
export async function runOptionalWith429Retry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err: unknown) {
      if (isAbortError(err) || signal.aborted || !isRateLimitError(err)) throw err;
      attempt++;
      const { host, backoffSec } = recordRateLimitBackoff(err, attempt);
      if (attempt > 2) throw new Error(`Rate limit exceeded for ${host}`);
      await abortableSleep(backoffSec * 1000, signal);
    }
  }
}

interface BackgroundResponse {
  success: boolean;
  data?: unknown;
  error?: string;
  is429?: boolean;
  retryAfter?: number;
  aborted?: boolean;
}

function sendToBackground(message: Record<string, unknown>, requestId: string, signal: AbortSignal): Promise<BackgroundResponse> {
  return new Promise<BackgroundResponse>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        chrome.runtime.sendMessage({ type: 'ABORT_VARIANT_ENRICHMENT', requestId }, () => {
          void chrome.runtime?.lastError;
        });
      } catch {
        // Extension context may be invalidated during unload
      }
      reject(abortError());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    chrome.runtime.sendMessage({ ...message, requestId }, (res: BackgroundResponse | undefined) => {
      signal.removeEventListener('abort', onAbort);
      const err = chrome.runtime?.lastError;
      if (settled) return;
      settled = true;
      if (err) resolve({ success: false, error: err.message });
      else if (res?.aborted) reject(abortError());
      else resolve(res || { success: false, error: 'No response from background worker' });
    });
  });
}

/** Turns a non-OK HTTP response into the most helpful error message available. */
async function throwForErrorResponse(res: Response): Promise<never> {
  const text = await res.text();
  let parsedJson: { error?: unknown } | null = null;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    if (text && text.length < 200 && !text.includes('<html>')) throw new Error(text);
  }
  if (parsedJson && typeof parsedJson.error === 'string' && parsedJson.error) {
    throw new Error(parsedJson.error);
  }
  const statusText = res.statusText || (res.status === 400 ? 'Bad Request' : 'Error');
  throw new Error(`API error ${res.status}: ${statusText}`);
}

async function fetchDirect(url: string, options: FetchRequestOptions | undefined, host: string, signal: AbortSignal): Promise<unknown> {
  const method = options?.method === 'POST' ? 'POST' : 'GET';
  const body = options?.body;
  const directController = new AbortController();
  let timedOut = false;
  const forwardSignalAbort = () => directController.abort();
  signal.addEventListener('abort', forwardSignalAbort, { once: true });
  const timeoutId = setTimeout(() => {
    timedOut = true;
    directController.abort();
  }, DIRECT_FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method,
      signal: directController.signal,
      headers: {
        Accept: 'application/json',
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        ...options?.headers,
      },
      ...(options?.directFetch ? { redirect: 'error' as RequestRedirect, credentials: 'omit' as RequestCredentials } : {}),
      ...(method === 'POST' && body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
    if (res.status === 429) throw rateLimitError(parseRetryAfterSeconds(res.headers.get('Retry-After'), 5), host);
    if (res.status === 404) return { notfound: true };
    if (!res.ok) await throwForErrorResponse(res);
    return await res.json();
  } catch (fetchErr: unknown) {
    if (timedOut && !signal.aborted) throw new Error('Upstream request timed out after 20s');
    throw fetchErr;
  } finally {
    clearTimeout(timeoutId);
    signal.removeEventListener('abort', forwardSignalAbort);
  }
}

/** Creates an abort-aware fetcher routed through the background worker or a direct CORS fetch. */
export function createPerformFetch(signal: AbortSignal): PerformFetch {
  return async (targetUrl: string, options?: FetchRequestOptions) => {
    if (signal.aborted) throw abortError();

    let host = '';
    try {
      host = new URL(targetUrl).hostname.toLowerCase();
    } catch {
      host = '';
    }
    const resetAt = host ? hostRateLimitResetTimes.get(host) ?? 0 : 0;
    if (Date.now() < resetAt) await abortableSleep(resetAt - Date.now(), signal);

    const useBackground =
      options?.directFetch !== true && typeof chrome !== 'undefined' && !!chrome.runtime?.sendMessage;
    if (!useBackground) return fetchDirect(targetUrl, options, host, signal);

    const response = await sendToBackground(
      {
        type: 'FETCH_VARIANT_ENRICHMENT',
        url: targetUrl,
        method: options?.method === 'POST' ? 'POST' : 'GET',
        ...(options?.body !== undefined ? { body: options.body } : {}),
        ...(options?.headers ? { headers: options.headers } : {}),
      },
      nextRequestId(),
      signal,
    );
    if (response.success) return response.data;
    if (response.is429) throw rateLimitError(response.retryAfter, host);
    throw new Error(response.error || 'Failed to fetch variant enrichment');
  };
}
