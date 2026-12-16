/**
 * Variant Handler — Enrichment Network Services
 *
 * Network utilities and fallback lookup services for ClinVar, rate limits,
 * and abortable sleeps.
 */

const MIN_RETRY_AFTER_SEC = 1;
const MAX_RETRY_AFTER_SEC = 120;

/**
 * Parses an HTTP `Retry-After` header (integer seconds or IMF-fixdate / HTTP-date)
 * and clamps the delay to `[1, 120]` seconds so both the MV3 service worker and
 * direct-fetch fallback apply identical rate-limit backoff bounds.
 */
export function parseRetryAfterSeconds(headerValue: string | null | undefined, defaultSec = 5): number {
  let seconds = defaultSec;
  if (headerValue) {
    const trimmed = headerValue.trim();
    if (/^\d+$/.test(trimmed)) {
      seconds = parseInt(trimmed, 10);
    } else {
      const parsedDate = Date.parse(trimmed);
      if (!isNaN(parsedDate)) {
        seconds = Math.ceil((parsedDate - Date.now()) / 1000);
      }
    }
  }
  return Math.min(Math.max(MIN_RETRY_AFTER_SEC, seconds), MAX_RETRY_AFTER_SEC);
}

/**
 * Returns a Promise that resolves after `ms` milliseconds, or rejects with an
 * AbortError when the supplied AbortController's signal aborts. Used to make the
 * 429 backoff sleep interruptible.
 */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Searches ClinVar E-utilities to find alternative transcripts that harbor
 * the exact same coding change. Used for out-of-bounds cDNA diagnostics.
 */
export async function fetchAlternativeSuggestions(
  codingChange: string,
  performFetch: (url: string) => Promise<any>,
  ncbiApiKey?: string,
): Promise<string[]> {
  try {
    const term1 = codingChange.trim();
    const term2 = codingChange.includes('-') ? codingChange.replace('-', '_') : codingChange.replace('_', '-');
    const term2Trim = term2.trim();
    const apiKeyParam = ncbiApiKey?.trim() ? `&api_key=${encodeURIComponent(ncbiApiKey.trim())}` : '';

    const query = `"${term1}" OR "${term2Trim}"`;
    const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=clinvar&term=${encodeURIComponent(query)}&retmode=json&retmax=5${apiKeyParam}`;
    const searchRes = await performFetch(searchUrl);
    const ids = searchRes?.esearchresult?.idlist;
    if (!Array.isArray(ids) || ids.length === 0) return [];

    const summaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=clinvar&id=${ids.join(',')}&retmode=json${apiKeyParam}`;
    const summaryRes = await performFetch(summaryUrl);
    const list: string[] = [];
    for (const id of ids) {
      const title = summaryRes?.result?.[id]?.title;
      if (title) {
        if (
          title.includes(term1) ||
          title.includes(term2Trim) ||
          title.includes(term1.replace('c.', '')) ||
          title.includes(term2Trim.replace('c.', ''))
        ) {
          list.push(title.split(' ')[0]);
        }
      }
    }

    return Array.from(new Set(list))
      .filter((s) => s && s.includes(':'))
      .slice(0, 3);
  } catch (err) {
    console.warn('[VariantHandler] ClinVar alternative lookup failed:', err);
    return [];
  }
}
