// @vitest-environment jsdom
/**
 * Step 0 (coordinate resolution) can already query VariantValidator or dbNSFP.
 * The concurrent provider tasks must then skip their own query instead of
 * sending a second request to the same rate-limited service.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { parseVariant, _clearParseVariantCache } from '../lib/parser';
import { clearEnrichmentCache } from '../lib/enrichment/cache';
import { useVariantEnrichment, _resetRateLimits } from '../hooks/useVariantEnrichment';
import { clearProviderConfig } from '../lib/enrichment/providerConfig';
import { GenomeBuild } from '../utils/genomeBuild';
import * as clinvarDirectModule from '../lib/clinvarDirect';

vi.mock('../lib/clinvarDirect', async () => {
  const actual = await vi.importActual<typeof clinvarDirectModule>('../lib/clinvarDirect');
  return { ...actual, resolveClinVarDirect: vi.fn().mockResolvedValue({}) };
});

type Responder = (url: string) => unknown;

describe('enrichment pipeline does not repeat Step 0 provider queries', () => {
  let container: HTMLDivElement;
  let root: Root;
  let requestedUrls: string[];

  function routeRequests(respond: Responder) {
    requestedUrls = [];
    const sendMessage = vi.fn((msg: any, cb: any) => {
      if (msg.type === 'ABORT_VARIANT_ENRICHMENT') return cb?.({ success: true });
      requestedUrls.push(msg.url);
      cb({ success: true, data: respond(msg.url) ?? {} });
    });
    (globalThis as any).chrome = { runtime: { id: 'test', sendMessage, lastError: undefined } };
  }

  async function lookup(input: string, build: GenomeBuild) {
    let api!: ReturnType<typeof useVariantEnrichment>;
    function Harness({ parsed }: { parsed: ReturnType<typeof parseVariant> }) {
      api = useVariantEnrichment(parsed, true, build);
      return null;
    }
    const parsed = parseVariant(input);
    await act(async () => root.render(React.createElement(Harness, { parsed })));
    await act(async () => {
      await api.lookupInstantly(parsed, build);
    });
    return api.enrichment;
  }

  beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    await clearEnrichmentCache();
    clearProviderConfig();
    _clearParseVariantCache();
    _resetRateLimits();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as any).chrome;
  });

  it('queries VariantValidator once when Step 0 lifts a transcript input to GRCh37', async () => {
    routeRequests((url) => {
      if (url.includes('/v2/convert')) {
        return {
          status: 'RESOLVED',
          normalizedInput: 'NM_000059.4:c.5946del',
          candidates: [{ chr: '13', pos: 32340300, ref: 'GT', alt: 'G' }],
        };
      }
      if (url.includes('rest.variantvalidator.org') && url.includes('/GRCh37/NM_000059')) {
        return {
          'NM_000059.4:c.5946del': {
            gene_symbol: 'BRCA2',
            hgvs_transcript_variant: 'NM_000059.4:c.5946del',
            primary_assembly_loci: { grch37: { vcf: { chr: '13', pos: '32914437', ref: 'GT', alt: 'G' } } },
          },
        };
      }
      return undefined;
    });

    const enrichment = await lookup('ENST00000380152:c.5946del', 'GRCh37');

    expect(enrichment?.hgvsg).toBe('chr13:g.32914437_32914438GT>G');
    expect(requestedUrls.filter((u) => u.includes('rest.variantvalidator.org'))).toHaveLength(1);
    expect(enrichment?.providerStatus?.variantvalidator).toBe('ok');
  });

  it('queries dbNSFP once when Step 0 already used it to resolve an rsID', async () => {
    routeRequests((url) => {
      if (url.includes('/v2/convert')) {
        return { status: 'RESOLVED', candidates: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T' }] };
      }
      if (url.includes('query.dbnsfp.org')) {
        return {
          tabs: {
            basic_annotation: {
              rows: [{ chr: '7', 'pos(1-based)': 140753336, ref: 'A', alt: 'T', genename: 'BRAF', MANE: 'Select' }],
            },
          },
        };
      }
      return undefined;
    });

    const enrichment = await lookup('rs113488023', 'GRCh38');

    expect(enrichment?.hgvsg).toBe('chr7:g.140753336A>T');
    expect(requestedUrls.filter((u) => u.includes('query.dbnsfp.org'))).toHaveLength(1);
    expect(enrichment?.providerStatus?.dbnsfp).toBe('ok');
  });
});
