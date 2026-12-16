// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { useVariantEnrichment, clearEnrichmentCache } from '../hooks/useVariantEnrichment';
import { parseVariant } from '../lib/parser';
import * as clinvarDirectModule from '../lib/clinvarDirect';
import * as allOfUsModule from '../lib/allOfUs';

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

describe('useVariantEnrichment - pure genomic inputs run live ClinVar Direct and All of Us', () => {
  let container: HTMLDivElement;
  let root: any;
  let sendMessageMock: any;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    clearEnrichmentCache();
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

  it('runs ClinVar Direct and All of Us at t=0 for pure genomic input chr7:g.140753336A>T', async () => {
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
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
                transcript: 'NM_004333.6',
                dbsnp: 'rs121913529',
              },
            ],
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });

    const mockClinVarDirect = vi.mocked(clinvarDirectModule.resolveClinVarDirect);
    mockClinVarDirect.mockResolvedValue({
      clinvarSignificance: 'Pathogenic',
      clinvarReview: 'criteria provided, single submitter',
      rsId: 'rs121913529',
    });

    const mockAllOfUs = vi.mocked(allOfUsModule.resolveAllOfUs);
    mockAllOfUs.mockResolvedValue({
      allOfUsAf: 0.000042,
      allOfUsAc: 45,
      allOfUsAn: 1068700,
    });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('chr7:g.140753336A>T');
    expect(parsed.transcript).toBeUndefined();
    expect(parsed.codingChange).toBeUndefined();

    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(mockClinVarDirect).toHaveBeenCalled();
    expect(mockAllOfUs).toHaveBeenCalledWith('7', '140753336', 'A', 'T', expect.any(Function));
    expect(hookResult.enrichment?.allOfUsAf).toBe(0.000042);
    expect(hookResult.enrichment?.allOfUsAc).toBe(45);
    expect(hookResult.enrichment?.allOfUsAn).toBe(1068700);
    expect(hookResult.enrichment?.clinvarSignificance).toBe('Pathogenic');
  });

  it('runs ClinVar Direct by HGVSg when GeneBe returns no variant and runs All of Us by coordinates', async () => {
    sendMessageMock.mockImplementation((_msg: any, cb: any) => {
      cb({ success: true, data: { notfound: true } });
    });

    const mockClinVarDirect = vi.mocked(clinvarDirectModule.resolveClinVarDirect);
    mockClinVarDirect.mockResolvedValue({
      clinvarSignificance: 'Likely pathogenic',
      rsId: 'rs99999999',
    });

    const mockAllOfUs = vi.mocked(allOfUsModule.resolveAllOfUs);
    mockAllOfUs.mockResolvedValue({
      allOfUsAf: 0.001,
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

    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(mockClinVarDirect).toHaveBeenCalledWith(
      expect.stringMatching(/^chr7:g\.140753336A>T/),
      'GRCh38',
      expect.objectContaining({ performFetch: expect.any(Function), build: 'GRCh38' }),
    );
    expect(mockAllOfUs).toHaveBeenCalledWith('7', '140753336', 'A', 'T', expect.any(Function));
    expect(hookResult.enrichment?.allOfUsAf).toBe(0.001);
  });

  it('handles hyphen-separated genomic input 12-25245350-C-T', async () => {
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        cb({
          success: true,
          data: {
            variants: [{ chr: '12', pos: 25245350, ref: 'C', alt: 'T', dbsnp: 'rs121913279' }],
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });

    const mockClinVarDirect = vi.mocked(clinvarDirectModule.resolveClinVarDirect);
    mockClinVarDirect.mockResolvedValue({
      clinvarSignificance: 'Pathogenic',
      rsId: 'rs121913279',
    });

    const mockAllOfUs = vi.mocked(allOfUsModule.resolveAllOfUs);
    mockAllOfUs.mockResolvedValue({
      allOfUsAf: 0.00002,
      allOfUsAc: 21,
      allOfUsAn: 1068700,
    });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('12-25245350-C-T');

    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(mockClinVarDirect).toHaveBeenCalled();
    expect(mockAllOfUs).toHaveBeenCalledWith('12', '25245350', 'C', 'T', expect.any(Function));
    expect(hookResult.enrichment?.clinvarSignificance).toBe('Pathogenic');
    expect(hookResult.enrichment?.allOfUsAf).toBe(0.00002);
  });

  it('keeps existing path intact when transcript and codingChange are present', async () => {
    sendMessageMock.mockImplementation((_msg: any, cb: any) => {
      cb({ success: true, data: {} });
    });

    const mockClinVarDirect = vi.mocked(clinvarDirectModule.resolveClinVarDirect);
    mockClinVarDirect.mockResolvedValue({
      clinvarSignificance: 'Pathogenic',
      rsId: 'rs113993960',
    });

    let hookResult: any;
    function TestComponent({ parsed, enabled, build }: any) {
      hookResult = useVariantEnrichment(parsed, enabled, build);
      return null;
    }

    const parsed = parseVariant('NM_000492.4:c.1521_1523del');

    await act(async () => {
      root.render(React.createElement(TestComponent, { parsed, enabled: true, build: 'GRCh38' }));
    });

    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(mockClinVarDirect).toHaveBeenCalledWith(
      'NM_000492.4:c.1521_1523del',
      'GRCh38',
      expect.objectContaining({ performFetch: expect.any(Function), build: 'GRCh38' }),
    );
    expect(hookResult.enrichment?.clinvarSignificance).toBe('Pathogenic');
  });

  it('treats ClinVar direct lookup failure as non-fatal and continues to All of Us', async () => {
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        cb({
          success: true,
          data: { variants: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T', dbsnp: 'rs121913529' }] },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });

    const mockClinVarDirect = vi.mocked(clinvarDirectModule.resolveClinVarDirect);
    mockClinVarDirect.mockRejectedValue(new Error('Network error on ClinVar'));

    const mockAllOfUs = vi.mocked(allOfUsModule.resolveAllOfUs);
    mockAllOfUs.mockResolvedValue({ allOfUsAf: 0.00005 });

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

    expect(mockAllOfUs).toHaveBeenCalledWith('7', '140753336', 'A', 'T', expect.any(Function));
    expect(hookResult.enrichment?.allOfUsAf).toBe(0.00005);
  });
});
