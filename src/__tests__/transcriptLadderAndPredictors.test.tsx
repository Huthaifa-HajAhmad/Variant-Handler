// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseVariant, _clearParseVariantCache } from '../lib/parser';
import {
  deriveQueryKey,
  clearEnrichmentCache,
  memoryCache,
} from '../lib/enrichment/cache';
import {
  createTranscriptMergeState,
  mergeTranscriptCandidate,
  compareTranscriptAccessions,
} from '../lib/enrichment/transcriptLadder';
import { EnrichmentData } from '../lib/enrichment/types';
import { projectEnrichmentPayload } from '../background/payloadProjection';
import { parseGeneBeVariant } from '../lib/genebe';
import { parseVariantValidatorResponse, resolveVariantValidator } from '../lib/variantValidator';
import { parseDbnsfpResponse } from '../lib/dbnsfp';
import { useVariantEnrichment, _resetRateLimits } from '../hooks/useVariantEnrichment';
import { clearProviderConfig } from '../lib/enrichment/providerConfig';
import * as clinvarDirectModule from '../lib/clinvarDirect';
import * as allOfUsModule from '../lib/allOfUs';
import QueryStatusCard from '../components/workbench/QueryStatusCard';
import InSilicoPredictorsCard from '../components/workbench/InSilicoPredictorsCard';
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

describe('Transcript ladder arbitration, clinical predictors & Workbench states', () => {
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

  it('keeps transcript label merging arrival-order-independent and enforces exact version pinning', () => {
    expect(compareTranscriptAccessions('NM_007294.3', 'NM_007294.4')).toBe('version-mismatch');
    expect(compareTranscriptAccessions('NM_007294', 'NM_007294.4')).toBe('unversioned-match');

    // Arrival order independence on exact transcript NM_007294.3
    const makeBase = (): EnrichmentData => ({
      source: 'none',
      fetchedAt: Date.now(),
      transcript: 'NM_007294.3',
    });
    const gbAlt = { sourceRank: 1 as const, transcript: 'NM_007294.3', transcriptLabel: 'Alternative' as const };
    const vvMane = { sourceRank: 2 as const, transcript: 'NM_007294.3', transcriptLabel: 'MANE Select' as const };

    const tGbFirst = makeBase();
    const s1 = createTranscriptMergeState({
      explicitUserTranscript: 'NM_007294.3',
      userHasProtein: false,
      preserveUserGene: false,
    });
    mergeTranscriptCandidate(tGbFirst, s1, gbAlt);
    mergeTranscriptCandidate(tGbFirst, s1, vvMane);

    const tVvFirst = makeBase();
    const s2 = createTranscriptMergeState({
      explicitUserTranscript: 'NM_007294.3',
      userHasProtein: false,
      preserveUserGene: false,
    });
    mergeTranscriptCandidate(tVvFirst, s2, vvMane);
    mergeTranscriptCandidate(tVvFirst, s2, gbAlt);

    expect(tGbFirst.transcriptLabel).toBe('MANE Select');
    expect(tVvFirst.transcriptLabel).toBe('MANE Select');

    // Also commutative when GeneBe claims higher tier and VV claims Alternative on exact version
    const gbMane = { sourceRank: 1 as const, transcript: 'NM_007294.3', transcriptLabel: 'MANE Select' as const };
    const vvAlt = { sourceRank: 2 as const, transcript: 'NM_007294.3', transcriptLabel: 'Alternative' as const };
    const a1 = makeBase();
    const sa1 = createTranscriptMergeState({ explicitUserTranscript: 'NM_007294.3', userHasProtein: false, preserveUserGene: false });
    mergeTranscriptCandidate(a1, sa1, gbMane);
    mergeTranscriptCandidate(a1, sa1, vvAlt);
    const a2 = makeBase();
    const sa2 = createTranscriptMergeState({ explicitUserTranscript: 'NM_007294.3', userHasProtein: false, preserveUserGene: false });
    mergeTranscriptCandidate(a2, sa2, vvAlt);
    mergeTranscriptCandidate(a2, sa2, gbMane);
    expect(a1.transcriptLabel).toBe('MANE Select');
    expect(a2.transcriptLabel).toBe('MANE Select');

    // Explicit .3 never borrows .4's MANE Select label or proteinChange in state or UI
    const pinnedV3 = makeBase();
    const sp3 = createTranscriptMergeState({
      explicitUserTranscript: 'NM_007294.3',
      userHasProtein: false,
      preserveUserGene: false,
    });
    const accepted = mergeTranscriptCandidate(pinnedV3, sp3, {
      sourceRank: 2,
      transcript: 'NM_007294.4',
      transcriptLabel: 'MANE Select',
      proteinChange: 'p.Gln1756Profs',
    });
    expect(accepted).toBe(false);
    expect(pinnedV3.transcriptLabel).toBeUndefined();
    expect(pinnedV3.proteinChange).toBeUndefined();

    // Unversioned NM_007294 upgrades cleanly to NM_007294.4 + MANE Select
    const unversioned: EnrichmentData = { source: 'none', fetchedAt: Date.now(), transcript: 'NM_007294' };
    const su = createTranscriptMergeState({
      explicitUserTranscript: 'NM_007294',
      userHasProtein: false,
      preserveUserGene: false,
    });
    mergeTranscriptCandidate(unversioned, su, {
      sourceRank: 2,
      transcript: 'NM_007294.4',
      transcriptLabel: 'MANE Select',
      proteinChange: 'p.Gln1756Profs',
    });
    expect(unversioned.transcript).toBe('NM_007294.4');
    expect(unversioned.transcriptLabel).toBe('MANE Select');
  });

  it('refuses to render mismatched transcript version badge in VariantWorkbench and clears stale dbNSFP amPred on GeneBe amScore', async () => {
    const parsed = parseVariant('NM_007294.3:c.5266dup');
    await act(async () => {
      root.render(
        <VariantWorkbench
          activeInput="NM_007294.3:c.5266dup"
          setActiveInput={() => {}}
          parsed={parsed}
          handleCopyValue={() => {}}
          copiedId={null}
          activeTheme={THEMES[0]}
          triggerAlert={() => {}}
          genomeBuild="GRCh38"
          onGenomeBuildChange={() => {}}
          enrichment={{
            source: 'genebe',
            sources: ['genebe'],
            transcript: 'NM_007294.4',
            transcriptLabel: 'MANE Select',
            fetchedAt: Date.now(),
          }}
          enrichmentLoading={false}
          enrichmentError={null}
          liveEnrichmentEnabled={true}
        />,
      );
    });
    expect(container.querySelector('#coding-transcript-badge')).toBeNull();

    // Atomic score + prediction pairing: dbNSFP resolves first with no score & amPred='Pathogenic',
    // then GeneBe resolves with amScore=0.100 & no amPred -> old amPred must be cleared!
    let resolveGeneBe!: () => void;
    const gbGate = new Promise<void>((resolve) => {
      resolveGeneBe = resolve;
    });
    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('query.dbnsfp.org/data/variant/')) {
        cb({
          success: true,
          data: {
            tabs: {
              basic_annotation: { rows: [{ ref: 'A', alt: 'T', AlphaMissense_pred: 'Pathogenic' }] },
            },
          },
        });
      } else if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        gbGate.then(() => {
          cb({
            success: true,
            data: {
              variants: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T', alphamissense_score: 0.1 }],
            },
          });
        });
      } else {
        cb({ success: true, data: {} });
      }
    });
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockResolvedValue({});
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

    let hookResult: any;
    function Harness({ p }: any) {
      hookResult = useVariantEnrichment(p, true, 'GRCh38');
      return null;
    }
    const snv = parseVariant('chr7:g.140753336A>T');
    await act(async () => {
      root.render(<Harness p={snv} />);
    });
    const lookupPromise = hookResult.lookupInstantly(snv, 'GRCh38');
    resolveGeneBe();
    await act(async () => {
      await lookupPromise;
    });
    expect(hookResult.enrichment?.amScore).toBe(0.1);
    expect(hookResult.enrichment?.amPred).toBeUndefined();
  });

  it('treats GENE_TO_DEFAULT_TRANSCRIPT as backfilled so SCN5A p.Ala1828Ser resolves MANE Select NM_000335.5', async () => {
    const parsed = parseVariant('SCN5A p.Ala1828Ser');
    expect(parsed.transcriptBackfilled).toBe(true);
    expect(deriveQueryKey(parsed, 'GRCh38')).toBe('SCN5A:p.Ala1828Ser@GRCh38');

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            normalizedInput: 'NM_198056.3:c.5482G>T',
            candidates: [{ chr: '3', pos: 38550890, ref: 'C', alt: 'A', hgvsG: 'NC_000003.12:g.38550890C>A' }],
          },
        });
      } else if (url.includes('rest.variantvalidator.org/VariantValidator/variantvalidator/GRCh38/3-38550890-C-A/mane')) {
        cb({
          success: true,
          data: {
            'NM_000335.5:c.5479G>T': {
              gene_symbol: 'SCN5A',
              hgvs_transcript_variant: 'NM_000335.5:c.5479G>T',
              hgvs_predicted_protein_consequence: { tlr: 'NP_000326.2:p.(Ala1827Ser)' },
              annotations: { mane_select: true, mane_plus_clinical: false, refseq_select: true },
              primary_assembly_loci: {
                grch38: { vcf: { chr: '3', pos: '38550890', ref: 'C', alt: 'A' } },
              },
            },
            'NM_001099404.2:c.5482G>T': {
              gene_symbol: 'SCN5A',
              hgvs_transcript_variant: 'NM_001099404.2:c.5482G>T',
              annotations: { mane_select: false, mane_plus_clinical: true, refseq_select: false },
              primary_assembly_loci: {
                grch38: { vcf: { chr: '3', pos: '38550890', ref: 'C', alt: 'A' } },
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
    function Harness({ p }: any) {
      hookResult = useVariantEnrichment(p, true, 'GRCh38');
      return null;
    }
    await act(async () => {
      root.render(<Harness p={parsed} />);
    });
    await act(async () => {
      await hookResult.lookupInstantly(parsed, 'GRCh38');
    });

    expect(hookResult.enrichment?.transcript).toBe('NM_000335.5');
    expect(hookResult.enrichment?.transcriptLabel).toBe('MANE Select');
    expect(hookResult.enrichment?.codingChange).toBe('c.5479G>T');
    expect(hookResult.enrichment?.proteinChange).toBe('p.Ala1827Ser');
  });

  it('prevents chimeric <MANE_Select_tx>:<user_c.> pairs on gene-level c. inputs and keeps separate genomic cache', async () => {
    // Gene-level c.5482G>T (SCN5A exon 28 / MANE Plus Clinical) must NOT merge with NM_000335.5 (c.5479G>T)
    const parsedGeneC = parseVariant('SCN5A:c.5482G>T');
    expect(parsedGeneC.transcriptBackfilled).toBe(true);
    expect(deriveQueryKey(parsedGeneC, 'GRCh38')).toBe('SCN5A:c.5482G>T@GRCh38');

    const clinvarQueries: string[] = [];
    vi.mocked(clinvarDirectModule.resolveClinVarDirect).mockImplementation(async (q) => {
      clinvarQueries.push(q);
      return {};
    });
    vi.mocked(allOfUsModule.resolveAllOfUs).mockResolvedValue({});

    sendMessageMock.mockImplementation((msg: any, cb: any) => {
      const url = msg.url || '';
      if (url.includes('api.genebe.net/cloud/api-public/v2/convert')) {
        cb({
          success: true,
          data: {
            status: 'RESOLVED',
            normalizedInput: 'NM_198056.3:c.5482G>T',
            candidates: [{ chr: '3', pos: 38550890, ref: 'C', alt: 'A' }],
          },
        });
      } else if (url.includes('api.genebe.net/cloud/api-public/v1/variant')) {
        cb({
          success: true,
          data: {
            variants: [
              {
                chr: '3',
                pos: 38550890,
                ref: 'C',
                alt: 'A',
                consequences: [
                  {
                    gene_symbol: 'SCN5A',
                    transcript: 'NM_000335.5',
                    hgvs_c: 'c.5479G>T',
                    hgvs_p: 'p.Ala1827Ser',
                    mane_select: 'MANE_Select',
                  },
                  {
                    gene_symbol: 'SCN5A',
                    transcript: 'NM_001099404.2',
                    hgvs_c: 'c.5482G>T',
                    hgvs_p: 'p.Ala1828Ser',
                    mane_plus: 'MANE_Plus_Clinical',
                  },
                ],
              },
            ],
          },
        });
      } else if (url.includes('rest.variantvalidator.org/VariantValidator/variantvalidator/')) {
        // Return only MANE Select (c.5479G>T) to ensure anti-chimera guard rejects attaching NM_000335.5 to c.5482G>T
        cb({
          success: true,
          data: {
            'NM_000335.5:c.5479G>T': {
              gene_symbol: 'SCN5A',
              hgvs_transcript_variant: 'NM_000335.5:c.5479G>T',
              annotations: { mane_select: true },
              primary_assembly_loci: { grch38: { vcf: { chr: '3', pos: '38550890', ref: 'C', alt: 'A' } } },
            },
          },
        });
      } else {
        cb({ success: true, data: {} });
      }
    });

    let hookResult: any;
    function Harness({ p }: any) {
      hookResult = useVariantEnrichment(p, true, 'GRCh38');
      return null;
    }
    await act(async () => {
      root.render(<Harness p={parsedGeneC} />);
    });
    await act(async () => {
      await hookResult.lookupInstantly(parsedGeneC, 'GRCh38');
    });

    expect(hookResult.enrichment?.transcript).toBe('NM_001099404.2');
    expect(hookResult.enrichment?.transcriptLabel).toBe('MANE Plus Clinical');
    expect(hookResult.enrichment?.codingChange).toBe('c.5482G>T');
    expect(clinvarQueries.some((q) => q.includes('NM_000335.5:c.5482G>T'))).toBe(false);

    // Secondary genomic cache key isolation: transcript lookup must NOT poison chr3:g.38550890C>A@GRCh38
    const explicitNonMane = parseVariant('NM_198056.3:c.5482G>T');
    await act(async () => {
      await hookResult.lookupInstantly(explicitNonMane, 'GRCh38');
    });
    expect(memoryCache.get('chr3:g.38550890C>A@GRCh38')).toBeUndefined();
  });

  it('retains >20 consequences in payloadProjection, respects ENST in dbNSFP, and checks VV /mane + annotations', async () => {
    const projected = projectEnrichmentPayload('api.genebe.net', '/cloud/api-public/v1/variant', {
      variants: [
        {
          chr: '3',
          pos: 38550890,
          ref: 'C',
          alt: 'A',
          consequences: [
            ...Array.from({ length: 25 }, (_, i) => ({
              transcript: `NM_0000${i}.1`,
              canonical: i === 0,
            })),
            {
              transcript: 'ENST00000999999.1',
              biotype: 'nonsense_mediated_decay',
              canonical: false,
            },
          ],
        },
      ],
    });
    expect(projected.variants[0].consequences.length).toBe(26);
    expect(
      projected.variants[0].consequences.some((c: any) => c.transcript === 'ENST00000999999.1'),
    ).toBe(true);

    // Versioned preference in GeneBe must NOT fall back to a different version
    const gbVer = parseGeneBeVariant(
      {
        variants: [
          {
            chr: '17',
            pos: 43057051,
            ref: 'C',
            alt: 'CA',
            consequences: [
              { transcript: 'NM_007294.4', mane_select: 'MANE_Select', hgvs_c: 'c.5266dup' },
            ],
          },
        ],
      },
      'GRCh38',
      'NM_007294.3',
    );
    expect(gbVer.transcript).toBe('NM_007294.4'); // only .4 in payload, caller version check blocks .4->.3 leak

    // dbNSFP respects preferredTranscript ENST over MANE Select
    const dbEnst = parseDbnsfpResponse(
      {
        tabs: {
          function_prediction: {
            rows: [
              {
                ref: 'G',
                alt: 'A',
                Ensembl_transcriptid: 'ENST00000423572;ENST00000413689',
                MANE: 'Select;Plus_Clinical',
                REVEL_score: '0.25;0.88',
                BayesDel_addAF_score: '0.12;0.41',
              },
            ],
          },
        },
      },
      { expectedRef: 'G', expectedAlt: 'A', build: 'GRCh38', preferredTranscript: 'ENST00000413689.6' },
    );
    expect(dbEnst.revelScore).toBe(0.88);
    expect(dbEnst.bayesDelModel).toBe('addAF');

    // VariantValidator URL uses /mane and explicit mane_plus_clinical beats db_xref.select='MANE'
    const vvFetch = vi.fn().mockResolvedValue({
      'NM_001.1:c.1A>G': {
        hgvs_transcript_variant: 'NM_001.1:c.1A>G',
        annotations: {
          mane_select: false,
          mane_plus_clinical: true,
          db_xref: { select: 'MANE' },
        },
        primary_assembly_loci: { grch38: { vcf: { chr: '1', pos: '100', ref: 'A', alt: 'G' } } },
      },
    });
    const vvRes = await resolveVariantValidator('1-100-A-G', 'GRCh38', vvFetch);
    expect(vvFetch).toHaveBeenCalledWith(
      'https://rest.variantvalidator.org/VariantValidator/variantvalidator/GRCh38/1-100-A-G/mane?content-type=application%2Fjson',
    );
    expect(vvRes.transcriptLabel).toBe('MANE Plus Clinical');

    const vvRefSeqSel = parseVariantValidatorResponse({
      'NM_002.1:c.2A>G': {
        hgvs_transcript_variant: 'NM_002.1:c.2A>G',
        annotations: { refseq_select: true, ensembl_select: false },
        primary_assembly_loci: { grch38: { vcf: { chr: '1', pos: '200', ref: 'A', alt: 'G' } } },
      },
    });
    expect(vvRefSeqSel.transcriptLabel).toBe('RefSeq Select');
  });

  it('updates geneSymbol atomically when winning transcript switches genes on overlapping loci', () => {
    const data: EnrichmentData = { source: 'none', fetchedAt: Date.now() };
    const state = createTranscriptMergeState({
      userHasProtein: false,
      preserveUserGene: false,
    });
    mergeTranscriptCandidate(data, state, {
      sourceRank: 1,
      transcript: 'NR_111111.1',
      transcriptLabel: 'Alternative',
      geneSymbol: 'OVERLAP_AS1',
    });
    mergeTranscriptCandidate(data, state, {
      sourceRank: 2,
      transcript: 'NM_222222.2',
      transcriptLabel: 'MANE Select',
      geneSymbol: 'TARGET_GENE',
    });
    expect(data.transcript).toBe('NM_222222.2');
    expect(data.geneSymbol).toBe('TARGET_GENE');
  });

  it('pairs predictor scores atomically, applies calibrated cutoffs, and shows Loading/Unavailable states', async () => {
    // 1. BayesDel noAF cutoff (-0.18 .. 0.13 Uncertain, >=0.13 Deleterious), unrecognized pred -> Uncertain, REVEL 0.50 -> Uncertain
    await act(async () => {
      root.render(
        <InSilicoPredictorsCard
          enrichment={{
            source: 'genebe',
            fetchedAt: Date.now(),
            caddPhred: 10.0,
            revelScore: 0.5,
            bayesDelScore: 0.02,
            bayesDelModel: 'noAF',
            acmgClassification: 'Likely pathogenic',
            acmgCriteria: 'PM2,PP3_Moderate,PS4_Moderate',
          }}
          isLight={true}
        />,
      );
    });
    expect(container.textContent).toContain('Tolerated'); // CADD 10 -> Tolerated (no ACMG 'Likely benign')
    expect(container.textContent).toContain('Uncertain'); // REVEL 0.50 -> Uncertain; BayesDel noAF 0.02 -> Uncertain
    expect(container.querySelector('[title="Likely pathogenic (PM2,PP3_Moderate,PS4_Moderate)"]')).not.toBeNull();

    // Unrecognized prediction string fails safe to Uncertain rather than hard Tolerated
    await act(async () => {
      root.render(
        <InSilicoPredictorsCard
          enrichment={{
            source: 'dbnsfp',
            fetchedAt: Date.now(),
            bayesDelScore: -0.4,
            bayesDelPred: 'Uncertain_significance',
            bayesDelModel: 'noAF',
          }}
          isLight={false}
        />,
      );
    });
    expect(container.textContent).toContain('Uncertain');
    expect(container.textContent).not.toContain('Tolerated');

    // Pending vs error states for missing predictors
    await act(async () => {
      root.render(
        <InSilicoPredictorsCard
          enrichment={{
            source: 'genebe',
            fetchedAt: Date.now(),
            revelScore: 0.65,
            providerStatus: { genebe: 'pending', dbnsfp: 'pending' },
          }}
          enrichmentLoading={true}
          isLight={true}
        />,
      );
    });
    expect(container.textContent).toContain('Deleterious'); // REVEL 0.65 >= 0.644
    expect(container.textContent).toContain('Loading…');

    await act(async () => {
      root.render(
        <InSilicoPredictorsCard
          enrichment={{
            source: 'none',
            fetchedAt: Date.now(),
            providerStatus: { genebe: 'error', dbnsfp: 'error' },
          }}
          enrichmentLoading={false}
          isLight={true}
        />,
      );
    });
    expect(container.textContent).toContain('Unavailable');
  });

  it('renders QueryStatusCard Warning/Ambiguous/Unavailable states and LiveEnrichmentDetailsCard Live/star semantics', async () => {
    await act(async () => {
      root.render(
        <QueryStatusCard
          isLight={true}
          activeTheme={THEMES[0]}
          genomeBuild="GRCh38"
          enrichment={{
            source: 'none',
            providerStatus: { genebe: 'error', clinvar: 'error' },
            fetchedAt: Date.now(),
          }}
          enrichmentLoading={false}
          enrichmentError={null}
        />,
      );
    });
    const statusEl = container.querySelector('#workbench-query-status-card');
    expect(statusEl?.getAttribute('role')).toBe('status');
    expect(statusEl?.getAttribute('aria-live')).toBe('polite');
    expect(statusEl?.textContent).toContain('Unavailable · GRCh38');
    expect(statusEl?.textContent).not.toContain('No annotations found');

    await act(async () => {
      root.render(
        <QueryStatusCard
          isLight={true}
          activeTheme={THEMES[0]}
          genomeBuild="GRCh38"
          enrichment={{
            source: 'genebe',
            sources: ['genebe'],
            ambiguousCandidates: ['chr7:g.140753336A>T', 'chr7:g.140753336A>G'],
            fetchedAt: Date.now(),
          }}
          enrichmentLoading={false}
          enrichmentError={null}
        />,
      );
    });
    expect(container.textContent).toContain('Ambiguous · GRCh38');

    await act(async () => {
      root.render(
        <QueryStatusCard
          isLight={true}
          activeTheme={THEMES[0]}
          genomeBuild="GRCh38"
          enrichment={{
            source: 'genebe',
            sources: ['genebe'],
            refMismatch: 'Reference allele mismatch',
            fetchedAt: Date.now(),
          }}
          enrichmentLoading={false}
          enrichmentError={null}
        />,
      );
    });
    expect(container.textContent).toContain('Warning · GRCh38');

    // LiveEnrichmentDetailsCard: no "Live" badge when user already typed the gene symbol; role="img" on ClinVar stars
    await act(async () => {
      root.render(
        <LiveEnrichmentDetailsCard
          enrichment={{
            source: 'clinvar',
            geneSymbol: 'BRAF',
            clinvarSignificance: 'Pathogenic',
            clinvarReview: 'reviewed by expert panel',
            fetchedAt: Date.now(),
          }}
          enrichmentLoading={false}
          isLight={true}
          copiedId={null}
          handleCopyValue={() => {}}
          parsedGeneSymbol="BRAF"
        />,
      );
    });
    expect(container.textContent).not.toContain('Live');
    expect(container.querySelector('[role="img"][aria-label*="ClinVar review stars"]')).not.toBeNull();
  });
});
