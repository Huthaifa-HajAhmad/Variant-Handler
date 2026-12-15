/**
 * Variant Handler — ClinVar direct (R2) unit tests
 *
 * Uses recorded NCBI E-utilities response fixtures so the extraction logic is
 * tested without network access. The fixture mirrors the verified live
 * esummary shape (2026-06-21): germline_classification, variation_loc[] with
 * both GRCh38 + GRCh37 coords (ref/alt empty), variation_xrefs[] with dbSNP.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { searchClinVarByHgvs, searchClinVarByRsId, fetchClinVarSummary, resolveClinVarDirect } from '../lib/clinvarDirect';

// Recorded-ish esummary fixture (CFTR c.1521_1523del, delta-F508-like)
const ESEARCH_RESPONSE = { esearchresult: { idlist: ['169304'] } };
const ESUMMARY_RESPONSE = {
  result: {
    '169304': {
      title: 'NM_000492.4(CFTR):c.1521_1523del (p.Phe508del)',
      germline_classification: {
        description: 'Pathogenic',
        review_status: 'reviewed by expert panel',
      },
      supporting_submissions: { rcv: ['RCV000007380'] },
      variation_set: [
        {
          variation_loc: [
            { assembly_name: 'GRCh38', chr: '7', start: '117559590', stop: '117559593', ref: '', alt: '' },
            { assembly_name: 'GRCh37', chr: '7', start: '117199675', stop: '117199678', ref: '', alt: '' },
          ],
          variation_xrefs: [
            { db_source: 'ClinGen', db_id: 'CA001816' },
            { db_source: 'dbSNP', db_id: '113993960' },
          ],
        },
      ],
    },
  },
};

// Mock the background fetch bridge so no network/chrome is needed.
vi.mock('../lib/clinvarDirect', async () => {
  const actual = await vi.importActual<typeof import('../lib/clinvarDirect')>('../lib/clinvarDirect');
  return {
    ...actual,
    // Override the internal fetchViaBackground by re-exporting the public fns
    // that we then spy on at the module boundary is not possible (they call the
    // internal helper). Instead we mock chrome.runtime.sendMessage globally.
  };
});

// Stub chrome.runtime so fetchViaBackground takes the extension path.
const sendMessageMock = vi.fn();
beforeEach(() => {
  sendMessageMock.mockReset();
  (globalThis as any).chrome = {
    runtime: { id: 'test', sendMessage: sendMessageMock, lastError: undefined },
  };
});

describe('searchClinVarByHgvs', () => {
  it('returns the first ClinVar uid when esearch finds matches', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: ESEARCH_RESPONSE });
    });
    const id = await searchClinVarByHgvs('NM_000492.4:c.1521_1523del');
    expect(id).toBe('169304');
    // Confirm the term was URL-encoded with quoted accession AND change
    const calledUrl = sendMessageMock.mock.calls[0][0].url as string;
    expect(calledUrl).toContain('esearch.fcgi');
    expect(calledUrl).toContain('db=clinvar');
    expect(calledUrl).toContain(encodeURIComponent('"NM_000492.4:c.1521_1523del"'));
  });

  it('returns null when no ClinVar records match', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: { esearchresult: { idlist: [] } } });
    });
    const id = await searchClinVarByHgvs('NM_999999.9:c.1A>T');
    expect(id).toBeNull();
  });

  it('returns null for an input without a colon', async () => {
    const id = await searchClinVarByHgvs('notahgvs');
    expect(id).toBeNull();
    expect(sendMessageMock).not.toHaveBeenCalled();
  });
});

describe('fetchClinVarSummary', () => {
  it('extracts significance, review, RCV, GRCh38 coords, and dbSNP rsID', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: ESUMMARY_RESPONSE });
    });
    const result = await fetchClinVarSummary('169304', 'GRCh38');
    expect(result.clinvarSignificance).toBe('Pathogenic');
    expect(result.clinvarReview).toBe('reviewed by expert panel');
    expect(result.rcvAccession).toBe('RCV000007380');
    expect(result.chromosome).toBe('7');
    expect(result.position).toBe('117559590');
    expect(result.rsId).toBe('rs113993960');
    expect(result.codingChange).toBe('c.1521_1523del');
    expect(result.proteinChange).toBe('p.Phe508del');
  });

  it('matches patch assemblies such as GRCh38.p14', async () => {
    const patchFixture = {
      result: {
        '2': {
          title: 'NM_007294.4(BRCA1):c.4135_4137del (p.Thr1379del)',
          variation_set: [
            {
              variation_loc: [
                { assembly_name: 'GRCh38.p14', chr: '17', start: '43070940', stop: '43070942', ref: '', alt: '' },
              ],
              variation_xrefs: [
                { db_source: 'dbSNP', db_id: 'rs2550305285' },
              ],
            },
          ],
        },
      },
    };
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: patchFixture });
    });
    const result = await fetchClinVarSummary('2', 'GRCh38');
    expect(result.chromosome).toBe('17');
    expect(result.position).toBe('43070940');
    expect(result.rsId).toBe('rs2550305285');
    expect(result.codingChange).toBe('c.4135_4137del');
    expect(result.proteinChange).toBe('p.Thr1379del');
  });

  it('returns GRCh37 coordinates when the GRCh37 build is requested', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: ESUMMARY_RESPONSE });
    });
    const result = await fetchClinVarSummary('169304', 'GRCh37');
    expect(result.chromosome).toBe('7');
    expect(result.position).toBe('117199675');
  });

  it('flags foundUnclassified when a record exists with no germline classification', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({
        success: true,
        data: { result: { '1': { title: 'x', variation_set: [{ variation_xrefs: [], variation_loc: [] }] } } },
      });
    });
    const result = await fetchClinVarSummary('1', 'GRCh38');
    expect(result.foundUnclassified).toBe(true);
    expect(result.clinvarSignificance).toBeUndefined();
  });

  it('correctly extracts c. coding change and p. nonsense variants with asterisk stop codons', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({
        success: true,
        data: {
          result: {
            '999': {
              title: 'NM_000277.3(PAH):c.1222C>T (p.Arg408*)',
              germline_classification: { description: 'Pathogenic' },
              variation_set: [{ variation_xrefs: [], variation_loc: [] }],
            },
          },
        },
      });
    });
    const result = await fetchClinVarSummary('999', 'GRCh38');
    expect(result.codingChange).toBe('c.1222C>T');
    expect(result.proteinChange).toBe('p.Arg408*');
  });
});

describe('resolveClinVarDirect', () => {
  it('chains esearch → esummary and merges the fields', async () => {
    sendMessageMock
      .mockImplementationOnce((_msg: any, _cb: any) => _cb({ success: true, data: ESEARCH_RESPONSE }))
      .mockImplementationOnce((_msg: any, _cb: any) => _cb({ success: true, data: ESUMMARY_RESPONSE }));
    const result = await resolveClinVarDirect('NM_000492.4:c.1521_1523del', 'GRCh38');
    expect(result.clinvarSignificance).toBe('Pathogenic');
    expect(result.rsId).toBe('rs113993960');
  });

  it('returns an empty object (no throw) when ClinVar has no match', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: { esearchresult: { idlist: [] } } });
    });
    const result = await resolveClinVarDirect('NM_999999.9:c.1A>T', 'GRCh38');
    expect(result).toEqual({});
  });

  it('resolves ClinVar directly when queried by rsID', async () => {
    sendMessageMock
      .mockImplementationOnce((_msg: any, _cb: any) => _cb({ success: true, data: ESEARCH_RESPONSE }))
      .mockImplementationOnce((_msg: any, _cb: any) => _cb({ success: true, data: ESUMMARY_RESPONSE }));
    const result = await resolveClinVarDirect('rs113993960', 'GRCh38');
    expect(result.clinvarSignificance).toBe('Pathogenic');
    expect(result.rsId).toBe('rs113993960');
    const calledUrl = sendMessageMock.mock.calls[0][0].url as string;
    expect(calledUrl).toContain('esearch.fcgi');
    expect(calledUrl).toContain(encodeURIComponent('"rs113993960"'));
  });

  it('resolves ClinVar directly when queried by HGVSg and validates target coordinates', async () => {
    const brafEsummary = {
      result: {
        '13961': {
          title: 'NM_004333.6(BRAF):c.1799T>A (p.Val600Glu)',
          germline_classification: {
            description: 'Pathogenic',
            review_status: 'reviewed by expert panel',
          },
          supporting_submissions: { rcv: ['RCV000015002'] },
          variation_set: [
            {
              variation_loc: [
                { assembly_name: 'GRCh38', chr: '7', start: '140753336', stop: '140753336', ref: 'A', alt: 'T' },
                { assembly_name: 'GRCh37', chr: '7', start: '140453136', stop: '140453136', ref: 'A', alt: 'T' },
              ],
              variation_xrefs: [{ db_source: 'dbSNP', db_id: '113488022' }],
            },
          ],
        },
      },
    };
    sendMessageMock
      .mockImplementationOnce((_msg: any, _cb: any) =>
        _cb({ success: true, data: { esearchresult: { idlist: ['13961'] } } }),
      )
      .mockImplementationOnce((_msg: any, _cb: any) => _cb({ success: true, data: brafEsummary }));
    const result = await resolveClinVarDirect('chr7:g.140753336A>T', 'GRCh38');
    expect(result.clinvarSignificance).toBe('Pathogenic');
    expect(result.position).toBe('140753336');
    const calledUrl = sendMessageMock.mock.calls[0][0].url as string;
    expect(calledUrl).toContain('esearch.fcgi');
    expect(calledUrl).toContain(encodeURIComponent('"chr7:g.140753336A>T"'));
  });

  it('rejects ClinVar esummary hits whose variation_loc mismatches the queried build or coordinate', async () => {
    const customFetch = vi
      .fn()
      .mockResolvedValueOnce({ esearchresult: { idlist: ['13961'] } })
      .mockResolvedValueOnce({
        result: {
          '13961': {
            title: 'NM_004333.6(BRAF):c.1799T>A (p.Val600Glu)',
            germline_classification: { description: 'Pathogenic' },
            variation_set: [
              {
                // Querying GRCh37 with the GRCh38 coordinate must reject because GRCh37 is 140453136
                variation_loc: [
                  { assembly_name: 'GRCh38', chr: '7', start: '140753336', stop: '140753336' },
                  { assembly_name: 'GRCh37', chr: '7', start: '140453136', stop: '140453136' },
                ],
                variation_xrefs: [],
              },
            ],
          },
        },
      });

    const result = await resolveClinVarDirect('chr7:g.140753336A>T', 'GRCh37', {
      performFetch: customFetch,
      build: 'GRCh37',
    });
    expect(result).toEqual({});
    expect(customFetch).toHaveBeenCalledTimes(2);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('uses a single-hop build-scoped HGVSg OR query and skips guaranteed-miss fallback for chr genomic inputs', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: { esearchresult: { idlist: [] } } });
    });

    const id = await searchClinVarByHgvs('chr7:g.140753336A>T', { build: 'GRCh38' });
    expect(id).toBeNull();
    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    const decodedTerm = decodeURIComponent(sendMessageMock.mock.calls[0][0].url as string);
    expect(decodedTerm).toContain('"chr7:g.140753336A>T"');
    expect(decodedTerm).toContain('"g.140753336A>T" AND 7[CHR] AND 140753336[CHRPOS38]');

    sendMessageMock.mockClear();
    await searchClinVarByHgvs('chr7:g.140453136A>T', { build: 'GRCh37' });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(sendMessageMock.mock.calls[0][0].url as string)).toContain(
      '"g.140453136A>T" AND 7[CHR] AND 140453136[CHRPOS37]',
    );

    sendMessageMock.mockClear();
    await searchClinVarByHgvs('chrM:g.3243A>G', { build: 'GRCh38' });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(sendMessageMock.mock.calls[0][0].url as string)).toContain('"g.3243A>G" AND MT[CHR]');
  });
});

describe('searchClinVarByRsId', () => {
  it('searches ClinVar using quoted rsID and returns uid', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: ESEARCH_RESPONSE });
    });
    const id = await searchClinVarByRsId('rs113993960');
    expect(id).toBe('169304');
    const calledUrl = sendMessageMock.mock.calls[0][0].url as string;
    expect(calledUrl).toContain('term=' + encodeURIComponent('"rs113993960"'));
  });

  it('handles numeric rsID by prepending rs', async () => {
    sendMessageMock.mockImplementation((_msg: any, _cb: any) => {
      _cb({ success: true, data: ESEARCH_RESPONSE });
    });
    const id = await searchClinVarByRsId('113993960');
    expect(id).toBe('169304');
    const calledUrl = sendMessageMock.mock.calls[0][0].url as string;
    expect(calledUrl).toContain('term=' + encodeURIComponent('"rs113993960"'));
  });

  it('returns null for invalid rsID format', async () => {
    const id = await searchClinVarByRsId('notAnRsId');
    expect(id).toBeNull();
    expect(sendMessageMock).not.toHaveBeenCalled();
  });
});
