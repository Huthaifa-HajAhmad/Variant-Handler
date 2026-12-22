// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useBatchQueue } from '../hooks/useBatchQueue';
import { STORAGE_KEYS } from '../lib/storageKeys';
import type { BatchItem } from '../lib/types';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function loadQueue(): BatchItem[] {
  let queue: BatchItem[] = [];
  function Harness() {
    queue = useBatchQueue([]).batchQueue;
    return null;
  }
  act(() => createRoot(document.createElement('div')).render(<Harness />));
  return queue;
}

describe('loading the saved worklist', () => {
  beforeEach(() => localStorage.clear());

  it('drops a lookup snapshot whose time is not a real date, and keeps the variant', () => {
    localStorage.setItem(
      STORAGE_KEYS.worklist,
      JSON.stringify([
        { id: '1', input: 'chr7:g.1A>T', gene: 'BRAF', enrichmentSnapshot: { snapshotAt: 1e20, rsId: 'rs1' } },
        { id: '2', input: 'chr7:g.2A>T', gene: 'BRAF', enrichmentSnapshot: { snapshotAt: 1_700_000_000_000, rsId: 'rs2' } },
      ]),
    );

    const [corrupt, valid] = loadQueue();

    expect(corrupt.input).toBe('chr7:g.1A>T');
    expect(corrupt.enrichmentSnapshot).toBeUndefined();
    expect(valid.enrichmentSnapshot?.rsId).toBe('rs2');
  });
});
