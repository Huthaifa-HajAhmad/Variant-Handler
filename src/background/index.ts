/**
 * Variant Handler — Background Service Worker
 * Handles extension lifecycle events and API bindings.
 */

if (typeof chrome !== 'undefined' && chrome.sidePanel) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.error('[Variant Handler] Error setting side panel behavior:', error));
}

// Reset the panel-open flag on startup/install so the content-script button
// does not reappear from a previous session before the panel is opened.
function resetPanelState(): void {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.set({ variantHandlerPanelOpen: false }).catch(() => {});
  }
}
chrome.runtime.onStartup.addListener(resetPanelState);
chrome.runtime.onInstalled.addListener(resetPanelState);

import { isSafeUrl } from '../utils/sanitize';
import {
  registerPendingNav,
  consumePendingNav,
  createMemoryArea,
  type KeyValueArea,
} from './pendingNav';
import { projectEnrichmentPayload } from './payloadProjection';
import { parseRetryAfterSeconds } from '../lib/enrichment/networkServices';

const BACKGROUND_FETCH_TIMEOUT_MS = 20_000;

const ALLOWED_DOMAINS = [
  'api.genebe.net',
  'rest.variantvalidator.org',
  'www.ebi.ac.uk',
  'query.dbnsfp.org',
  'public.api.researchallofus.org',
  'eutils.ncbi.nlm.nih.gov',
  'api.genome.ucsc.edu',
];

const activeFetches = new Map<string, AbortController>();
const openPanelPorts = new Set<chrome.runtime.Port>();

/**
 * Pending navigations are stored in `chrome.storage.session` (falls back to
 * memory where unavailable) so they survive MV3 service-worker termination.
 * Content scripts are untrusted and cannot read session storage by default, so
 * the trusted side panel registers the target and this worker validates it.
 */
const pendingNavArea: KeyValueArea =
  typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session
    ? (chrome.storage.session as unknown as KeyValueArea)
    : createMemoryArea();

if (typeof chrome !== 'undefined' && chrome.runtime) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'variant-handler-panel') {
      openPanelPorts.add(port);
      chrome.storage.local.set({ variantHandlerPanelOpen: true }).catch(() => {});
      port.onDisconnect.addListener(() => {
        openPanelPorts.delete(port);
        if (openPanelPorts.size === 0) {
          chrome.storage.local.set({ variantHandlerPanelOpen: false }).catch(() => {});
          for (const controller of activeFetches.values()) {
            controller.abort();
          }
          activeFetches.clear();
        }
      });
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.type === 'REGISTER_PENDING_NAV' && typeof message.url === 'string') {
      const token = typeof message.token === 'string' && message.token ? message.token : undefined;
      Promise.all([
        registerPendingNav(pendingNavArea, message.url),
        ...(token ? [registerPendingNav(pendingNavArea, token)] : []),
      ])
        .then(() => sendResponse({ success: true }))
        .catch((err) => sendResponse({ success: false, error: String(err?.message || err) }));
      return true; // async response
    }

    if (message && message.type === 'CONSUME_PENDING_NAV' && typeof message.url === 'string') {
      const token = typeof message.token === 'string' && message.token ? message.token : undefined;
      Promise.all([
        consumePendingNav(pendingNavArea, message.url),
        ...(token ? [consumePendingNav(pendingNavArea, token)] : []),
      ])
        .then(([byUrl, byToken]) => sendResponse({ success: true, authorised: Boolean(byUrl || byToken) }))
        .catch(() => sendResponse({ success: true, authorised: false })); // fail closed
      return true; // async response
    }

    if (message && message.type === 'ABORT_VARIANT_ENRICHMENT') {
      if (typeof message.requestId === 'string') {
        const controller = activeFetches.get(message.requestId);
        if (controller) {
          controller.abort();
          activeFetches.delete(message.requestId);
        }
      } else if (message.all === true) {
        for (const controller of activeFetches.values()) {
          controller.abort();
        }
        activeFetches.clear();
      }
      sendResponse({ success: true });
      return false;
    }

    if (message && message.type === 'FETCH_VARIANT_ENRICHMENT') {
      const urlStr = message.url;

      if (!isSafeUrl(urlStr)) {
        sendResponse({ success: false, error: 'Insecure URL scheme rejected. HTTPS is required.' });
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr);
        if (!ALLOWED_DOMAINS.includes(parsedUrl.hostname)) {
          sendResponse({ success: false, error: `Unauthorized target domain: ${parsedUrl.hostname}` });
          return;
        }
      } catch {
        sendResponse({ success: false, error: 'Invalid URL format.' });
        return;
      }

      const requestId = typeof message.requestId === 'string' ? message.requestId : undefined;
      const controller = new AbortController();
      if (requestId) {
        const previous = activeFetches.get(requestId);
        if (previous) previous.abort();
        activeFetches.set(requestId, controller);
      }

      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, BACKGROUND_FETCH_TIMEOUT_MS);

      const method = message.method === 'POST' ? 'POST' : 'GET';
      const fetchHeaders: Record<string, string> = { Accept: 'application/json' };
      if (method === 'POST') {
        fetchHeaders['Content-Type'] = 'application/json';
      }
      // Strict credential isolation: only forward Authorization to api.genebe.net
      if (
        parsedUrl.hostname === 'api.genebe.net' &&
        message.headers &&
        typeof message.headers === 'object' &&
        typeof message.headers.Authorization === 'string' &&
        message.headers.Authorization
      ) {
        fetchHeaders.Authorization = message.headers.Authorization;
      }

      const fetchInit: RequestInit = {
        method,
        headers: fetchHeaders,
        signal: controller.signal,
      };
      if (method === 'POST' && message.body !== undefined) {
        fetchInit.body = typeof message.body === 'string' ? message.body : JSON.stringify(message.body);
      }

      fetch(urlStr, fetchInit)
        .then(async (res) => {
          if (res.status === 429) {
            return {
              is429: true,
              retryAfter: parseRetryAfterSeconds(res.headers.get('Retry-After'), 10),
            };
          }
          if (!res.ok) {
            if (res.status === 404) {
              return { notfound: true };
            }
            try {
              const text = await res.text();
              let parsed: any = null;
              try {
                parsed = JSON.parse(text);
              } catch (_) {
                if (text && text.length < 200 && !text.includes('<html>')) {
                  throw new Error(text);
                }
              }
              if (parsed && typeof parsed.error === 'string' && parsed.error) {
                throw new Error(parsed.error);
              }
            } catch (bodyErr: any) {
              throw bodyErr;
            }
            const statusText = res.statusText || (res.status === 400 ? 'Bad Request' : res.status === 404 ? 'Not Found' : 'Error');
            throw new Error(`API error ${res.status}: ${statusText}`);
          }
          return res.json();
        })
        .then((data) => {
          if (timedOut) {
            sendResponse({ success: false, error: 'Upstream request timed out after 20s' });
          } else if (controller.signal.aborted) {
            sendResponse({ success: false, aborted: true, error: 'Aborted' });
          } else if (data && (data as any).is429) {
            sendResponse({ success: false, is429: true, retryAfter: (data as any).retryAfter });
          } else {
            const projected = projectEnrichmentPayload(parsedUrl.hostname, parsedUrl.pathname, data);
            sendResponse({ success: true, data: projected });
          }
        })
        .catch((err) => {
          if (err && (err as Error).name === 'AbortError') {
            if (timedOut) {
              sendResponse({ success: false, error: 'Upstream request timed out after 20s' });
            } else {
              sendResponse({ success: false, aborted: true, error: 'Aborted' });
            }
            return;
          }
          console.warn('[Variant Handler] Background fetch failed:', err);
          sendResponse({ success: false, error: err?.message || String(err) });
        })
        .finally(() => {
          clearTimeout(timeoutId);
          if (requestId && activeFetches.get(requestId) === controller) {
            activeFetches.delete(requestId);
          }
        });
      return true; // Keep the message channel open for async response
    }
  });
}

console.log('[Variant Handler] Background Service Worker initialized.');
