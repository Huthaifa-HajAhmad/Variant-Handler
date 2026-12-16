// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseVariant, _clearParseVariantCache } from '../lib/parser';
import { findKnownGeneInText } from '../lib/geneSymbols';
import { DEBOUNCE_MS, memoryCache, isValidCacheEntry, clearEnrichmentCache, savePersistentCache } from '../lib/enrichment/cache';
import { useVariantEnrichment, _resetRateLimits } from '../hooks/useVariantEnrichment';
import { saveProviderConfig, clearProviderConfig, DEFAULT_PROVIDER_CONFIG } from '../lib/enrichment/providerConfig';
import * as clinvarDirectModule from '../lib/clinvarDirect';
import * as allOfUsModule from '../lib/allOfUs';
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

vi.mock('../lib/allOfUs', async () => {
  const actual = await vi.importActual<typeof allOfUsModule>('../lib/allOfUs');
  return {
    ...actual,
    resolveAllOfUs: vi.fn(),
  };
});

describe('Performance & Bottleneck Optimizations', () => {
  let container: HTMLDivElement;
  let root: any;
  let sendMessageMock: any;

  beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    await clearEnrichmentCache();
    clearProviderConfig();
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
      source: 'genebe',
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

  it('skips duplicate VariantValidator call when Step 0 already resolved RefSeq transcript & coordinates', async () => {
    const calledUrls: string[] = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      calledUrls.push(url);
      if (url.includes('rest.variantvalidator.org/VariantValidator/variantvalidator/')) {
        cb({
          success: true,
          data: {
            'NM_004333.6:c.1799T>A': {
              gene_symbol: 'BRAF',
              hgvs_transcript_variant: 'NM_004333.6:c.1799T>A',
              hgvs_predicted_protein_consequence: { tlr: 'NP_004324.2:p.(Val600Glu)' },
              primary_assembly_loci: {
                grch38: { vcf: { chr: '7', pos: '140753336', ref: 'A', alt: 'T' } },
              },
            },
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
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({ allOfUsAf: 0.0001 });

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

    const vvCalls = calledUrls.filter((u) => u.includes('rest.variantvalidator.org/VariantValidator/'));
    expect(vvCalls).toHaveLength(1);
    expect(hookResult.enrichment?.geneSymbol).toBe('BRAF');
    expect(hookResult.enrichment?.proteinChange).toBe('p.Val600Glu');
    expect(hookResult.enrichment?.enrichmentComplete).toBe(true);
  });

  it('uses GeneBe, UCSC CADD v1.7, and dbNSFP Quota Saver mode cleanly without legacy Ensembl/MyVariant hops', async () => {
    const calledUrls: string[] = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      calledUrls.push(url);
      if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        cb({
          success: true,
          data: {
            variants: [
              {
                chr: '7',
                pos: 140753336,
                ref: 'A',
                alt: 'T',
                gene_symbol: 'BRAF',
                dbsnp: 'rs113488022',
                gnomad_exomes_af: 0.000004,
                gnomad_exomes_ac: 1,
                revel_score: 0.931,
                alphamissense_score: 0.992,
                alphamissense_prediction: 'Pathogenic',
              },
            ],
          },
        });
      } else if (url.includes('track=cadd1_7_')) {
        cb({ success: true, data: { cadd1_7_T: [{ value: 29.8 }] } });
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
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({ allOfUsAf: 0.00005 });

    // Enable Quota Saver mode: skips query.dbnsfp.org when GeneBe already resolved revel/amScore/rsId
    saveProviderConfig({ ...DEFAULT_PROVIDER_CONFIG, dbnsfpMode: 'fallback' });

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

    expect(calledUrls.some((u) => u.includes('myvariant.info') || u.includes('rest.ensembl.org'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('query.dbnsfp.org'))).toBe(false); // Quota Saver skipped!
    expect(hookResult.enrichment?.providerStatus?.dbnsfp).toBe('skipped');
    expect(hookResult.enrichment?.hgvsg).toBe('chr7:g.140753336A>T');
    expect(hookResult.enrichment?.caddPhred).toBe(29.8);
    expect(hookResult.enrichment?.revelScore).toBe(0.931);
    expect(hookResult.enrichment?.gnomadAf).toBe(0.000004);
    expect(hookResult.enrichment?.gnomadAc).toBe(1);
    clearProviderConfig();
  });

  it('dispatches GeneBe, ProtVar, UCSC sequence/gnomAD/CADD, dbNSFP CDN, All of Us, and ClinVar concurrently at t=0', async () => {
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
          cb({ success: true, data: {} });
        }
      });
    });

    let resolveClinvar!: (val: clinvarDirectModule.ClinVarDirectResult) => void;
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockImplementation(
      () => new Promise((resolve) => { resolveClinvar = resolve; }),
    );
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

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
    expect(calledUrls.some((u) => u.includes('api.genebe.net/cloud/api-public/v1/variant'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('api.genome.ucsc.edu/getData/sequence'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('www.ebi.ac.uk/ProtVar/api/mapping'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('gnomadExomesVariantsV4_1'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('gnomadGenomesVariantsV4_1'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('track=cadd1_7_'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('query.dbnsfp.org/data/variant/'))).toBe(true);
    expect(allOfUsModule.resolveAllOfUs).toHaveBeenCalledTimes(1);
    expect(clinvarDirectModule.resolveClinVarDirect).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingCallbacks.splice(0).forEach((fn) => fn());
      resolveClinvar({});
      await lookupPromise;
    });
  });

  it('merges providers commutatively so lagging GeneBe ClinVar does not overwrite faster ClinVar Direct', async () => {
    let releaseGeneBe!: () => void;
    const genebeGate = new Promise<void>((resolve) => { releaseGeneBe = resolve; });

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        genebeGate.then(() => {
          cb({
            success: true,
            data: {
              variants: [
                {
                  chr: '7',
                  pos: 140753336,
                  ref: 'A',
                  alt: 'T',
                  dbsnp: 'rs113488022',
                  clinvar_classification: 'Uncertain significance',
                  clinvar_review_status: 'no assertion criteria provided',
                  revel_score: 0.9,
                },
              ],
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
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({ allOfUsAf: 0.0001 });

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

    // Release slower GeneBe after ClinVar Direct already settled
    await act(async () => {
      releaseGeneBe();
      await lookupPromise;
    });

    expect(hookResult.enrichment?.clinvarSignificance).toBe('Pathogenic');
    expect(hookResult.enrichment?.clinvarReview).toBe('reviewed by expert panel');
    expect(hookResult.enrichment?.revelScore).toBe(0.9);
  });

  it('resolves rsID inputs via GeneBe /v2/convert + dbNSFP /api/query concurrently at t=0', async () => {
    const calledUrls: string[] = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      calledUrls.push(url);
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            candidates: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T' }],
          },
        });
      } else if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        cb({
          success: true,
          data: {
            variants: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T', dbsnp: 'rs113488022', revel_score: 0.931 }],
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
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({ allOfUsAf: 0.0001 });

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

    expect(calledUrls.some((u) => u.includes('myvariant.info'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('api.genebe.net/cloud/api-public/v2/convert?id=rs113488022'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('query.dbnsfp.org/api/query'))).toBe(true);
    expect(hookResult.enrichment?.revelScore).toBe(0.931);
  });

  it('forwards ABORT_VARIANT_ENRICHMENT messages with requestId when an in-flight lookup is cancelled', async () => {
    const callbacks: Array<() => void> = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      callbacks.push(() => cb?.({ success: true, data: {} }));
    });

    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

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
      source: 'genebe' as const,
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
    expect(container.textContent).not.toContain('available');
    expect(container.textContent).toContain('29.8');
    expect(container.textContent).toContain('0.931');
  });

  it('tracks provider errors as incomplete, skips 24h caching, and renders Unavailable instead of Not found', async () => {
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('api.genebe.net') || url.includes('gnomadExomesVariantsV4_1')) {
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
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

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
    expect(hookResult.enrichment?.providerStatus?.genebe).toBe('error');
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
            source: 'genebe',
            fetchedAt: Date.now(),
            gnomadAf: 0.001,
            gnomadVersion: 'v4.1 Genome',
            providerStatus: { genebe: 'ok', gnomadV4: 'skipped', clinvar: 'pending', allOfUs: 'skipped' },
          },
          enrichmentLoading: true,
          isLight: true,
          copiedId: null,
          handleCopyValue: () => {},
        }),
      );
    });
    expect(container.textContent).toContain('v4.1 Genome:');
    expect(container.textContent).not.toContain('v4 Exome:');
  });

  it('clears stale GeneBe ClinVar when slower ClinVar Direct returns foundUnclassified without writing allele-less hgvsg', async () => {
    let releaseClinvar!: (val: clinvarDirectModule.ClinVarDirectResult) => void;
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockImplementation(
      () => new Promise((resolve) => { releaseClinvar = resolve; }),
    );
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            candidates: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T' }],
          },
        });
      } else if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        cb({
          success: true,
          data: {
            variants: [
              {
                chr: '7',
                pos: 140753336,
                ref: 'A',
                alt: 'T',
                dbsnp: 'rs113488022',
                clinvar_classification: 'Stale RCV Pathogenic',
                clinvar_review_status: 'no criteria',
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

    // Release unclassified ClinVar Direct AFTER GeneBe wrote stale ClinVar significance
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
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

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
    let attemptNum = 0;

    try {
      sendMessageMock.mockImplementation((msg: any, cb: any) => {
        if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
          cb?.({ success: true });
          return;
        }
        const url = msg.url || '';
        if (url.includes('rest.variantvalidator.org/VariantValidator/') && attemptNum === 0) {
          attemptNum++;
          // Fail Attempt 1 with 429 (0s backoff under mocked Math.random) while sibling calls remain pending
          cb({ success: false, is429: true, retryAfter: 0.01 });
          return;
        }
        if (url.includes('rest.variantvalidator.org/VariantValidator/')) {
          cb({ success: false, error: 'Terminal coordinate lookup failure after retry' });
          return;
        }
        if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
          cb({ success: false, error: 'Terminal coordinate lookup failure after retry' });
          return;
        }
        // Leave sibling ClinVar fetch open on attempt 0 until aborted
        if (url.includes('eutils.ncbi.nlm.nih.gov') && attemptNum <= 1) {
          return;
        }
        cb({ success: true, data: {} });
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

      const vvFailParsed = parseVariant('NM_004333.6:c.1799T>A');
      await act(async () => {
        root.render(React.createElement(TestComponent, { parsed: vvFailParsed, enabled: true, build: 'GRCh38' }));
      });
      await act(async () => {
        await hookResult.lookupInstantly(vvFailParsed, 'GRCh38');
      });

      // Fatal run error must clear enrichment and record error; 429 retry must have aborted attempt-1 ClinVar straggler
      expect(hookResult.error).toContain('Terminal coordinate lookup failure');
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
      cb({ success: true, data: {} });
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
      await act(async () => {
        root.render(React.createElement(TestComponent2, { parsed: rsParsed, enabled: true, build: 'GRCh38' }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
      });
      expect(
        sendMessageMock.mock.calls.some(
          (c: any[]) =>
            c[0]?.type === 'FETCH_VARIANT_ENRICHMENT' &&
            c[0].url.includes('query.dbnsfp.org/api/query') &&
            c[0].body?.genome_build === 'hg38',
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
          (c: any[]) =>
            c[0]?.type === 'FETCH_VARIANT_ENRICHMENT' &&
            c[0].url.includes('query.dbnsfp.org/api/query') &&
            c[0].body?.genome_build === 'hg38',
        ),
      ).toBe(true);

      // Switching build on rsID triggers a new hg19 query instead of serving GRCh38 cache
      sendMessageMock.mockClear();
      await act(async () => {
        root.render(React.createElement(TestComponent2, { parsed: rsParsed, enabled: true, build: 'GRCh37' }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10);
      });
      expect(
        sendMessageMock.mock.calls.some(
          (c: any[]) =>
            c[0]?.type === 'FETCH_VARIANT_ENRICHMENT' &&
            c[0].url.includes('query.dbnsfp.org/api/query') &&
            c[0].body?.genome_build === 'hg19',
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes debounced persistent cache writes immediately on pagehide', async () => {
    await clearEnrichmentCache();
    memoryCache.set('chr7:g.140753336A>T@GRCh38', {
      source: 'genebe',
      geneSymbol: 'BRAF',
      fetchedAt: Date.now(),
      enrichmentComplete: true,
    });
    savePersistentCache(memoryCache);
    window.dispatchEvent(new Event('pagehide'));

    const stored = localStorage.getItem('variantstream_enrichment_cache_v11');
    expect(stored).toContain('BRAF');
    await clearEnrichmentCache();
  });

  it('flags multi-allelic rs113488022 as ambiguous without choosing A>C or caching', async () => {
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'AMBIGUOUS',
            candidates: [
              { chr: '7', pos: 140753336, ref: 'A', alt: 'C' },
              { chr: '7', pos: 140753336, ref: 'A', alt: 'G' },
              { chr: '7', pos: 140753336, ref: 'A', alt: 'T' },
            ],
          },
        });
      } else if (url.includes('query.dbnsfp.org/api/query')) {
        cb({
          success: true,
          data: {
            tabs: {
              basic_annotation: {
                rows: [
                  { chr: '7', 'pos(1-based)': 140753336, ref: 'A', alt: 'C', MANE: 'Select' },
                  { chr: '7', 'pos(1-based)': 140753336, ref: 'A', alt: 'G', MANE: 'Select' },
                  { chr: '7', 'pos(1-based)': 140753336, ref: 'A', alt: 'T', MANE: 'Select' },
                ],
              },
            },
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({ rsId: 'rs113488022' });

    let hookResult: any;
    function Harness({ parsed }: any) {
      hookResult = useVariantEnrichment(parsed, true, 'GRCh38');
      return null;
    }
    const rsParsed = parseVariant('rs113488022');
    await act(async () => {
      root.render(React.createElement(Harness, { parsed: rsParsed }));
    });
    await act(async () => {
      await hookResult.lookupInstantly(rsParsed, 'GRCh38');
    });

    expect(hookResult.enrichment?.ambiguousCandidates).toEqual([
      'chr7:g.140753336A>C',
      'chr7:g.140753336A>G',
      'chr7:g.140753336A>T',
    ]);
    expect(hookResult.enrichment?.hgvsg).toBeUndefined();
    expect(hookResult.enrichment?.validationWarning).toContain('Multiple alleles map to rs113488022');
    expect(memoryCache.get('rs113488022@GRCh38')).toBeUndefined();
  });

  it('resolves GRCh37 liftover via VariantValidator primary locus and safe minus-strand point liftover fallback', async () => {
    // 1. Coding/ENST path lifted via GeneBe convert -> VariantValidator grch37 locus
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            normalizedInput: 'NM_000059.4:c.5946del',
            candidates: [{ chr: '13', pos: 32340300, ref: 'GT', alt: 'G' }],
          },
        });
      } else if (url.includes('rest.variantvalidator.org/VariantValidator/') && url.includes('/GRCh37/NM_000059')) {
        cb({
          success: true,
          data: {
            'NM_000059.4:c.5946del': {
              gene_symbol: 'BRCA2',
              hgvs_transcript_variant: 'NM_000059.4:c.5946del',
              primary_assembly_loci: {
                grch37: { vcf: { chr: '13', pos: '32914437', ref: 'GT', alt: 'G' } },
              },
            },
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});

    let hookResult: any;
    function Harness({ parsed, build }: any) {
      hookResult = useVariantEnrichment(parsed, true, build);
      return null;
    }
    const brcaParsed = parseVariant('ENST00000380152:c.5946del');
    await act(async () => {
      root.render(React.createElement(Harness, { parsed: brcaParsed, build: 'GRCh37' }));
    });
    await act(async () => {
      await hookResult.lookupInstantly(brcaParsed, 'GRCh37');
    });
    expect(hookResult.enrichment?.hgvsg).toBe('chr13:g.32914437_32914438GT>G');

    // 1b. rsID indel on GRCh37 lifted via VariantValidator dual-assembly GRCh38->GRCh37 (never trusting GeneBe liftover alleles)
    await clearEnrichmentCache();
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            candidates: [{ chr: '13', pos: 32340300, ref: 'GT', alt: 'G' }],
          },
        });
      } else if (url.includes('rest.variantvalidator.org/VariantValidator/') && url.includes('/GRCh38/13-32340300-GT-G')) {
        cb({
          success: true,
          data: {
            'NM_000059.4:c.5946del': {
              gene_symbol: 'BRCA2',
              hgvs_transcript_variant: 'NM_000059.4:c.5946del',
              primary_assembly_loci: {
                grch37: { vcf: { chr: '13', pos: '32914437', ref: 'GT', alt: 'G' } },
                grch38: { vcf: { chr: '13', pos: '32340300', ref: 'GT', alt: 'G' } },
              },
            },
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });
    const brcaRsParsed = parseVariant('rs80359550');
    await act(async () => {
      root.render(React.createElement(Harness, { parsed: brcaRsParsed, build: 'GRCh37' }));
    });
    await act(async () => {
      await hookResult.lookupInstantly(brcaRsParsed, 'GRCh37');
    });
    expect(hookResult.enrichment?.hgvsg).toBe('chr13:g.32914437_32914438GT>G');

    // 2. Fallback point liftover with strand === -1 reverse-complements alleles and validates hg19 reference
    await clearEnrichmentCache();
    const calledUrls: string[] = [];
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      calledUrls.push(url);
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            candidates: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T' }],
          },
        });
      } else if (url.includes('api.genebe.net/cloud/api-public/v2/liftover')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            candidates: [{ chr: 'chr7', start: 140453136, end: 140453136, strand: '-' }],
          },
        });
      } else if (url.includes('api.genome.ucsc.edu/getData/sequence')) {
        cb({ success: true, data: { dna: 'T' } });
      } else {
        cb({ success: true, data: {} });
      }
    });

    const rsParsed = parseVariant('rs999999');
    await act(async () => {
      root.render(React.createElement(Harness, { parsed: rsParsed, build: 'GRCh37' }));
    });
    await act(async () => {
      await hookResult.lookupInstantly(rsParsed, 'GRCh37');
    });
    expect(hookResult.enrichment?.hgvsg).toBe('chr7:g.140453136T>A');
    expect(calledUrls.some((u) => u.includes('/v2/liftover?query=chr7%3A140753336'))).toBe(true);
  });

  it('isolates optional-provider 429s, honors enabled=false in lookupInstantly/refetch, and enforces transcript-group & provenance rules', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      sendMessageMock.mockImplementation((msg: any, cb: any) => {
        if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
          cb?.({ success: true });
          return;
        }
        const url = msg.url || '';
        if (url.includes('www.ebi.ac.uk/ProtVar')) {
          // ProtVar hits 429 every time while core providers succeed
          cb({ success: false, is429: true, retryAfter: 0.005 });
        } else if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
          cb({
            success: true,
            data: {
              variants: [
                {
                  chr: '19',
                  pos: 14151082,
                  ref: 'T',
                  alt: 'C',
                  gene_symbol: 'ADGRL1',
                  transcript: 'NM_014921.5',
                  clinvar_classification: 'Uncertain significance',
                  consequences: [
                    {
                      gene_symbol: 'ADGRL1',
                      transcript: 'NM_014921.5',
                      hgvs_c: 'c.4201A>G',
                      hgvs_p: 'p.Ser1401Gly',
                      mane_select: 'MANE_Select',
                    },
                  ],
                },
              ],
            },
          });
        } else if (url.includes('query.dbnsfp.org/data/variant/')) {
          // dbNSFP returns AllofUs AF, which must be ignored on GRCh38 (CDR v8 comes from All of Us API)
          cb({
            success: true,
            data: {
              tabs: {
                basic_annotation: { rows: [{ ref: 'T', alt: 'C', genename: 'ADGRL1' }] },
                allele_frequency: { rows: [{ ref: 'T', alt: 'C', AllofUs_ALL_AC: 99, AllofUs_ALL_AN: 250000, AllofUs_ALL_AF: 0.0004 }] },
              },
            },
          });
        } else {
          cb({ success: true, data: {} });
        }
      });
      vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
      vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({
        allOfUsAf: 3e-6,
        allOfUsAc: 3,
        allOfUsAn: 1068700,
      });

      let hookResult: any;
      function Harness({ parsed, enabled }: any) {
        hookResult = useVariantEnrichment(parsed, enabled, 'GRCh38');
        return null;
      }
      const p1 = parseVariant('19-14151082-T-C');
      await act(async () => {
        root.render(React.createElement(Harness, { parsed: p1, enabled: true }));
      });
      await act(async () => {
        await hookResult.lookupInstantly(p1, 'GRCh38');
      });

      // Partial core results are preserved despite ProtVar 429; GRCh38 All of Us uses CDR v8 not dbNSFP 250K
      expect(hookResult.enrichment?.geneSymbol).toBe('ADGRL1');
      expect(hookResult.enrichment?.providerStatus?.protvar).toBe('error');
      expect(hookResult.enrichment?.allOfUsAc).toBe(3);
      expect(hookResult.enrichment?.allOfUsSource).toBe('cdr-v8');
      expect(hookResult.enrichment?.clinvarSource).toBe('genebe');
      expect(hookResult.error).toBeNull();

      // Optional-provider error entry IS cached & served by isValidCacheEntry
      const cached = memoryCache.get('chr19:g.14151082T>C@GRCh38');
      expect(cached).toBeDefined();
      expect(isValidCacheEntry('chr19:g.14151082T>C@GRCh38', cached)).toBe(true);
      expect(
        isValidCacheEntry('chr19:g.14151082T>C@GRCh38', {
          ...cached!,
          providerStatus: { ...cached!.providerStatus, clinvar: 'pending' },
        }),
      ).toBe(false);

      // lookupInstantly & refetch must respect enabled === false
      sendMessageMock.mockClear();
      await act(async () => {
        root.render(React.createElement(Harness, { parsed: p1, enabled: false }));
      });
      await act(async () => {
        await hookResult.lookupInstantly(parseVariant('chr7:g.140753336A>T'), 'GRCh38');
        hookResult.refetch();
      });
      expect(sendMessageMock).not.toHaveBeenCalled();
    } finally {
      randomSpy.mockRestore();
      _resetRateLimits();
    }
  });

  it('ref-counts shared inFlightRequests and prevents ProtVar isoform p. from sticking over GeneBe MANE p.', async () => {
    let releaseGeneBe!: () => void;
    const geneBeGate = new Promise<void>((resolve) => {
      releaseGeneBe = resolve;
    });

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      if (url.includes('www.ebi.ac.uk/ProtVar')) {
        cb({
          success: true,
          data: {
            content: {
              inputs: [
                {
                  derivedGenomicVariants: [
                    {
                      genes: [
                        {
                          geneName: 'ADGRL1',
                          isoforms: [
                            { canonical: true, canonicalAccession: 'O94910', isoformPosition: 1406, refAA: 'Ser', variantAA: 'Gly' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        });
      } else if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        geneBeGate.then(() => {
          cb({
            success: true,
            data: {
              variants: [
                {
                  chr: '19',
                  pos: 14151082,
                  ref: 'T',
                  alt: 'C',
                  consequences: [
                    {
                      gene_symbol: 'ADGRL1',
                      transcript: 'NM_014921.5',
                      hgvs_c: 'c.4201A>G',
                      hgvs_p: 'p.Ser1401Gly',
                      mane_select: 'MANE_Select',
                    },
                  ],
                },
              ],
            },
          });
        });
      } else {
        cb({ success: true, data: {} });
      }
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

    let hookA: any;
    let hookB: any;
    function ConsumerA({ parsed }: any) {
      hookA = useVariantEnrichment(parsed, true, 'GRCh38');
      return null;
    }
    function ConsumerB({ parsed, show }: any) {
      if (!show) return null;
      hookB = useVariantEnrichment(parsed, true, 'GRCh38');
      return null;
    }

    const v = parseVariant('19-14151082-T-C');
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ConsumerA, { parsed: v }),
          React.createElement(ConsumerB, { parsed: v, show: true }),
        ),
      );
    });

    const pA = hookA.lookupInstantly(v, 'GRCh38');
    const pB = hookB.lookupInstantly(v, 'GRCh38');

    // Unmounting ConsumerB while ConsumerA is still active must NOT abort ConsumerA's shared fetch
    await act(async () => {
      root.render(React.createElement(ConsumerA, { parsed: v }));
    });
    expect(sendMessageMock.mock.calls.some((c: any[]) => c[0]?.type === 'ABORT_VARIANT_ENRICHMENT')).toBe(false);

    releaseGeneBe();
    await act(async () => {
      await Promise.all([pA, pB]);
    });

    expect(hookA.enrichment?.transcript).toBe('NM_014921.5');
    expect(hookA.enrichment?.codingChange).toBe('c.4201A>G');
    expect(hookA.enrichment?.proteinChange).toBe('p.Ser1401Gly');
    expect(hookA.enrichment?.proteinNote).toBeUndefined();
  });

  it('supports Quota Saver (fallback) Step-0 dbNSFP lookup for rsID when GeneBe convert returns null', async () => {
    saveProviderConfig({ ...DEFAULT_PROVIDER_CONFIG, dbnsfpMode: 'fallback' });
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
        cb?.({ success: true });
        return;
      }
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({ success: true, data: { status: 'NOT_FOUND', candidates: [] } });
      } else if (url.includes('query.dbnsfp.org/api/query')) {
        cb({
          success: true,
          data: {
            tabs: {
              basic_annotation: {
                rows: [{ chr: '7', 'pos(1-based)': 140753336, ref: 'A', alt: 'T', genename: 'BRAF', rs_dbSNP: 'rs113488022' }],
              },
            },
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

    let hookResult: any;
    function Harness({ parsed }: any) {
      hookResult = useVariantEnrichment(parsed, true, 'GRCh38');
      return null;
    }
    const rsParsed = parseVariant('rs113488022');
    await act(async () => {
      root.render(React.createElement(Harness, { parsed: rsParsed }));
    });
    await act(async () => {
      await hookResult.lookupInstantly(rsParsed, 'GRCh38');
    });

    expect(hookResult.enrichment?.hgvsg).toBe('chr7:g.140753336A>T');
    expect(hookResult.enrichment?.providerStatus?.dbnsfp).toBe('ok');
  });
});
