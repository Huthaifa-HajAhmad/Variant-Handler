/**
 * Variant Handler — useSharedLookups
 *
 * Lets several hook instances (or quick re-renders of one) share a single
 * in-flight annotation lookup per query key. Each hook instance "owns" a share
 * of the lookups it waits on; a lookup is cancelled once its last owner lets
 * go, so a variant the user has moved away from stops using network quota.
 */
import { useCallback, useRef } from 'react';
import { EnrichmentData, InFlightEntry } from '../lib/enrichment/types';

const inFlightRequests = new Map<string, InFlightEntry>();

export function useSharedLookups() {
  const abortRef = useRef<AbortController | null>(null);
  const ownedEntriesRef = useRef<Map<string, InFlightEntry>>(new Map());

  /**
   * Gives up this instance's share of `key`; cancels the lookup when no one
   * else waits on it. With `expected`, only that lookup is released, so a
   * cancelled lookup finishing late cannot release the one that replaced it.
   */
  const releaseOwnedKey = useCallback((key: string, abortIfLast: boolean, expected?: InFlightEntry) => {
    const held = ownedEntriesRef.current.get(key);
    if (!held || (expected && held !== expected)) return;
    ownedEntriesRef.current.delete(key);
    held.consumers = Math.max(0, held.consumers - 1);
    if (abortIfLast && held.consumers === 0) {
      held.abortController.abort();
      if (inFlightRequests.get(key) === held) inFlightRequests.delete(key);
    }
  }, []);

  /** Gives up every share this instance holds, except `keepKey`. */
  const releaseOtherKeys = useCallback(
    (keepKey: string) => {
      for (const key of Array.from(ownedEntriesRef.current.keys())) {
        if (key !== keepKey) releaseOwnedKey(key, true);
      }
    },
    [releaseOwnedKey],
  );

  const abortOwnedRequests = useCallback(() => {
    if (abortRef.current && ownedEntriesRef.current.size === 0) abortRef.current.abort();
    abortRef.current = null;
    for (const key of Array.from(ownedEntriesRef.current.keys())) releaseOwnedKey(key, true);
  }, [releaseOwnedKey]);

  /** Cancels and forgets any lookup for `key`, so the next one starts fresh. */
  const discardLookup = useCallback((key: string) => {
    const existing = inFlightRequests.get(key);
    if (existing) {
      existing.abortController.abort();
      inFlightRequests.delete(key);
    }
  }, []);

  /** Joins the lookup already running for `key`, or starts one with `start`. */
  const joinOrStart = useCallback(
    (key: string, start: (signal: AbortSignal) => Promise<EnrichmentData>): InFlightEntry => {
      let entry = inFlightRequests.get(key);
      if (!entry) {
        const abortController = new AbortController();
        abortRef.current = abortController;
        entry = { promise: start(abortController.signal), abortController, consumers: 0 };
        inFlightRequests.set(key, entry);
      }
      if (ownedEntriesRef.current.get(key) !== entry) {
        releaseOwnedKey(key, true);
        entry.consumers += 1;
        ownedEntriesRef.current.set(key, entry);
      }
      return entry;
    },
    [releaseOwnedKey],
  );

  /** Called when this instance has finished waiting on `entry`. */
  const finishWaiting = useCallback(
    (key: string, entry: InFlightEntry) => {
      releaseOwnedKey(key, false, entry);
      if (abortRef.current === entry.abortController) abortRef.current = null;
      if (inFlightRequests.get(key) === entry && entry.consumers === 0) inFlightRequests.delete(key);
    },
    [releaseOwnedKey],
  );

  return { releaseOtherKeys, abortOwnedRequests, discardLookup, joinOrStart, finishWaiting };
}
