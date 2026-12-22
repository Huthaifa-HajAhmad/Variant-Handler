import { describe, it, expect } from 'vitest';
import { parseVariant } from '../lib/parser';
import { createRequestState, type Attempt } from '../lib/enrichment/pipeline/context';
import { settleConversion } from '../lib/enrichment/pipeline/step0Shared';

function attemptFor(input: string): Attempt {
  const req = createRequestState(input, parseVariant(input), 'GRCh38', {
    isCurrent: () => true,
    setProgress: () => {},
    publish: () => {},
    replacePublished: () => {},
  });
  return {
    req,
    performFetch: (() => Promise.reject(new Error('no network'))) as never,
    signal: new AbortController().signal,
    isAborted: () => false,
    step0VvAttempted: false,
    step0DbnsfpAttempted: true,
    coordReady: new Promise(() => {}),
  };
}

describe('Step 0 provider status when the input is ambiguous', () => {
  const ambiguous = { result: null, ambiguousCandidates: ['chr7:g.1A>T', 'chr7:g.1A>G'] };

  it('reports dbNSFP as skipped when dbNSFP skipped the query', () => {
    const a = attemptFor('rs113488022');
    a.req.providerStatus.dbnsfp = 'pending';
    settleConversion(a, { gbDetailed: ambiguous, gbErr: null, dbRes: { skipped: true } as never }, '', () => 'ambiguous');
    expect(a.req.providerStatus.dbnsfp).toBe('skipped');
  });

  it('reports dbNSFP as ok when it answered', () => {
    const a = attemptFor('rs113488022');
    a.req.providerStatus.dbnsfp = 'pending';
    settleConversion(a, { gbDetailed: ambiguous, gbErr: null, dbRes: {} as never }, '', () => 'ambiguous');
    expect(a.req.providerStatus.dbnsfp).toBe('ok');
  });
});
