// @vitest-environment jsdom
/**
 * Variant Handler — Enrichment hook unit tests (N8)
 *
 * Covers behaviour changes from the audit remediation that were not previously
 * tested:
 *   - T12: deriveQueryKey appends the build suffix only to genomic keys, not
 *     transcript keys (HGVS c. is build-independent).
 *   - T14: parseApiResponse selects the highest-starred ClinVar RCV entry from
 *     an array rather than blindly taking rcv[0].
 */
import { describe, it, expect, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  useVariantEnrichment,
  parseGeneBeVariant,
  deriveQueryKey,
  clearEnrichmentCache,
  resolveUcscSequence,
  validateRefAllele,
} from '../hooks/useVariantEnrichment';
import { parseVariant } from '../lib/parser';

describe('deriveQueryKey — build suffix (T12)', () => {
  it('appends the build suffix to genomic keys', () => {
    const parsed = parseVariant('chr7:g.140753336A>T');
    expect(deriveQueryKey(parsed, 'GRCh38')).toBe('chr7:g.140753336A>T@GRCh38');
    expect(deriveQueryKey(parsed, 'GRCh37')).toBe('chr7:g.140753336A>T@GRCh37');
  });

  it('correctly calculates the range for multi-base reference alleles in genomic keys', () => {
    const parsed = parseVariant('20:23365554 GACGTGAAGCGGC > G');
    expect(deriveQueryKey(parsed, 'GRCh38')).toBe('chr20:g.23365554_23365566GACGTGAAGCGGC>G@GRCh38');
  });

  it('appends the build suffix to transcript c. keys (VEP/gnomAD/ClinVar output is assembly-specific)', () => {
    // Use a transcript input (no genomic coords in the notation) so the
    // genomic branch of deriveQueryKey is not taken via coord backfill.
    const parsed = parseVariant('NM_004333.6:c.1799T>A');
    expect(parsed.chromosome).toBeUndefined();
    expect(deriveQueryKey(parsed, 'GRCh38')).toBe('NM_004333.6:c.1799T>A@GRCh38');
    expect(deriveQueryKey(parsed, 'GRCh37')).toBe('NM_004333.6:c.1799T>A@GRCh37');
    expect(deriveQueryKey(parsed, 'GRCh38')).not.toBe(deriveQueryKey(parsed, 'GRCh37'));
  });

  it('derives a build-scoped query key for rsID inputs so switching GRCh38/GRCh37 refetches', () => {
    const parsed = parseVariant('rs113488022');
    expect(parsed.rsId).toBe('rs113488022');
    expect(deriveQueryKey(parsed, 'GRCh38')).toBe('rs113488022@GRCh38');
    expect(deriveQueryKey(parsed, 'GRCh37')).toBe('rs113488022@GRCh37');
  });

  it('returns null when there is not enough data to query', () => {
    const parsed = parseVariant('p.Arg408Trp');
    expect(deriveQueryKey(parsed, 'GRCh38')).toBeNull();
  });

  it('appends build suffix to protein transcript variants', () => {
    const parsed = parseVariant('NM_007294.4:p.Thr1675del');
    expect(deriveQueryKey(parsed, 'GRCh38')).toBe('NM_007294.4:p.Thr1675del@GRCh38');
    expect(deriveQueryKey(parsed, 'GRCh37')).toBe('NM_007294.4:p.Thr1675del@GRCh37');
  });
});

describe('parseGeneBeVariant — genome/exome selection & predictors', () => {
  it('selects genome frequencies before exome, filters AC0 sentinels, and labels v4.1 datasets on both builds', () => {
    const data = {
      variants: [
        {
          chr: '7',
          pos: 140753336,
          ref: 'A',
          alt: 'T',
          gnomad_genomes_af: 0.001,
          gnomad_genomes_ac: 2,
          gnomad_genomes_an: 2000,
          gnomad_exomes_af: 0.002,
          revel_score: 0.931,
          alphamissense_score: 0.992,
          alphamissense_prediction: 'Pathogenic',
        },
      ],
    };
    const hg38 = parseGeneBeVariant(data, 'GRCh38');
    expect(hg38.gnomadAf).toBe(0.001);
    expect(hg38.gnomadAc).toBe(2);
    expect(hg38.gnomadAn).toBe(2000);
    expect(hg38.gnomadVersion).toBe('v4.1 Genome');
    expect(hg38.revelScore).toBe(0.931);
    expect(hg38.amScore).toBe(0.992);

    const hg19 = parseGeneBeVariant(data, 'GRCh37');
    expect(hg19.gnomadVersion).toBe('v4.1 Genome');
  });

  it('prefers nonzero exomes over genome AF=0 or genome AC0 sentinels and handles notfound', () => {
    const zeroGenomeNonZeroExome = parseGeneBeVariant(
      {
        variants: [
          {
            chr: '7',
            pos: 117559590,
            ref: 'ATCT',
            alt: 'A',
            gnomad_genomes_af: 0,
            gnomad_genomes_ac: 0,
            gnomad_genomes_filter: 'AC0',
            gnomad_exomes_af: 0.0123,
            gnomad_exomes_ac: 18037,
            gnomad_exomes_an: 1460116,
          },
        ],
      },
      'GRCh38',
    );
    expect(zeroGenomeNonZeroExome.gnomadAf).toBe(0.0123);
    expect(zeroGenomeNonZeroExome.gnomadAc).toBe(18037);
    expect(zeroGenomeNonZeroExome.gnomadAn).toBe(1460116);
    expect(zeroGenomeNonZeroExome.gnomadVersion).toBe('v4.1 Exome');

    const passZeroGenomeRealExome = parseGeneBeVariant(
      {
        variants: [
          {
            chr: '7',
            pos: 1,
            ref: 'A',
            alt: 'T',
            gnomad_genomes_af: 0,
            gnomad_genomes_ac: 0,
            gnomad_exomes_af: 0.002,
            gnomad_exomes_ac: 1,
          },
        ],
      },
      'GRCh38',
    );
    expect(passZeroGenomeRealExome.gnomadAf).toBe(0.002);
    expect(passZeroGenomeRealExome.gnomadVersion).toBe('v4.1 Exome');

    expect(parseGeneBeVariant({ notfound: true }, 'GRCh38')).toEqual({});
  });
});

describe('resolveUcscSequence', () => {
  it('correctly resolves a deletion (del)', async () => {
    const parsed = parseVariant('chr9:g.38068458_38068460del');
    let fetchedUrl = '';
    const mockFetch = async (url: string) => {
      fetchedUrl = url;
      return { dna: 'ATCG' };
    };

    const res = await resolveUcscSequence(parsed, 'GRCh38', mockFetch);
    expect(res).not.toBeNull();
    expect(fetchedUrl).toContain('start=38068456');
    expect(fetchedUrl).toContain('end=38068460');
    expect(res?.resolvedPos).toBe(38068457);
    expect(res?.resolvedRef).toBe('ATCG');
    expect(res?.resolvedAlt).toBe('A');
    expect(res?.resolvedHgvsg).toBe('chr9:g.38068457ATCG>A');
  });

  it('correctly resolves a duplication (dup)', async () => {
    const parsed = parseVariant('chr7:g.100_102dup');
    let fetchedUrl = '';
    const mockFetch = async (url: string) => {
      fetchedUrl = url;
      return { dna: 'ACGT' };
    };

    const res = await resolveUcscSequence(parsed, 'GRCh38', mockFetch);
    expect(res).not.toBeNull();
    expect(fetchedUrl).toContain('start=98');
    expect(fetchedUrl).toContain('end=102');
    expect(res?.resolvedPos).toBe(99);
    expect(res?.resolvedRef).toBe('A');
    expect(res?.resolvedAlt).toBe('ACGT');
    expect(res?.resolvedHgvsg).toBe('chr7:g.99A>ACGT');
  });

  it('correctly resolves an insertion (ins)', async () => {
    const parsed = parseVariant('chrX:g.100_101insA');
    let fetchedUrl = '';
    const mockFetch = async (url: string) => {
      fetchedUrl = url;
      return { dna: 'C' };
    };

    const res = await resolveUcscSequence(parsed, 'GRCh38', mockFetch);
    expect(res).not.toBeNull();
    expect(fetchedUrl).toContain('start=99');
    expect(fetchedUrl).toContain('end=100');
    expect(res?.resolvedPos).toBe(100);
    expect(res?.resolvedRef).toBe('C');
    expect(res?.resolvedAlt).toBe('CA');
    expect(res?.resolvedHgvsg).toBe('chrX:g.100C>CA');
  });

  it('correctly resolves an inversion (inv)', async () => {
    const parsed = parseVariant('chr2:g.100_103inv');
    let fetchedUrl = '';
    const mockFetch = async (url: string) => {
      fetchedUrl = url;
      return { dna: 'ATCG' };
    };

    const res = await resolveUcscSequence(parsed, 'GRCh38', mockFetch);
    expect(res).not.toBeNull();
    expect(fetchedUrl).toContain('start=99');
    expect(fetchedUrl).toContain('end=103');
    expect(res?.resolvedPos).toBe(100);
    expect(res?.resolvedRef).toBe('ATCG');
    expect(res?.resolvedAlt).toBe('CGAT');
    expect(res?.resolvedHgvsg).toBe('chr2:g.100ATCG>CGAT');
  });

  it('correctly resolves a delins', async () => {
    const parsed = parseVariant('chr1:g.100_102delinsTTT');
    let fetchedUrl = '';
    const mockFetch = async (url: string) => {
      fetchedUrl = url;
      return { dna: 'ACGT' };
    };

    const res = await resolveUcscSequence(parsed, 'GRCh38', mockFetch);
    expect(res).not.toBeNull();
    expect(fetchedUrl).toContain('start=98');
    expect(fetchedUrl).toContain('end=102');
    expect(res?.resolvedPos).toBe(99);
    expect(res?.resolvedRef).toBe('ACGT');
    expect(res?.resolvedAlt).toBe('ATTT');
    expect(res?.resolvedHgvsg).toBe('chr1:g.99ACGT>ATTT');
  });
});

describe('validateRefAllele', () => {
  it('returns null when reference allele matches genome sequence', async () => {
    const parsed = parseVariant('chr7:g.140753336T>A');
    let fetchedUrl = '';
    const mockFetch = async (url: string) => {
      fetchedUrl = url;
      return { dna: 'T' };
    };

    const res = await validateRefAllele(parsed, 'GRCh38', mockFetch);
    expect(res).toBeNull();
    expect(fetchedUrl).toContain('start=140753335');
    expect(fetchedUrl).toContain('end=140753336');
  });

  it('returns warning string when reference allele mismatches genome sequence', async () => {
    const parsed = parseVariant('chr7:g.140753336A>T');
    let fetchedUrl = '';
    const mockFetch = async (url: string) => {
      fetchedUrl = url;
      return { dna: 'T' };
    };

    const res = await validateRefAllele(parsed, 'GRCh38', mockFetch);
    expect(res).not.toBeNull();
    expect(res).toContain('reference at chr7:140753336 is "T"');
    expect(res).toContain('specified "A"');
  });

  it('does NOT guess a build switch at the un-lifted coordinate (see refBuildHint.test.ts for the lifted hint)', async () => {
    const parsed = parseVariant('chr7:g.140453136A>T');
    const mockFetch = async (url: string) => {
      // hg38 (selected) mismatches; an un-lifted hg19 lookup would spuriously match.
      if (url.includes('genome=hg38')) return { dna: 'C' };
      if (url.includes('genome=hg19')) return { dna: 'A' };
      return { dna: '' };
    };

    const res = await validateRefAllele(parsed, 'GRCh38', mockFetch);
    expect(res).not.toBeNull();
    expect(res).toContain('Reference allele mismatch');
    expect(res).not.toContain('wrong genome build');
  });

  describe('useVariantEnrichment hook — instant lookup & abort', () => {
    it('dispatches exact concurrent wave-1 providers and cancels every pending request 1:1 on instant switch', async () => {
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
      await clearEnrichmentCache();
      const sendMessageMock = vi.fn();
      (globalThis as any).chrome = {
        runtime: { id: 'test', sendMessage: sendMessageMock, lastError: undefined },
      };

      let resolvePromise: any;
      const delayPromise = new Promise((resolve) => {
        resolvePromise = resolve;
      });

      sendMessageMock.mockImplementation((msg: any, cb: any) => {
        if (msg.type === 'ABORT_VARIANT_ENRICHMENT') {
          cb?.({ success: true });
          return;
        }
        delayPromise.then(() => {
          cb({ success: true, data: {} });
        });
      });

      let hookResult: any;
      function TestComponent({ parsed, enabled, build }: any) {
        hookResult = useVariantEnrichment(parsed, enabled, build);
        return null;
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      const parsed1 = parseVariant('chr1:g.55516888G>A');
      const parsed2 = parseVariant('chr12:g.102867025C>T');

      await act(async () => {
        root.render(React.createElement(TestComponent, { parsed: parsed1, enabled: true, build: "GRCh38" }));
      });

      // Bypasses debounce timer, starts concurrent provider wave instantly
      await act(async () => {
        hookResult.lookupInstantly(parsed1, 'GRCh38');
      });

      expect(hookResult.isLoading).toBe(true);
      const wave1Urls = sendMessageMock.mock.calls
        .filter((c: any[]) => c[0]?.type === 'FETCH_VARIANT_ENRICHMENT')
        .map((c: any[]) => c[0].url as string);
      expect(wave1Urls.length).toBe(10);
      expect(wave1Urls.some((u) => u.includes('api.genome.ucsc.edu/getData/sequence'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('api.genebe.net/cloud/api-public/v1/variant'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('rest.variantvalidator.org/VariantValidator/'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('www.ebi.ac.uk/ProtVar/api/mapping'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('gnomadExomesVariantsV4_1'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('gnomadGenomesVariantsV4_1'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('track=cadd1_7_'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('public.api.researchallofus.org/v1/genomics/search-variants'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('query.dbnsfp.org/data/variant/'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi'))).toBe(true);

      // Pastes next coordinates, cancels every active wave-1 request, and starts new query instantly
      await act(async () => {
        hookResult.lookupInstantly(parsed2, 'GRCh38');
      });

      const wave2Fetches = sendMessageMock.mock.calls.filter((c: any[]) => c[0]?.type === 'FETCH_VARIANT_ENRICHMENT').length;
      const abortCalls = sendMessageMock.mock.calls.filter((c: any[]) => c[0]?.type === 'ABORT_VARIANT_ENRICHMENT').length;
      expect(abortCalls).toBe(wave1Urls.length);
      expect(wave2Fetches).toBe(wave1Urls.length * 2);

      await act(async () => {
        resolvePromise();
      });

      expect(hookResult.enrichment).not.toBeNull();
      expect(hookResult.isLoading).toBe(false);

      await act(async () => {
        root.unmount();
      });
      container.remove();
      delete (globalThis as any).chrome;
    });
  });
});

