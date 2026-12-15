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
  parseApiResponse,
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

describe('parseApiResponse — ClinVar RCV ranking (T14)', () => {
  it('selects the highest-starred RCV entry, not rcv[0]', () => {
    const data = {
      _id: 'test',
      clinvar: {
        rcv: [
          { clinical_significance: 'Uncertain significance', review_status: 'no assertion criteria provided' },
          { clinical_significance: 'Pathogenic', review_status: 'reviewed by expert panel' },
          { clinical_significance: 'Benign', review_status: 'criteria provided, single submitter' },
        ],
      },
    };
    const result = parseApiResponse(data, 'chr7:g.1A>T');
    // expert panel = 3 stars > criteria provided (2) > no assertion (0)
    expect(result.clinvarSignificance).toBe('Pathogenic');
    expect(result.clinvarReview).toBe('reviewed by expert panel');
  });

  it('falls back to the single RCV entry when not an array', () => {
    const data = {
      _id: 'test',
      clinvar: {
        rcv: { clinical_significance: 'Likely pathogenic', review_status: 'criteria provided, multiple submitters, no conflicts' },
      },
    };
    const result = parseApiResponse(data, 'chr7:g.1A>T');
    expect(result.clinvarSignificance).toBe('Likely pathogenic');
  });

  it('returns a none-source record for a notfound body', () => {
    const result = parseApiResponse({ notfound: true }, 'chr7:g.1A>T');
    expect(result.source).toBe('none');
    expect(result.clinvarSignificance).toBeUndefined();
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

  describe('parseApiResponse — gnomadAf fallback and dataset version labels', () => {
    it('uses gnomad_genome.af.af if present and labels v3 Genome (hg38) vs v2.1 Genome (hg19)', () => {
      const data = {
        _id: 'chr7:g.1A>T',
        gnomad_genome: { af: { af: 0.001 } },
        gnomad_exome: { af: { af: 0.002 } }
      };
      const hg38 = parseApiResponse(data, 'chr7:g.1A>T@GRCh38', 'hg38');
      expect(hg38.gnomadAf).toBe(0.001);
      expect(hg38.gnomadVersion).toBe('v3 Genome');

      const hg19 = parseApiResponse(data, 'chr7:g.1A>T@GRCh37', 'hg19');
      expect(hg19.gnomadAf).toBe(0.001);
      expect(hg19.gnomadVersion).toBe('v2.1 Genome');
    });

    it('falls back to gnomad_exome.af.af and labels v2.1 Exome if genome is missing', () => {
      const data = {
        _id: 'chr7:g.1A>T',
        gnomad_exome: { af: { af: 0.002 } }
      };
      const result = parseApiResponse(data, 'chr7:g.1A>T@GRCh38', 'hg38');
      expect(result.gnomadAf).toBe(0.002);
      expect(result.gnomadVersion).toBe('v2.1 Exome');
    });

    it('returns undefined if both are missing', () => {
      const data = {
        _id: 'chr7:g.1A>T'
      };
      const result = parseApiResponse(data, 'chr7:g.1A>T');
      expect(result.gnomadAf).toBeUndefined();
      expect(result.gnomadVersion).toBeUndefined();
    });
  });

  describe('parseApiResponse — canonical UniProt prioritization for AlphaMissense and REVEL', () => {
    it('prioritizes canonical UniProt accession without dash suffix for AlphaMissense and REVEL arrays', () => {
      const data = {
        _id: 'chr2:g.10815934C>T',
        dbnsfp: {
          uniprot: [
            { acc: 'Q9BSC4-2' },
            { acc: 'Q9BSC4' }
          ],
          revel: {
            score: [0.12, 0.94]
          },
          alphamissense: {
            score: [0.7501, 0.922],
            pred: ['B', 'P']
          }
        }
      };
      const result = parseApiResponse(data, 'chr2:g.10815934C>T');
      expect(result.revelScore).toBe(0.94);
      expect(result.amScore).toBe(0.922);
      expect(result.amPred).toBe('P');
    });

    it('falls back to the first entry if no canonical accession is found', () => {
      const data = {
        _id: 'chr2:g.10815934C>T',
        dbnsfp: {
          uniprot: [
            { acc: 'Q9BSC4-2' },
            { acc: 'Q9BSC4-3' }
          ],
          alphamissense: {
            score: [0.7501, 0.922],
            pred: ['B', 'P']
          }
        }
      };
      const result = parseApiResponse(data, 'chr2:g.10815934C>T');
      expect(result.amScore).toBe(0.7501);
    });

    it('falls back to mutpred.accession if uniprot and uniprot_acc are missing', () => {
      const data = {
        _id: 'chr2:g.10815934C>T',
        dbnsfp: {
          mutpred: {
            accession: [
              'Q9BSC4-2',
              'Q9BSC4'
            ]
          },
          alphamissense: {
            score: [0.7501, 0.922],
            pred: ['P', 'P']
          }
        }
      };
      const result = parseApiResponse(data, 'chr2:g.10815934C>T');
      expect(result.amScore).toBe(0.922);
      expect(result.amPred).toBe('P');
    });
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
          cb({ success: true, data: { _id: msg.url } });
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
      expect(wave1Urls.length).toBe(6);
      expect(wave1Urls.some((u) => u.includes('api.genome.ucsc.edu/getData/sequence'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('myvariant.info/v1/variant/'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('/vep/homo_sapiens/region/'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('gnomadExomesVariantsV4_1'))).toBe(true);
      expect(wave1Urls.some((u) => u.includes('gnomadGenomesVariantsV4_1'))).toBe(true);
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

