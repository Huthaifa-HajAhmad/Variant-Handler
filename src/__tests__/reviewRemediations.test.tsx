// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  parseVariant,
  INITIAL_PLATFORMS,
  formatAutofillVariantForPlatform,
  _clearParseVariantCache,
} from '../lib/parser';
import {
  useVariantEnrichment,
  _resetRateLimits,
  clearEnrichmentCache,
} from '../hooks/useVariantEnrichment';
import { DEBOUNCE_MS, memoryCache } from '../lib/enrichment/cache';
import { getReviewStars } from '../lib/enrichment/responseParsers';
import { parseRetryAfterSeconds } from '../lib/enrichment/networkServices';
import * as clinvarDirectModule from '../lib/clinvarDirect';
import {
  registerPendingNav,
  consumePendingNav,
  createMemoryArea,
  normalisePendingNavKey,
} from '../background/pendingNav';
import { projectEnrichmentPayload } from '../background/payloadProjection';
import { fillNCBIForm } from '../content/clinvarForm';
import { findMatchingVariantElement } from '../content/highlight';
import { getEnrichmentSourceTone, formatEnrichmentSourceLabel } from '../components/VariantWorkbench';

vi.mock('../lib/clinvarDirect', async () => {
  const actual = await vi.importActual<typeof clinvarDirectModule>('../lib/clinvarDirect');
  return {
    ...actual,
    resolveClinVarDirect: vi.fn(),
  };
});

describe('DeepSeek v4.1 Flash Review Remediations', () => {
  let container: HTMLDivElement;
  let root: any;
  let sendMessageMock: any;

  beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    await clearEnrichmentCache();
    _clearParseVariantCache();
    _resetRateLimits();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    sendMessageMock = vi.fn();
    (globalThis as any).chrome = {
      runtime: {
        lastError: null,
        sendMessage: sendMessageMock,
      },
      storage: {
        session: {
          get: (_k: string, cb: (r: any) => void) => cb({}),
          set: (_o: any, cb?: () => void) => cb?.(),
          remove: (_k: string, cb?: () => void) => cb?.(),
        },
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as any).chrome;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('H1: clears loading spinner and aborts in-flight requests when switching to CNV shorthand (deriveQueryKey === null)', async () => {
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      // Keep first variant request intentionally pending in flight
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockImplementation(
      () => new Promise(() => {}),
    );

    let hookResult: any;
    function Harness({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    vi.useFakeTimers();
    const genomic = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(React.createElement(Harness, { parsed: genomic, enabled: true, build: 'GRCh38' }));
    });
    expect(hookResult.isLoading).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
    });
    expect(hookResult.isLoading).toBe(true);
    expect(
      sendMessageMock.mock.calls.some((c: any[]) => c[0]?.type === 'FETCH_VARIANT_ENRICHMENT'),
    ).toBe(true);

    const cnv = parseVariant('ERBB2 amplification');
    expect(cnv.isValid).toBe(true);
    await act(async () => {
      root.render(React.createElement(Harness, { parsed: cnv, enabled: true, build: 'GRCh38' }));
    });

    expect(hookResult.isLoading).toBe(false);
    expect(hookResult.progress).toBeNull();
    expect(hookResult.error).toBeNull();
    expect(hookResult.enrichment).toBeNull();
    expect(
      sendMessageMock.mock.calls.some((c: any[]) => c[0]?.type === 'ABORT_VARIANT_ENRICHMENT'),
    ).toBe(true);
  });

  it('H2: normalises pendingNav URLs across www., trailing slashes, and query order while supporting nonces', async () => {
    expect(
      normalisePendingNavKey('https://www.ncbi.nlm.nih.gov/clinvar/search/?assembly=GRCh38&variant=19-14157289-G-C&vh_clear_filters=abc'),
    ).toBe('https://ncbi.nlm.nih.gov/clinvar/search?assembly=GRCh38&variant=19-14157289-G-C');

    const area = createMemoryArea();
    await registerPendingNav(
      area,
      'https://www.ncbi.nlm.nih.gov/clinvar/search/?variant=19-14157289-G-C&assembly=GRCh38',
      1000,
    );
    expect(
      await consumePendingNav(
        area,
        'https://ncbi.nlm.nih.gov/clinvar/search?assembly=GRCh38&variant=19-14157289-G-C&vh_clear_filters=true',
        2000,
      ),
    ).toBe(true);
    // One-shot guarantee preserved
    expect(
      await consumePendingNav(
        area,
        'https://ncbi.nlm.nih.gov/clinvar/search?assembly=GRCh38&variant=19-14157289-G-C',
        2001,
      ),
    ).toBe(false);
  });

  it('M1: produces a new snapshot copy instead of mutating cached finalSnapshot when build liftover hint resolves', async () => {
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('api.genome.ucsc.edu/getData/sequence')) {
        // Trigger mismatch on hg38 (genome says G, user said A), match on lifted hg19 (genome says A)
        const dna = url.includes('genome=hg19') ? 'A' : 'G';
        cb({ success: true, data: { dna } });
        return;
      }
      if (url.includes('api.genebe.net/cloud/api-public/v2/liftover')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            candidates: [{ chr: 'chr7', start: 140453136, end: 140453136, strand: '+' }],
          },
        });
        return;
      }
      cb({ success: true, data: { _id: url } });
    });

    let hookResult: any;
    function Harness({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(React.createElement(Harness, { parsed, enabled: true, build: 'GRCh38' }));
    });
    let initialResult: any;
    await act(async () => {
      initialResult = await hookResult.lookupInstantly(parsed, 'GRCh38');
    });
    // Wait for non-blocking suggestBuildForRefMismatch microtasks
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(initialResult).toBeDefined();
    expect(initialResult.refMismatch).toContain('Reference allele mismatch');
    expect(initialResult.refMismatch).not.toContain('wrong genome build');
    expect(hookResult.enrichment?.refMismatch).toContain('wrong genome build');
    expect(hookResult.enrichment).not.toBe(initialResult);
    expect(memoryCache.get('chr7:g.140753336A>T@GRCh38')?.refMismatch).toContain('wrong genome build');
  });

  it('M2: routes gene-only / CNV ClinVar payloads to gene mode and prevents missing-form false successes', () => {
    const clinvar = INITIAL_PLATFORMS.find((p) => p.id === 'clinvar')!;
    const cnvPayload = formatAutofillVariantForPlatform(
      parseVariant('ERBB2 amplification'),
      clinvar,
      'GRCh38',
      null,
      'ERBB2 amplification',
    );
    expect(cnvPayload.autofillMode).toBe('gene');
    expect(cnvPayload.formatted).toBe('ERBB2');

    // Floating ClinVar input outside any <form> must navigate on ClinVar instead of silent no-op
    document.body.innerHTML = `<input type="text" name="variant" value="" />`;
    const res = fillNCBIForm({
      mode: 'variant',
      value: '19-14157289-G-C',
      genomeBuild: 'GRCh38',
      doc: document,
      pathname: '/clinvar/search/',
      origin: 'https://www.ncbi.nlm.nih.gov',
    });
    expect(res.submitForm).toBeUndefined();
    expect(res.navigateUrl).toBe(
      'https://www.ncbi.nlm.nih.gov/clinvar/search/?variant=19-14157289-G-C&gene=&location=&assembly=GRCh38',
    );

    // Term variant mode clears stale sibling gene/location inputs
    document.body.innerHTML = `
      <form id="term-form">
        <input type="text" name="gene" value="OLD_GENE" />
        <input type="text" name="location" value="1:100" />
        <input type="text" name="term" value="" />
      </form>
    `;
    const termRes = fillNCBIForm({
      mode: 'variant',
      value: 'rs113488022',
      doc: document,
      pathname: '/snp/',
    });
    expect(termRes.success).toBe(true);
    expect(document.querySelector<HTMLInputElement>('input[name="gene"]')?.value).toBe('');
    expect(document.querySelector<HTMLInputElement>('input[name="location"]')?.value).toBe('');
    expect(document.querySelector<HTMLInputElement>('input[name="term"]')?.value).toBe('rs113488022');
  });

  it('M4: highlight scanner ignores closed details/dialog and zero-opacity rows to match visible row', () => {
    document.body.innerHTML = `
      <details><table><tr id="closed-details"><td>p.Val600Glu</td></tr></table></details>
      <dialog><table><tr id="closed-dialog"><td>p.Val600Glu</td></tr></table></dialog>
      <div style="opacity: 0"><table><tr id="invisible-opacity"><td>p.Val600Glu</td></tr></table></div>
      <table><tr id="visible-row"><td>p.Val600Glu</td></tr></table>
    `;
    const el = findMatchingVariantElement(document.body, 'p.Val600Glu');
    expect(el?.closest('tr')?.id).toBe('visible-row');
  });

  it('M5 & L7 & L8 & L9: unifies Retry-After bounds, ClinVar review stars, source tone, and empty refsnp projection', () => {
    // M5 parseRetryAfterSeconds
    expect(parseRetryAfterSeconds('0', 5)).toBe(1);
    expect(parseRetryAfterSeconds('600', 5)).toBe(120);
    expect(parseRetryAfterSeconds('invalid', 7)).toBe(7);

    // L7 getReviewStars consistency
    expect(getReviewStars('no assertion criteria provided')).toBe(0);
    expect(getReviewStars('no criteria')).toBe(0);
    expect(getReviewStars('criteria provided, single submitter')).toBe(1);
    expect(getReviewStars('criteria provided, conflicting interpretations')).toBe(1);
    expect(getReviewStars('criteria provided, multiple submitters, no conflicts')).toBe(2);
    expect(getReviewStars('reviewed by expert panel')).toBe(3);
    expect(getReviewStars('practice guideline')).toBe(4);

    // L8 getEnrichmentSourceTone + formatEnrichmentSourceLabel consistency
    const singleSourceWithStaleLegacy = { source: 'both' as const, sources: ['genebe' as const] };
    expect(getEnrichmentSourceTone(singleSourceWithStaleLegacy)).toBe('genebe');
    expect(formatEnrichmentSourceLabel(singleSourceWithStaleLegacy)).toBe('GeneBe');

    // L9 minimal dbNSFP projection strips unused columns and tabs
    const bloatedDbnsfp = {
      variant: '19-14151082-T-C',
      dataset: '5.4c',
      tabs: {
        basic_annotation: { rows: [{ chr: '19', 'pos(1-based)': 14151082, ref: 'T', alt: 'C', rs_dbSNP: 'rs2512696201', massive_unused_col: 'x'.repeat(2000) }] },
        ancestry_allele: { rows: [{ Ancestral_allele: 'T' }] },
        allele_frequency: { rows: [{ AllofUs_ALL_AC: 2, AllofUs_ALL_AN: 490466, AllofUs_ALL_AF: 0.000004078, '1000Gp3_AF': 0 }] },
      },
    };
    const projected = projectEnrichmentPayload('query.dbnsfp.org', '/data/variant/19-14151082-T-C', bloatedDbnsfp);
    expect(projected.tabs.ancestry_allele).toBeUndefined();
    expect(projected.tabs.basic_annotation.rows[0].massive_unused_col).toBeUndefined();
    expect(projected.tabs.allele_frequency.rows[0].AllofUs_ALL_AF).toBe(0.000004078);
  });
});
