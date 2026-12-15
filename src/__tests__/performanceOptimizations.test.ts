// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseVariant, _clearParseVariantCache } from '../lib/parser';
import { findKnownGeneInText } from '../lib/geneSymbols';
import {
  memoryCache,
  isValidCacheEntry,
  clearEnrichmentCache,
  savePersistentCache,
  DEBOUNCE_MS,
} from '../lib/enrichment/cache';
import { useVariantEnrichment, _resetRateLimits } from '../hooks/useVariantEnrichment';
import * as clinvarDirectModule from '../lib/clinvarDirect';
import * as ncbiAlfaModule from '../lib/ncbiAlfa';
import LiveEnrichmentDetailsCard from '../components/workbench/LiveEnrichmentDetailsCard';
import VariantWorkbench from '../components/VariantWorkbench';
import { THEMES } from '../lib/themes';

vi.mock('../lib/clinvarDirect', async () => {
  const actual = await vi.importActual<typeof clinvarDirectModule>('../lib/clinvarDirect');
  return {
    ...actual,
    resolveClinVarDirect: vi.fn(),
  };
});

vi.mock('../lib/ncbiAlfa', async () => {
  const actual = await vi.importActual<typeof ncbiAlfaModule>('../lib/ncbiAlfa');
  return {
    ...actual,
    resolveNcbiAlfa: vi.fn(),
  };
});

describe('Performance & Bottleneck Optimizations', () => {
  let container: HTMLDivElement;
  let root: any;
  let sendMessageMock: any;

  beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    await clearEnrichmentCache();
    _clearParseVariantCache();
    _resetRateLimits();
    sendMessageMock = vi.fn();
    (globalThis as any).chrome = {
      runtime: { id: 'test', sendMessage: sendMessageMock, lastError: undefined },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    if (container) container.remove();
    delete (globalThis as any).chrome;
  });

  it('uses a snappy 300ms debounce constant instead of 800ms', () => {
    expect(DEBOUNCE_MS).toBe(300);
  });

  it('finds curated genes via single pre-compiled alternation regex with clinical guard against mut shorthand', () => {
    expect(findKnownGeneInText('patient report with BRAF p.Val600Glu')).toBe('BRAF');
    expect(findKnownGeneInText('chr17 BRCA1 exon 11')).toBe('BRCA1');
    expect(findKnownGeneInText('chr7:g.140753336A>T')).toBeUndefined();
    // Guard against shorthand "mut" matching gene MUT
    expect(findKnownGeneInText('c.1799T>A mut')).toBeUndefined();
    expect(findKnownGeneInText('V600E mut.')).toBeUndefined();
    // Real MUT gene input is recognized
    expect(findKnownGeneInText('MUT c.100G>A')).toBe('MUT');
  });

  it('memoizes parseVariant while returning isolated clones and allows clearing cache', () => {
    const first = parseVariant('chr7:g.140753336A>T');
    const second = parseVariant('chr7:g.140753336A>T');
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    // Mutating returned object must not corrupt cached entry
    first.chromosome = '99';
    first.diagnostics.push('mutated');
    const third = parseVariant('chr7:g.140753336A>T');
    expect(third.chromosome).toBe('7');
    expect(third.diagnostics).not.toContain('mutated');

    _clearParseVariantCache();
    const fourth = parseVariant('chr7:g.140753336A>T');
    expect(fourth.chromosome).toBe('7');
  });

  it('retains novel/intergenic variants in cache when enrichmentComplete is true and rejects empty entries across all query types', () => {
    const genomicKey = 'chr7:g.10000000A>T@GRCh38';
    const novelEntry = {
      source: 'none' as const,
      fetchedAt: Date.now(),
      hgvsg: 'chr7:g.10000000A>T',
      enrichmentComplete: true,
    };
    expect(isValidCacheEntry(genomicKey, novelEntry)).toBe(true);

    const incompleteGenomic = {
      source: 'none' as const,
      fetchedAt: Date.now(),
      hgvsg: 'chr7:g.10000000A>T',
    };
    expect(isValidCacheEntry(genomicKey, incompleteGenomic)).toBe(false);

    // Non-genomic (transcript/protein) empty query without complete flag must be rejected
    const transcriptKey = 'NM_000059.3:c.68_69delAG@GRCh38';
    const emptyTranscript = {
      source: 'none' as const,
      fetchedAt: Date.now(),
    };
    expect(isValidCacheEntry(transcriptKey, emptyTranscript)).toBe(false);

    // Completed transcript query is accepted
    const completedTranscript = {
      source: 'none' as const,
      fetchedAt: Date.now(),
      enrichmentComplete: true,
    };
    expect(isValidCacheEntry(transcriptKey, completedTranscript)).toBe(true);
  });

  it('resolves synchronous memoryCache hits immediately on effect without waiting for debounce', async () => {
    const key = 'chr7:g.140753336A>T@GRCh38';
    memoryCache.set(key, {
      rsId: 'rs113488022',
      geneSymbol: 'BRAF',
      source: 'myvariant',
      fetchedAt: Date.now(),
      enrichmentComplete: true,
    });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    // Should resolve immediately in 0ms without dispatching any background messages
    expect(hookResult.isLoading).toBe(false);
    expect(hookResult.enrichment?.rsId).toBe('rs113488022');
    expect(hookResult.enrichment?.geneSymbol).toBe('BRAF');
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('skips duplicate Step 8 VEP region call when Step 0 VEP hgvs already returned transcript_consequences', async () => {
    const calledUrls: string[] = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      calledUrls.push(url);
      if (url.includes('/vep/homo_sapiens/hgvs/')) {
        cb({
          success: true,
          data: [
            {
              seq_region_name: '7',
              start: 140753336,
              end: 140753336,
              allele_string: 'A/T',
              transcript_consequences: [
                {
                  gene_symbol: 'BRAF',
                  transcript_id: 'NM_004333.6',
                  mane_select: 'NM_004333.6',
                  biotype: 'protein_coding',
                  hgvsc: 'NM_004333.6:c.1799T>A',
                  hgvsp: 'NP_004324.2:p.Val600Glu',
                },
              ],
            },
          ],
        });
      } else {
        cb({ success: true, data: {} });
      }
    });

    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({
      clinvarSignificance: 'Pathogenic',
      rsId: 'rs113488022',
    });
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({ alfaAf: 0.0001 });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('NM_004333.6:c.1799T>A');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    const vepHgvsCalls = calledUrls.filter((u) => u.includes('/vep/homo_sapiens/hgvs/'));
    const vepRegionCalls = calledUrls.filter((u) => u.includes('/vep/homo_sapiens/region/'));

    expect(vepHgvsCalls).toHaveLength(1);
    expect(vepRegionCalls).toHaveLength(0);
    expect(hookResult.enrichment?.geneSymbol).toBe('BRAF');
    expect(hookResult.enrichment?.proteinChange).toBe('p.Val600Glu');
    expect(hookResult.enrichment?.enrichmentComplete).toBe(true);
  });

  it('uses native MyVariant assembly=hg38 on GRCh38 without blocking Ensembl /map liftover and parses dbnsfp.cadd.phred + gnomad_exome counts', async () => {
    const calledUrls: string[] = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      calledUrls.push(url);
      if (url.includes('myvariant.info/v1/variant/')) {
        cb({
          success: true,
          data: {
            _id: 'chr7:g.140753336A>T',
            dbsnp: { rsid: 'rs113488022' },
            dbnsfp: {
              cadd: { phred: 29.8 },
              revel: { score: 0.931 },
              genename: ['BRAF'],
            },
            gnomad_exome: {
              af: { af: 0.000004 },
              ac: { ac: 1 },
              an: { an: 251260 },
            },
          },
        });
      } else if (url.includes('api.genome.ucsc.edu/getData/sequence')) {
        cb({ success: true, data: { dna: 'A' } });
      } else {
        cb({ success: true, data: {} });
      }
    });

    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({
      clinvarSignificance: 'Pathogenic',
      rsId: 'rs113488022',
    });
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({ alfaAf: 0.00005 });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(calledUrls.some((u) => u.includes('/map/human/GRCh38/'))).toBe(false);
    expect(
      calledUrls.some((u) => u.includes('myvariant.info/v1/variant/') && u.includes('assembly=hg38')),
    ).toBe(true);
    expect(hookResult.enrichment?.hgvsg).toBe('chr7:g.140753336A>T');
    expect(hookResult.enrichment?.caddPhred).toBe(29.8);
    expect(hookResult.enrichment?.revelScore).toBe(0.931);
    expect(hookResult.enrichment?.gnomadAf).toBe(0.000004);
    expect(hookResult.enrichment?.gnomadAc).toBe(1);
    expect(hookResult.enrichment?.gnomadAn).toBe(251260);
  });

  it('dispatches MyVariant, UCSC ref check, VEP region, gnomAD v4, and ClinVar concurrently at t=0', async () => {
    const calledUrls: string[] = [];
    const pendingCallbacks: Array<() => void> = [];

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      calledUrls.push(url);
      pendingCallbacks.push(() => {
        if (url.includes('api.genome.ucsc.edu/getData/sequence')) {
          cb({ success: true, data: { dna: 'G' } });
        } else {
          cb({ success: true, data: { _id: 'chr1:g.55516888G>A' } });
        }
      });
    });

    let resolveClinvar!: (val: clinvarDirectModule.ClinVarDirectResult) => void;
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockImplementation(
      () => new Promise((resolve) => { resolveClinvar = resolve; }),
    );
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({});

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr1:g.55516888G>A');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    let lookupPromise!: Promise<any>;
    await act(async () => {
      lookupPromise = hookResult.lookupInstantly(parsed, 'GRCh38');
      await Promise.resolve();
      await Promise.resolve();
    });

    // All independent t=0 providers must be in-flight before any response resolves
    expect(calledUrls.some((u) => u.includes('myvariant.info/v1/variant/'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('api.genome.ucsc.edu/getData/sequence'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('/vep/homo_sapiens/region/'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('gnomadExomesVariantsV4_1'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('gnomadGenomesVariantsV4_1'))).toBe(true);
    expect(clinvarDirectModule.resolveClinVarDirect).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingCallbacks.splice(0).forEach((fn) => fn());
      resolveClinvar({});
      await lookupPromise;
    });
  });

  it('merges providers commutatively so lagging MyVariant ClinVar does not overwrite faster ClinVar Direct', async () => {
    let releaseMyVariant!: () => void;
    const myVariantGate = new Promise<void>((resolve) => { releaseMyVariant = resolve; });

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      if (url.includes('myvariant.info/v1/variant/')) {
        myVariantGate.then(() => {
          cb({
            success: true,
            data: {
              _id: 'chr7:g.140753336A>T',
              dbsnp: { rsid: 'rs113488022' },
              clinvar: {
                rcv: [
                  {
                    clinical_significance: 'Uncertain significance',
                    review_status: 'no assertion criteria provided',
                  },
                ],
              },
              dbnsfp: { revel: { score: 0.9 } },
            },
          });
        });
      } else if (url.includes('api.genome.ucsc.edu/getData/sequence')) {
        cb({ success: true, data: { dna: 'A' } });
      } else {
        cb({ success: true, data: {} });
      }
    });

    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({
      clinvarSignificance: 'Pathogenic',
      clinvarReview: 'reviewed by expert panel',
      rsId: 'rs113488022',
    });
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({ alfaAf: 0.0001 });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    let lookupPromise!: Promise<any>;
    await act(async () => {
      lookupPromise = hookResult.lookupInstantly(parsed, 'GRCh38');
      await Promise.resolve();
      await Promise.resolve();
    });

    // Release slower MyVariant after ClinVar Direct already settled
    await act(async () => {
      releaseMyVariant();
      await lookupPromise;
    });

    expect(hookResult.enrichment?.clinvarSignificance).toBe('Pathogenic');
    expect(hookResult.enrichment?.clinvarReview).toBe('reviewed by expert panel');
    expect(hookResult.enrichment?.revelScore).toBe(0.9);
  });

  it('queries MyVariant /v1/query directly for rsID inputs without a wasted /v1/variant 404 hop', async () => {
    const calledUrls: string[] = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      calledUrls.push(url);
      if (url.includes('myvariant.info/v1/query')) {
        cb({
          success: true,
          data: {
            hits: [
              {
                _id: 'chr7:g.140753336A>T',
                dbsnp: { rsid: 'rs113488022' },
                dbnsfp: { revel: { score: 0.931 } },
              },
            ],
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });

    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({
      clinvarSignificance: 'Pathogenic',
      rsId: 'rs113488022',
    });
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({ alfaAf: 0.0001 });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('rs113488022');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });
    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(calledUrls.some((u) => u.includes('myvariant.info/v1/variant/rs113488022'))).toBe(false);
    expect(
      calledUrls.some(
        (u) =>
          u.includes('myvariant.info/v1/query') &&
          decodeURIComponent(u).includes('dbsnp.rsid:rs113488022') &&
          u.includes('assembly=hg38'),
      ),
    ).toBe(true);
    expect(hookResult.enrichment?.revelScore).toBe(0.931);
  });

  it('forwards ABORT_VARIANT_ENRICHMENT messages with requestId when an in-flight lookup is cancelled', async () => {
    const callbacks: Array<() => void> = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      callbacks.push(() => cb?.({ success: true, data: { _id: msg.url } }));
    });

    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({});

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const p1 = parseVariant('chr7:g.140753336A>T');
    const p2 = parseVariant('chr12:g.25245350C>T');

    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed: p1, enabled: true, build: 'GRCh38' }));
    });

    await act(async () => {
      void hookResult.lookupInstantly(p1, 'GRCh38');
      await Promise.resolve();
      await Promise.resolve();
    });

    let p2Promise!: Promise<any>;
    await act(async () => {
      p2Promise = hookResult.lookupInstantly(p2, 'GRCh38');
      await Promise.resolve();
    });

    const abortCalls = sendMessageMock.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'ABORT_VARIANT_ENRICHMENT',
    );
    expect(abortCalls.length).toBeGreaterThanOrEqual(1);
    expect(typeof abortCalls[0][0].requestId).toBe('string');
    expect(typeof abortCalls[0][1]).toBe('function');

    await act(async () => {
      callbacks.splice(0).forEach((fn) => fn());
      await p2Promise;
    });
  });

  it('streams partial enrichment fields and predictors immediately while secondary providers are still loading', async () => {
    const partialEnrichment = {
      source: 'myvariant' as const,
      fetchedAt: Date.now(),
      geneSymbol: 'BRAF',
      rsId: 'rs113488022',
      caddPhred: 29.8,
      revelScore: 0.931,
    };

    await act(async () => {
      root.render(
        React.createElement(LiveEnrichmentDetailsCard, {
          enrichment: partialEnrichment,
          enrichmentLoading: true,
          isLight: true,
          copiedId: null,
          handleCopyValue: () => {},
        }),
      );
    });

    expect(container.textContent).toContain('BRAF');
    expect(container.textContent).toContain('rs113488022');
    expect(container.textContent).not.toContain('Not found in gnomAD');
    expect(container.textContent).not.toContain('Not found in ClinVar');
    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      root.render(
        React.createElement(VariantWorkbench, {
          activeInput: 'chr7:g.140753336A>T',
          setActiveInput: () => {},
          parsed: parseVariant('chr7:g.140753336A>T'),
          handleCopyValue: () => {},
          copiedId: null,
          activeTheme: THEMES[0],
          triggerAlert: () => {},
          genomeBuild: 'GRCh38',
          onGenomeBuildChange: () => {},
          enrichment: partialEnrichment,
          enrichmentLoading: true,
          enrichmentProgress: 'Resolving ClinVar...',
          enrichmentError: null,
          liveEnrichmentEnabled: true,
        }),
      );
    });

    expect(container.textContent).toContain('In Silico Predictors');
    expect(container.textContent).toContain('2 available');
  });

  it('tracks provider errors as incomplete, skips 24h caching, and renders Unavailable instead of Not found', async () => {
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('myvariant.info') || url.includes('gnomadExomesVariantsV4_1')) {
        cb({ success: false, error: 'HTTP 500 Internal Server Error' });
      } else if (url.includes('api.genome.ucsc.edu/getData/sequence')) {
        cb({ success: true, data: { dna: 'A' } });
      } else {
        cb({ success: true, data: {} });
      }
    });

    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockRejectedValue(
      new Error('ClinVar 503 Service Unavailable'),
    );
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({});

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });
    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(hookResult.enrichment?.enrichmentComplete).toBe(false);
    expect(hookResult.enrichment?.providerStatus?.myvariant).toBe('error');
    expect(hookResult.enrichment?.providerStatus?.gnomadV4).toBe('error');
    expect(hookResult.enrichment?.providerStatus?.clinvar).toBe('error');
    expect(memoryCache.get('chr7:g.140753336A>T@GRCh38')).toBeUndefined();

    // Render LiveEnrichmentDetailsCard with errored result -> must NOT say "Not found"
    await act(async () => {
      root.render(
        React.createElement(LiveEnrichmentDetailsCard, {
          enrichment: hookResult.enrichment,
          enrichmentLoading: false,
          isLight: true,
          copiedId: null,
          handleCopyValue: () => {},
        }),
      );
    });
    expect(container.textContent).toContain('Unavailable');
    expect(container.textContent).not.toContain('Not found in gnomAD');
    expect(container.textContent).not.toContain('Not found in ClinVar');

    // Loading state renders accessible skeletons and hides skipped v4 rows on GRCh37
    await act(async () => {
      root.render(
        React.createElement(LiveEnrichmentDetailsCard, {
          enrichment: null,
          enrichmentLoading: true,
          isLight: true,
          copiedId: null,
          handleCopyValue: () => {},
        }),
      );
    });
    const skeletons = container.querySelectorAll('[role="status"][aria-busy="true"]');
    expect(skeletons.length).toBe(4);
    expect(container.innerHTML).toContain('motion-reduce:animate-none');

    await act(async () => {
      root.render(
        React.createElement(LiveEnrichmentDetailsCard, {
          enrichment: {
            source: 'myvariant',
            fetchedAt: Date.now(),
            gnomadAf: 0.001,
            gnomadVersion: 'v2.1 Genome',
            providerStatus: { myvariant: 'ok', gnomadV4: 'skipped', clinvar: 'pending', alfa: 'skipped' },
          },
          enrichmentLoading: true,
          isLight: true,
          copiedId: null,
          handleCopyValue: () => {},
        }),
      );
    });
    expect(container.textContent).toContain('v2.1 Genome:');
    expect(container.textContent).not.toContain('v4 Exome:');
  });

  it('clears stale MyVariant ClinVar when slower ClinVar Direct returns foundUnclassified without writing allele-less hgvsg', async () => {
    let releaseClinvar!: (val: clinvarDirectModule.ClinVarDirectResult) => void;
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockImplementation(
      () => new Promise((resolve) => { releaseClinvar = resolve; }),
    );
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({});

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('myvariant.info/v1/query')) {
        cb({
          success: true,
          data: {
            hits: [
              {
                _id: 'rs113488022',
                dbsnp: { rsid: 'rs113488022' },
                clinvar: {
                  rcv: [{ clinical_significance: 'Stale RCV Pathogenic', review_status: 'no criteria' }],
                },
              },
            ],
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('rs113488022');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    let lookupPromise!: Promise<any>;
    await act(async () => {
      lookupPromise = hookResult.lookupInstantly(parsed, 'GRCh38');
      await Promise.resolve();
      await Promise.resolve();
    });

    // Release unclassified ClinVar Direct AFTER MyVariant wrote stale RCV significance
    await act(async () => {
      releaseClinvar({
        foundUnclassified: true,
        chromosome: '7',
        position: '140753336',
      });
      await lookupPromise;
    });

    expect(hookResult.enrichment?.clinvarSignificance).toBeUndefined();
    expect(hookResult.enrichment?.clinvarReview).toBeUndefined();
    expect(hookResult.enrichment?.hgvsg).toBeUndefined();
  });

  it('keeps loading active when a superseded same-key request settles after refetch() and clears partial data on fatal error', async () => {
    const callbacks: Array<{ reqId: string; url: string; cb: any }> = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      callbacks.push({ reqId: msg.requestId, url: msg.url, cb });
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
    vi.mocked(ncbiAlfaModule.resolveNcbiAlfa).mockResolvedValue({});

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    await act(async () => {
      void hookResult.lookupInstantly(parsed, 'GRCh38');
      await Promise.resolve();
      await Promise.resolve();
    });

    // Verify UUID-formatted requestId
    expect(callbacks[0]?.reqId).toMatch(/^vh_[0-9a-f-]{36}$/i);

    // Supersede on the SAME key via refetch()
    await act(async () => {
      hookResult.refetch();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hookResult.isLoading).toBe(true);

    // Settle the remaining callbacks from attempt 2 so refetch completes cleanly
    await act(async () => {
      callbacks.forEach((c) => c.cb({ success: true, data: {} }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hookResult.isLoading).toBe(false);
  });

  it('aborts 429-retry straggler requests and refetches when enabled toggles false -> true or rsID build changes', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const fetchedUrls: string[] = [];
    let attemptNum = 0;

    try {
      sendMessageMock.mockImplementation((msg: any, cb: any) => {
        if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
          cb?.({ success: true });
          return;
        }
        const url = msg.url || '';
        fetchedUrls.push(url);
        if (url.includes('/vep/homo_sapiens/hgvs/') && attemptNum === 0) {
          attemptNum++;
          // Fail Attempt 1 with 429 (0s backoff under mocked Math.random) while sibling calls remain pending
          cb({ success: false, is429: true, retryAfter: 0.01 });
          return;
        }
        if (url.includes('/vep/homo_sapiens/hgvs/')) {
          cb({ success: false, error: 'Terminal VEP failure after retry' });
          return;
        }
        // Leave sibling ClinVar fetch open on attempt 0 until aborted
        if (url.includes('eutils.ncbi.nlm.nih.gov') && attemptNum <= 1) {
          return;
        }
        cb({ success: true, data: { _id: url } });
      });

      vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockImplementation(async (_q, _b, opts) => {
        await opts?.performFetch?.('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=clinvar&term=test');
        return {};
      });

      let hookResult: any;
      function TestComponent({ parsed, enabled, build }: any) {
        hookResult = useVariantEnrichment(parsed, enabled, build);
        return null;
      }

      const vepFailParsed = parseVariant('NM_004333.6:c.1799T>A');
      await act(async () => {
        root.render(React.createElement(TestComponent, { parsed: vepFailParsed, enabled: true, build: 'GRCh38' }));
      });
      await act(async () => {
        await hookResult.lookupInstantly(vepFailParsed, 'GRCh38');
      });

      // Fatal run error must clear enrichment and record error; 429 retry must have aborted attempt-1 ClinVar straggler
      expect(hookResult.error).toContain('Terminal VEP failure');
      expect(hookResult.enrichment).toBeNull();
      expect(
        sendMessageMock.mock.calls.some((c: any[]) => c[0]?.type === 'ABORT_VARIANT_ENRICHMENT'),
      ).toBe(true);
    } finally {
      randomSpy.mockRestore();
      _resetRateLimits();
    }

    // Disable -> re-enable for the same variant must refetch rather than silently returning early
    await clearEnrichmentCache();
    sendMessageMock.mockClear();
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      cb({ success: true, data: { _id: msg.url } });
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({ rsId: 'rs113488022' });

    let hookResult2: any;
    function TestComponent2({ parsed, enabled, build }: any) {
      hookResult2 = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    vi.useFakeTimers();
    try {
      const rsParsed = parseVariant('rs113488022');
      // First enable so currentQueryKeyRef tracks 'rs113488022@GRCh38'
      await act(async () => {
        root.render(React.createElement(TestComponent2, { parsed: rsParsed, enabled: true, build: 'GRCh38' }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
      });
      expect(
        sendMessageMock.mock.calls.some(
          (c: any[]) => c[0]?.type === 'FETCH_VARIANT_ENRICHMENT' && c[0].url.includes('assembly=hg38'),
        ),
      ).toBe(true);

      // Disable live enrichment, clear cache/mocks, then re-enable for the SAME variant
      await clearEnrichmentCache();
      await act(async () => {
        root.render(React.createElement(TestComponent2, { parsed: rsParsed, enabled: false, build: 'GRCh38' }));
      });
      sendMessageMock.mockClear();
      await act(async () => {
        root.render(React.createElement(TestComponent2, { parsed: rsParsed, enabled: true, build: 'GRCh38' }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
      });
      void hookResult2;
      expect(
        sendMessageMock.mock.calls.some(
          (c: any[]) => c[0]?.type === 'FETCH_VARIANT_ENRICHMENT' && c[0].url.includes('assembly=hg38'),
        ),
      ).toBe(true);

      // Switching build on rsID triggers a new assembly=hg19 query instead of serving GRCh38 cache
      sendMessageMock.mockClear();
      await act(async () => {
        root.render(React.createElement(TestComponent2, { parsed: rsParsed, enabled: true, build: 'GRCh37' }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
      });
      expect(
        sendMessageMock.mock.calls.some(
          (c: any[]) => c[0]?.type === 'FETCH_VARIANT_ENRICHMENT' && c[0].url.includes('assembly=hg19'),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes debounced persistent cache writes immediately on pagehide', async () => {
    await clearEnrichmentCache();
    memoryCache.set('chr7:g.140753336A>T@GRCh38', {
      source: 'myvariant',
      geneSymbol: 'BRAF',
      fetchedAt: Date.now(),
      enrichmentComplete: true,
    });
    savePersistentCache(memoryCache);
    window.dispatchEvent(new Event('pagehide'));

    const stored = localStorage.getItem('variantstream_enrichment_cache_v10');
    expect(stored).toContain('BRAF');
    await clearEnrichmentCache();
  });
});
