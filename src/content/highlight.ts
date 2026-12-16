/**
 * Variant Handler — DOM Row Highlighting & Fast Protein Variant Lookup
 *
 * Temporarily highlights a matched table row / element in yellow.
 * Remembers the true original background and transition styles in dataset attributes
 * to prevent freezing the highlight when called repeatedly within the duration window.
 */

import { formatOneLetterProtein } from '../lib/aminoAcids';

export const EMPTY_SENTINEL = '__EMPTY__';

const activeTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
const activeTransitionTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

const IGNORED_TEXT_PARENTS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'TEXTAREA',
  'OPTION',
  'TITLE',
  'HEAD',
]);

const STRUCTURAL_CONTAINERS = new Set([
  'HTML',
  'BODY',
  'MAIN',
  'TABLE',
  'TBODY',
  'THEAD',
  'TFOOT',
  'TR',
  'UL',
  'OL',
]);

function isCandidateVisible(
  el: HTMLElement,
  win: Window | null,
  hasLayoutEngine: boolean,
  visibilityCache: WeakMap<HTMLElement, boolean>,
): boolean {
  if (el.closest('[hidden], [aria-hidden="true"], template, details:not([open]), dialog:not([open])')) {
    return false;
  }
  if (hasLayoutEngine && el.getClientRects().length === 0) {
    return false;
  }

  const visited: HTMLElement[] = [];
  let cur: HTMLElement | null = el;
  while (cur) {
    const cached = visibilityCache.get(cur);
    if (cached !== undefined) {
      if (!cached) {
        for (const v of visited) visibilityCache.set(v, false);
        return false;
      }
      for (const v of visited) visibilityCache.set(v, true);
      return true;
    }

    const tag = cur.tagName.toUpperCase();
    if (IGNORED_TEXT_PARENTS.has(tag)) {
      visibilityCache.set(cur, false);
      for (const v of visited) visibilityCache.set(v, false);
      return false;
    }
    const inlineVis = cur.style?.visibility;
    if (
      cur.style?.display === 'none' ||
      inlineVis === 'hidden' ||
      inlineVis === 'collapse' ||
      cur.style?.opacity === '0'
    ) {
      visibilityCache.set(cur, false);
      for (const v of visited) visibilityCache.set(v, false);
      return false;
    }
    if (win) {
      const cs = win.getComputedStyle(cur);
      if (
        cs &&
        (cs.display === 'none' ||
          cs.visibility === 'hidden' ||
          cs.visibility === 'collapse' ||
          cs.opacity === '0' ||
          (cs as unknown as { contentVisibility?: string }).contentVisibility === 'hidden')
      ) {
        visibilityCache.set(cur, false);
        for (const v of visited) visibilityCache.set(v, false);
        return false;
      }
    }
    visited.push(cur);
    cur = cur.parentElement;
  }
  for (const v of visited) visibilityCache.set(v, true);
  return true;
}

function buildProteinSearchTerms(proteinChange: string): string[] {
  const term3 = proteinChange.trim();
  if (!term3) return [];
  const term3NoPrefix = term3.replace(/^p\./i, '');
  const oneLetter = formatOneLetterProtein(term3);
  const term1 = oneLetter ? `p.${oneLetter}` : null;

  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of [term3, term3NoPrefix, term1, oneLetter]) {
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      terms.push(lower);
    }
  }
  return terms;
}

/**
 * Locates the best matching DOM element for a protein alteration using a
 * single-pass `TreeWalker(NodeFilter.SHOW_TEXT)` to avoid O(N * D) repeated
 * `.textContent` serialization across wrapper elements, falling back to
 * compact table cells only for split-node notations.
 */
export function findMatchingVariantElement(
  root: Document | HTMLElement,
  proteinChange: string,
  fallbackTerms?: string[],
): HTMLElement | null {
  const proteinTerms = buildProteinSearchTerms(proteinChange);
  const seen = new Set(proteinTerms);
  const lowerTerms = [...proteinTerms];
  if (fallbackTerms) {
    for (const raw of fallbackTerms) {
      const clean = raw.trim().toLowerCase();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        lowerTerms.push(clean);
      }
    }
  }
  if (lowerTerms.length === 0) return null;

  const exactPriority = new Map<string, number>();
  lowerTerms.forEach((term, idx) => exactPriority.set(term, idx));

  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!doc) return null;
  const win = doc.defaultView;
  const hasLayoutEngine = (doc.body?.getClientRects?.().length ?? 0) > 0;
  const visibilityCache = new WeakMap<HTMLElement, boolean>();

  // Pass 1: single-pass leaf text-node scan (NodeFilter.SHOW_TEXT === 4)
  const walker = doc.createTreeWalker(root, 4);
  let bestExactIdx = Infinity;
  let bestExactEl: HTMLElement | null = null;
  let bestPartialIdx = Infinity;
  let bestPartialCell: HTMLElement | null = null;
  const splitContainers: HTMLElement[] = [];
  const seenSplitContainers = new Set<HTMLElement>();

  let node: Node | null;
  while ((node = walker.nextNode()) !== null) {
    const raw = node.nodeValue;
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const parent = node.parentElement;
    if (!parent || IGNORED_TEXT_PARENTS.has(parent.tagName.toUpperCase())) continue;

    const lower = trimmed.toLowerCase();
    const exactIdx = exactPriority.get(lower);
    if (exactIdx !== undefined) {
      // Check if an enclosing table cell (<td> or <th>) is an equal-or-better exact match
      // so inner <span>/<a> wrappers consistently highlight the compact table cell.
      const cell = parent.closest('td, th') as HTMLElement | null;
      if (cell && cell.childElementCount <= 8) {
        const cellExactIdx = exactPriority.get((cell.textContent ?? '').trim().toLowerCase());
        if (cellExactIdx !== undefined && cellExactIdx <= exactIdx && isCandidateVisible(cell, win, hasLayoutEngine, visibilityCache)) {
          if (cellExactIdx === 0) return cell;
          if (cellExactIdx < bestExactIdx) {
            bestExactIdx = cellExactIdx;
            bestExactEl = cell;
          }
          continue;
        }
      }

      if (exactIdx < bestExactIdx && isCandidateVisible(parent, win, hasLayoutEngine, visibilityCache)) {
        if (exactIdx === 0) return parent;
        bestExactIdx = exactIdx;
        bestExactEl = parent;
      }
      continue;
    }

    if (bestExactEl === null) {
      for (let i = 0; i < lowerTerms.length && i < bestPartialIdx; i++) {
        if (lower.includes(lowerTerms[i])) {
          const cell = parent.closest('td, th') as HTMLElement | null;
          if (cell && isCandidateVisible(cell, win, hasLayoutEngine, visibilityCache)) {
            bestPartialIdx = i;
            bestPartialCell = cell;
          }
          break;
        }
      }
    }

    if (bestExactIdx > 0) {
      const hasSiblingNodes = node.nextSibling !== null || node.previousSibling !== null;
      const parentTag = parent.tagName.toUpperCase();
      const hasSiblingElements =
        parentTag !== 'TD' &&
        parentTag !== 'TH' &&
        parentTag !== 'TR' &&
        (parent.nextSibling !== null || parent.previousSibling !== null);

      if (hasSiblingNodes || hasSiblingElements) {
        const container =
          (parent.closest('td, th') as HTMLElement | null) ??
          (hasSiblingNodes ? parent : parent.parentElement);
        if (
          container &&
          !seenSplitContainers.has(container) &&
          !STRUCTURAL_CONTAINERS.has(container.tagName.toUpperCase()) &&
          container.childElementCount <= 8
        ) {
          seenSplitContainers.add(container);
          splitContainers.push(container);
        }
      }
    }
  }

  if (bestExactIdx === 0 && bestExactEl) return bestExactEl;

  // Pass 2: check compact containers (<td>, <th>, or inline wrappers) where notation spans sibling nodes
  if (bestExactIdx > 0 && splitContainers.length > 0) {
    for (let i = 0; i < splitContainers.length; i++) {
      const container = splitContainers[i];
      const text = (container.textContent ?? '').trim().toLowerCase();
      if (!text) continue;

      const exactIdx = exactPriority.get(text);
      if (exactIdx !== undefined) {
        if (exactIdx < bestExactIdx && isCandidateVisible(container, win, hasLayoutEngine, visibilityCache)) {
          bestExactIdx = exactIdx;
          bestExactEl = container;
          if (exactIdx === 0) return container;
        }
        continue;
      }

      const tag = container.tagName.toUpperCase();
      if (bestExactEl === null && (tag === 'TD' || tag === 'TH')) {
        for (let j = 0; j < lowerTerms.length && j < bestPartialIdx; j++) {
          if (text.includes(lowerTerms[j]) && isCandidateVisible(container, win, hasLayoutEngine, visibilityCache)) {
            bestPartialIdx = j;
            bestPartialCell = container;
            break;
          }
        }
      }
    }
  }

  return bestExactEl ?? bestPartialCell;
}

/**
 * Highlights an element/row with yellow background and gold outline for `durationMs` (default 4000ms).
 * Cancels any existing highlight timer for the element, preserving the original styles.
 */
export function highlightRow(row: HTMLElement, durationMs = 4000): void {
  // Cancel any active timers for this element
  const existingTimer = activeTimers.get(row);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    activeTimers.delete(row);
  }

  const existingTransTimer = activeTransitionTimers.get(row);
  if (existingTransTimer !== undefined) {
    clearTimeout(existingTransTimer);
    activeTransitionTimers.delete(row);
  }

  // Remember the true original background and transition once
  if (row.dataset.vhOriginalBg === undefined) {
    row.dataset.vhOriginalBg = row.style.backgroundColor === '' ? EMPTY_SENTINEL : row.style.backgroundColor;
  }
  if (row.dataset.vhOriginalTransition === undefined) {
    row.dataset.vhOriginalTransition = row.style.transition === '' ? EMPTY_SENTINEL : row.style.transition;
  }

  row.style.transition = 'background-color 0.3s ease';
  row.style.backgroundColor = '#fef08a';
  row.style.outline = '2px solid #eab308';

  const timerId = setTimeout(() => {
    activeTimers.delete(row);

    const rawBg = row.dataset.vhOriginalBg;
    const originalBackground = rawBg === EMPTY_SENTINEL ? '' : (rawBg ?? '');
    row.style.backgroundColor = originalBackground;
    row.style.outline = '';
    delete row.dataset.vhOriginalBg;

    const transTimerId = setTimeout(() => {
      activeTransitionTimers.delete(row);
      const rawTrans = row.dataset.vhOriginalTransition;
      const originalTransition = rawTrans === EMPTY_SENTINEL ? '' : (rawTrans ?? '');
      row.style.transition = originalTransition;
      delete row.dataset.vhOriginalTransition;
    }, 300);

    activeTransitionTimers.set(row, transTimerId);
  }, durationMs);

  activeTimers.set(row, timerId);
}
