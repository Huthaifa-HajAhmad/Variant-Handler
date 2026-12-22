// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useSharedLookups } from '../hooks/useSharedLookups';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function renderSharedLookups() {
  let api!: ReturnType<typeof useSharedLookups>;
  function Harness() {
    api = useSharedLookups();
    return null;
  }
  act(() => createRoot(document.createElement('div')).render(<Harness />));
  return api;
}

describe('useSharedLookups after Refresh', () => {
  it('still cancels the refreshed lookup when the user moves to another variant', () => {
    const lookups = renderSharedLookups();
    const never = () => new Promise<never>(() => {});

    const first = lookups.joinOrStart('chr7:g.1A>T', never);
    // Refresh: forget the first lookup and start a new one for the same variant.
    lookups.discardLookup('chr7:g.1A>T');
    const refreshed = lookups.joinOrStart('chr7:g.1A>T', never);
    // The cancelled first lookup finishes afterwards.
    lookups.finishWaiting('chr7:g.1A>T', first);

    lookups.releaseOtherKeys('chr12:g.2C>G');

    expect(refreshed.abortController.signal.aborted).toBe(true);
  });
});
