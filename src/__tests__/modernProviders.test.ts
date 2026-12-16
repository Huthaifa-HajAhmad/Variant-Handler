// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseGeneBeVariant,
  convertViaGeneBe,
  convertViaGeneBeDetailed,
  liftoverViaGeneBe,
} from '../lib/genebe';
import {
  parseVariantValidatorResponse,
  resolveVariantValidatorDual,
} from '../lib/variantValidator';
import { parseProtVarResponse, resolveProtVar } from '../lib/protvar';
import { parseDbnsfpResponse, resolveDbnsfp } from '../lib/dbnsfp';
import { resolveUcscCadd17 } from '../lib/ucscGnomad';
import { projectEnrichmentPayload } from '../background/payloadProjection';
import {
  DEFAULT_PROVIDER_CONFIG,
  isValidCustomDbnsfpUrl,
  loadProviderConfig,
  saveProviderConfig,
  clearProviderConfig,
  getEffectiveDbnsfpBaseUrl,
  buildGeneBeAuthHeader,
} from '../lib/enrichment/providerConfig';
import { INITIAL_PLATFORMS, buildPlatformUrl, formatAutofillVariantForPlatform, parseVariant } from '../lib/parser';

describe('GeneBe parser, converter & liftover', () => {
  it('prefers MANE Select consequences, filters AC0 sentinel exomes, and extracts predictors + ACMG', () => {
    const payload = {
      variants: [
        {
          chr: '19',
          pos: 14151082,
          ref: 'T',
          alt: 'C',
          gene_symbol: 'ADGRL1',
          transcript: 'NM_014921.5',
          dbsnp: 'rs2512696201',
          gnomad_exomes_af: 0,
          gnomad_exomes_ac: 0,
          gnomad_exomes_filter: 'AC0;AS_VQSR',
          gnomad_genomes_af: null,
          revel_score: 0.098,
          alphamissense_score: 0.0609,
          alphamissense_prediction: 'Benign',
          bayesdelnoaf_score: -0.5,
          bayesdelnoaf_prediction: 'Benign',
          spliceai_max_score: 0,
          spliceai_max_prediction: 'Benign',
          acmg_classification: 'Uncertain_significance',
          acmg_criteria: 'PM2,BP4_Moderate',
          clinvar_classification: 'Uncertain significance',
          clinvar_review_status: 'criteria provided, single submitter',
          consequences: [
            {
              gene_symbol: 'ADGRL1-AS1',
              transcript: 'NR_045214.1',
              hgvs_c: 'n.73-4070T>C',
              mane_select: null,
              canonical: false,
            },
            {
              gene_symbol: 'ADGRL1',
              transcript: 'NM_014921.5',
              hgvs_c: 'c.4201A>G',
              hgvs_p: 'p.Ser1401Gly',
              mane_select: 'MANE_Select',
              protein_coding: true,
            },
          ],
        },
      ],
    };

    const parsed = parseGeneBeVariant(payload, 'GRCh38');
    expect(parsed.geneSymbol).toBe('ADGRL1');
    expect(parsed.transcript).toBe('NM_014921.5');
    expect(parsed.transcriptLabel).toBe('MANE Select');
    expect(parsed.codingChange).toBe('c.4201A>G');
    expect(parsed.proteinChange).toBe('p.Ser1401Gly');
    expect(parsed.rsId).toBe('rs2512696201');
    expect(parsed.gnomadAf).toBeUndefined(); // AC0=0 sentinel excluded
    expect(parsed.revelScore).toBe(0.098);
    expect(parsed.amScore).toBe(0.0609);
    expect(parsed.amPred).toBe('Benign');
    expect(parsed.bayesDelScore).toBe(-0.5);
    expect(parsed.spliceAiScore).toBe(0);
    expect(parsed.acmgClassification).toBe('Uncertain significance');
    expect(parsed.acmgCriteria).toBe('PM2,BP4_Moderate');
  });

  it('converts unambiguous HGVS and rejects ambiguous multi-candidate convert results', async () => {
    const resolvedFetch = vi.fn().mockResolvedValue({
      status: 'RESOLVED',
      normalizedInput: 'NM_004333.6:c.1799T>A',
      candidates: [{ chr: '7', pos: 140753336, ref: 'A', alt: 'T', hgvsG: 'NC_000007.14:g.140753336A>T' }],
    });
    const conv = await convertViaGeneBe('BRAF:c.1799T>A', resolvedFetch, 'Basic dGVzdDprZXk=');
    expect(resolvedFetch).toHaveBeenCalledWith(
      'https://api.genebe.net/cloud/api-public/v2/convert?id=BRAF%3Ac.1799T%3EA&genome=hg38',
      { headers: { Authorization: 'Basic dGVzdDprZXk=' } },
    );
    expect(conv).toEqual({
      chr: '7',
      pos: '140753336',
      ref: 'A',
      alt: 'T',
      hgvsG: 'chr7:g.140753336A>T',
      normalizedInput: 'NM_004333.6:c.1799T>A',
    });

    const ambiguousFetch = vi.fn().mockResolvedValue({
      status: 'AMBIGUOUS',
      candidates: [
        { chr: '7', pos: 140753336, ref: 'A', alt: 'C' },
        { chr: '7', pos: 140753336, ref: 'A', alt: 'G' },
        { chr: '7', pos: 140753336, ref: 'A', alt: 'T' },
      ],
    });
    expect(await convertViaGeneBe('rs113488022', ambiguousFetch)).toBeNull();
    expect(await convertViaGeneBeDetailed('rs113488022', ambiguousFetch)).toEqual({
      result: null,
      ambiguousCandidates: ['chr7:g.140753336A>C', 'chr7:g.140753336A>G', 'chr7:g.140753336A>T'],
    });
  });

  it('lifts locus coordinates via GeneBe point liftover and rejects corrupt REF_MISMATCH responses', async () => {
    const pointLiftFetch = vi.fn().mockResolvedValue({
      status: 'RESOLVED',
      queryType: 'POINT',
      candidates: [{ chr: 'chr7', start: 140453136, end: 140453136, strand: '+' }],
    });
    const lifted = await liftoverViaGeneBe('chr7:140753336', 'GRCh38', 'GRCh37', pointLiftFetch);
    expect(lifted).toEqual({
      chr: '7',
      start: 140453136,
      end: 140453136,
      strand: 1,
    });

    const corruptVariantLiftFetch = vi.fn().mockResolvedValue({
      status: 'RESOLVED',
      queryType: 'VARIANT',
      candidates: [{ chr: 'chr7', start: 140453136, end: 140453136, strand: '+', ref: 'T', alt: 'T' }],
      warnings: [{ code: 'REF_MISMATCH', message: 'Input REF A differs from hg19 reference T' }],
    });
    expect(
      await liftoverViaGeneBe('7-140753336-A-T', 'GRCh38', 'GRCh37', corruptVariantLiftFetch),
    ).toBeNull();
  });
});

describe('VariantValidator & ProtVar parsers', () => {
  it('parses VariantValidator GRCh38 and GRCh37 minus-strand and coding indel payloads', () => {
    const vvSnv = {
      flag: 'gene_variant',
      'NM_014921.5:c.4201A>G': {
        gene_symbol: 'ADGRL1',
        hgvs_transcript_variant: 'NM_014921.5:c.4201A>G',
        hgvs_predicted_protein_consequence: { tlr: 'NP_055736.2:p.(Ser1401Gly)' },
        primary_assembly_loci: {
          grch37: { vcf: { chr: '19', pos: '14261894', ref: 'T', alt: 'C' } },
          grch38: { vcf: { chr: '19', pos: '14151082', ref: 'T', alt: 'C' } },
        },
      },
    };
    const r38 = parseVariantValidatorResponse(vvSnv, 'GRCh38');
    expect(r38.hgvsg).toBe('chr19:g.14151082T>C');
    expect(r38.geneSymbol).toBe('ADGRL1');
    expect(r38.transcript).toBe('NM_014921.5');
    expect(r38.codingChange).toBe('c.4201A>G');
    expect(r38.proteinChange).toBe('p.Ser1401Gly');

    const r37 = parseVariantValidatorResponse(vvSnv, 'GRCh37');
    expect(r37.hgvsg).toBe('chr19:g.14261894T>C');

    const vvIndel = {
      'NM_000059.4:c.5946del': {
        gene_symbol: 'BRCA2',
        hgvs_transcript_variant: 'NM_000059.4:c.5946del',
        primary_assembly_loci: {
          grch38: { vcf: { chr: '13', pos: '32340300', ref: 'GT', alt: 'G' } },
        },
      },
    };
    expect(parseVariantValidatorResponse(vvIndel, 'GRCh38').hgvsg).toBe('chr13:g.32340300_32340301GT>G');
  });

  it('extracts canonical UniProt isoform metadata from ProtVar mapping payloads', () => {
    const pvPayload = {
      content: {
        inputs: [
          {
            derivedGenomicVariants: [
              {
                genes: [
                  {
                    geneName: 'ADGRL1',
                    isoforms: [
                      {
                        accession: 'O94910',
                        canonical: true,
                        canonicalAccession: 'O94910',
                        isoformPosition: 1406,
                        refAA: 'Ser',
                        variantAA: 'Gly',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    expect(parseProtVarResponse(pvPayload)).toEqual({
      geneSymbol: 'ADGRL1',
      uniprotAccession: 'O94910',
      proteinChange: 'p.Ser1406Gly',
    });
  });
});

describe('dbNSFP client, UCSC CADD v1.7 & Per-User Provider Config', () => {
  beforeEach(() => {
    clearProviderConfig();
  });

  afterEach(() => {
    clearProviderConfig();
  });

  it('uses Cloudflare CDN /data/variant on GRCh38 and POST /api/query on GRCh37 (extracting AllofUs 250K AF)', async () => {
    const dbPayload = {
      tabs: {
        basic_annotation: {
          rows: [
            {
              chr: '19',
              'pos(1-based)': 14151082,
              hg19_chr: '19',
              'hg19_pos(1-based)': 14261894,
              ref: 'T',
              alt: 'C',
              rs_dbSNP: 'rs2512696201',
              genename: 'ADGRL1',
              Ensembl_transcriptid: 'ENST000001;ENST00000361434',
              Uniprot_acc: 'Q99999;O94910-2',
              MANE: '.;Select',
            },
          ],
        },
        allele_frequency: {
          rows: [
            {
              ref: 'T',
              alt: 'C',
              AllofUs_ALL_AC: 2,
              AllofUs_ALL_AN: 490466,
              AllofUs_ALL_AF: 0.000004078,
            },
          ],
        },
        function_prediction: {
          rows: [
            {
              ref: 'T',
              alt: 'C',
              Ensembl_transcriptid: 'ENST000001;ENST00000361434',
              MANE: '.;Select',
              REVEL_score: '.;0.098',
              AlphaMissense_score: '0.1;0.0673',
              AlphaMissense_pred: 'B;LB',
              BayesDel_noAF_score: -0.499,
              BayesDel_noAF_pred: 'T',
            },
          ],
        },
        clinvar: {
          rows: [{ ref: 'T', alt: 'C', clinvar_id: 2244506 }],
        },
      },
    };

    const parsed37 = parseDbnsfpResponse(dbPayload, { expectedRef: 'T', expectedAlt: 'C', build: 'GRCh37' });
    expect(parsed37.rsId).toBe('rs2512696201');
    expect(parsed37.uniprotAccession).toBe('O94910-2');
    expect(parsed37.hgvsg).toBe('chr19:g.14261894T>C');
    expect(parsed37.revelScore).toBe(0.098);
    expect(parsed37.amScore).toBe(0.0673);
    expect(parsed37.amPred).toBe('LB');
    expect(parsed37.allOfUsAc).toBe(2);
    expect(parsed37.allOfUsAn).toBe(490466);
    expect(parsed37.clinvarVariationId).toBe('2244506');

    // Missing score on selected MANE isoform must NOT steal a non-MANE isoform's score
    const missingManeScore = parseDbnsfpResponse(
      {
        tabs: {
          basic_annotation: {
            rows: [{ chr: '7', 'pos(1-based)': 140753336, ref: 'A', alt: 'T', genename: 'BRAF' }],
          },
          function_prediction: {
            rows: [
              {
                ref: 'A',
                alt: 'T',
                Ensembl_transcriptid: 'ENST_MANE;ENST_ALT',
                MANE: 'Select;.',
                REVEL_score: '.;0.85',
                AlphaMissense_score: '.;0.95',
                AlphaMissense_pred: '.;P',
              },
            ],
          },
        },
      },
      { expectedRef: 'A', expectedAlt: 'T', build: 'GRCh37' },
    );
    expect(missingManeScore.revelScore).toBeUndefined();
    expect(missingManeScore.amScore).toBeUndefined();
    expect(missingManeScore.amPred).toBeUndefined();
    // Missing hg19 coords on GRCh37 must never leak GRCh38 coords
    expect(missingManeScore.hgvsg).toBeUndefined();

    // Multi-allelic rsID without expectedRef/expectedAlt flags ambiguousCandidates instead of picking first allele
    const multiAllelicDb = parseDbnsfpResponse(
      {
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
      { build: 'GRCh38' },
    );
    expect(multiAllelicDb.ambiguousCandidates).toEqual([
      'chr7:g.140753336A>C',
      'chr7:g.140753336A>G',
      'chr7:g.140753336A>T',
    ]);
    expect(multiAllelicDb.hgvsg).toBeUndefined();

    // Strictly rejects expected allele mismatch and non-integer AC
    const alleleMismatch = parseDbnsfpResponse(
      {
        tabs: {
          allele_frequency: {
            rows: [{ ref: 'T', alt: 'G', AllofUs_ALL_AC: 1.5, AllofUs_ALL_AN: 1000, AllofUs_ALL_AF: 0.001 }],
          },
        },
      },
      { expectedRef: 'T', expectedAlt: 'C', build: 'GRCh38' },
    );
    expect(alleleMismatch.allOfUsAf).toBeUndefined();

    const fetch38 = vi.fn().mockResolvedValue(dbPayload);
    await resolveDbnsfp({
      chrom: '19',
      pos: '14151082',
      ref: 'T',
      alt: 'C',
      build: 'GRCh38',
      config: DEFAULT_PROVIDER_CONFIG,
      performFetch: fetch38,
    });
    expect(fetch38).toHaveBeenCalledWith(
      'https://query.dbnsfp.org/data/variant/19-14151082-T-C',
      expect.objectContaining({ directFetch: false }),
    );

    const customCfg = {
      ...DEFAULT_PROVIDER_CONFIG,
      dbnsfpMode: 'custom' as const,
      dbnsfpCustomUrl: 'https://dbnsfp.internal.lab/',
      dbnsfpApiKey: 'secret-token',
    };
    const fetch37Custom = vi.fn().mockResolvedValue(dbPayload);
    await resolveDbnsfp({
      chrom: '19',
      pos: '14261894',
      ref: 'T',
      alt: 'C',
      build: 'GRCh37',
      config: customCfg,
      performFetch: fetch37Custom,
    });
    expect(fetch37Custom).toHaveBeenCalledWith('https://dbnsfp.internal.lab/api/query', {
      method: 'POST',
      body: { variants: ['19-14261894-T-C'], genome_build: 'hg19' },
      headers: { Authorization: 'Bearer secret-token' },
      directFetch: true,
    });
  });

  it('fetches CADD v1.7 bigWig track scores safely and rejects invalid alleles or mismatched entries', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      cadd1_7_C: [{ chrom: 'chr19', start: 14151081, end: 14151082, value: 20.6 }],
    });
    const score = await resolveUcscCadd17('19', '14151082', 'T', 'C', 'GRCh38', fetchMock);
    expect(score).toBe(20.6);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.genome.ucsc.edu/getData/track?genome=hg38;track=cadd1_7_C;chrom=chr19;start=14151081;end=14151082',
    );

    const unusedFetch = vi.fn();
    expect(await resolveUcscCadd17('19', '14151082', 'N', 'C', 'GRCh38', unusedFetch)).toBeUndefined();
    expect(await resolveUcscCadd17('19', '14151082', 'C', 'C', 'GRCh38', unusedFetch)).toBeUndefined();
    expect(unusedFetch).not.toHaveBeenCalled();

    const mismatchFetch = vi.fn().mockResolvedValue({
      cadd1_7_C: [{ chrom: 'chr1', start: 100, end: 101, value: 30.0 }],
    });
    expect(await resolveUcscCadd17('19', '14151082', 'T', 'C', 'GRCh38', mismatchFetch)).toBeUndefined();
  });

  it('validates custom dbNSFP URLs strictly, fails closed, keeps secrets out of chrome.storage.local, and preserves MANE consequences in projection', async () => {
    const setMock = vi.fn().mockResolvedValue(undefined);
    const removeMock = vi.fn().mockResolvedValue(undefined);
    (globalThis as any).chrome = {
      storage: { local: { set: setMock, remove: removeMock } },
    };

    try {
      expect(isValidCustomDbnsfpUrl('https://my')).toBe(false);
      expect(isValidCustomDbnsfpUrl('https://127.0.0.1')).toBe(false);
      expect(isValidCustomDbnsfpUrl('https://192.168.1.10')).toBe(false);
      expect(isValidCustomDbnsfpUrl('https://169.254.169.254')).toBe(false);
      expect(isValidCustomDbnsfpUrl('https://dbnsfp.example.org?token=1')).toBe(false);
      expect(isValidCustomDbnsfpUrl('https://dbnsfp.internal.lab')).toBe(true);

      saveProviderConfig({
        dbnsfpMode: 'custom',
        dbnsfpCustomUrl: 'javascript:alert(1)',
        dbnsfpApiKey: 'tok',
        genebeEmail: 'clinician@hospital.org',
        genebeApiKey: 'gb-secret-123',
        ncbiApiKey: 'ncbi-key-999',
      });
      expect(setMock).not.toHaveBeenCalled();
      expect(removeMock).toHaveBeenCalled();

      const loaded = loadProviderConfig();
      expect(loaded.dbnsfpCustomUrl).toBe(''); // Unsafe URL stripped
      expect(getEffectiveDbnsfpBaseUrl(loaded)).toBeNull(); // Fails closed; never falls back to query.dbnsfp.org
      expect(buildGeneBeAuthHeader(loaded)).toBe(
        `Basic ${btoa('clinician@hospital.org:gb-secret-123')}`,
      );
      expect(loaded.ncbiApiKey).toBe('ncbi-key-999');

      const blockedFetch = vi.fn();
      await expect(
        resolveDbnsfp({
          chrom: '19',
          pos: '14151082',
          ref: 'T',
          alt: 'C',
          build: 'GRCh38',
          config: loaded,
          performFetch: blockedFetch,
        }),
      ).rejects.toThrow(/custom dbNSFP/i);
      expect(blockedFetch).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as any).chrome;
    }

    const fillerConsequences = Array.from({ length: 24 }, (_, idx) => ({
      gene_symbol: `OTHER_${idx}`,
      transcript: `XM_000${idx}.1`,
      hgvs_c: 'c.1A>G',
      unused_nested: 'blob',
    }));
    const bloatedGeneBe = {
      variants: [
        {
          chr: '19',
          pos: 14151082,
          ref: 'T',
          alt: 'C',
          revel_score: 0.098,
          gnomad_genomes_filter: 'AC0',
          gnomad_genomes_an: 152156,
          unused_huge_blob: 'x'.repeat(2000),
          consequences: [
            ...fillerConsequences,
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
    };
    const projectedGb = projectEnrichmentPayload('api.genebe.net', '/cloud/api-public/v1/variant', bloatedGeneBe);
    expect(projectedGb.variants[0].revel_score).toBe(0.098);
    expect(projectedGb.variants[0].gnomad_genomes_filter).toBe('AC0');
    expect(projectedGb.variants[0].gnomad_genomes_an).toBe(152156);
    expect(projectedGb.variants[0].unused_huge_blob).toBeUndefined();
    expect(projectedGb.variants[0].consequences).toHaveLength(25);
    expect(projectedGb.variants[0].consequences[0].transcript).toBe('NM_014921.5');
    expect(projectedGb.variants[0].consequences.every((c: any) => c.unused_nested === undefined)).toBe(true);
  });

  it('rejects hom-ref ProtVar queries, matches multi-candidate ProtVar loci, supports VariantValidator dual-build, and gates dbNSFP/AllofUs platform builders', async () => {
    const unusedPvFetch = vi.fn();
    expect(await resolveProtVar('19', '14151082', 'T', 'T', 'GRCh38', unusedPvFetch)).toEqual({});
    expect(unusedPvFetch).not.toHaveBeenCalled();

    const multiDerivedPv = {
      content: {
        inputs: [
          {
            derivedGenomicVariants: [
              {
                chromosome: '19',
                position: 999,
                variantAllele: 'G',
                genes: [{ geneName: 'WRONG', isoforms: [{ canonical: true, accession: 'P00000', isoformPosition: 1, refAA: 'Ala', variantAA: 'Val' }] }],
              },
              {
                chromosome: '19',
                position: 14151082,
                variantAllele: 'C',
                genes: [{ geneName: 'ADGRL1', isoforms: [{ canonical: true, accession: 'O94910', isoformPosition: 1406, refAA: 'Ser', variantAA: 'Gly' }] }],
              },
            ],
          },
        ],
      },
    };
    expect(parseProtVarResponse(multiDerivedPv, { expectedChrom: '19', expectedPos: 14151082, expectedAlt: 'C' })).toEqual({
      geneSymbol: 'ADGRL1',
      uniprotAccession: 'O94910',
      proteinChange: 'p.Ser1406Gly',
    });

    const vvDualFetch = vi.fn().mockResolvedValue({
      'NM_000059.4:c.5946del': {
        gene_symbol: 'BRCA2',
        hgvs_transcript_variant: 'NM_000059.4:c.5946del',
        primary_assembly_loci: {
          grch37: { vcf: { chr: '13', pos: '32914437', ref: 'GT', alt: 'G' } },
          grch38: { vcf: { chr: '13', pos: '32340300', ref: 'GT', alt: 'G' } },
        },
      },
    });
    const liftedVv = await resolveVariantValidatorDual('13-32340300-GT-G', 'GRCh38', 'GRCh37', vvDualFetch);
    expect(liftedVv.hgvsg).toBe('chr13:g.32914437_32914438GT>G');

    expect(parseVariantValidatorResponse({
      validation_warning_2: { validation_warnings: ['Secondary bucket warning'] },
    }).validationWarning).toBe('Secondary bucket warning');

    const dbnsfpAdapter = INITIAL_PLATFORMS.find((p) => p.id === 'dbnsfp')!;
    const allofusAdapter = INITIAL_PLATFORMS.find((p) => p.id === 'allofus')!;
    const snv = parseVariant('chr7:g.140753336A>T');
    const indel = parseVariant('7-117559590-ATCT-A');
    expect(buildPlatformUrl(snv, dbnsfpAdapter, 'GRCh38')).toBe('https://query.dbnsfp.org/variant/7-140753336-A-T');
    expect(buildPlatformUrl(snv, dbnsfpAdapter, 'GRCh37')).toBeNull();
    expect(buildPlatformUrl(indel, dbnsfpAdapter, 'GRCh38')).toBeNull();
    expect(formatAutofillVariantForPlatform(snv, dbnsfpAdapter, 'GRCh37').formatted).toBe('');
    expect(formatAutofillVariantForPlatform(snv, allofusAdapter, 'GRCh37').formatted).toBe('chr7:g.140753336A>T');
  });
});

describe('Transcript ladder across providers & projection', () => {
  it('enforces MANE Select > MANE Plus Clinical > Canonical > RefSeq NM_ across GeneBe, payload projection, VariantValidator, and dbNSFP', () => {
    // 1. GeneBe: NM_ MANE_Select (canonical: false) beats ENST MANE_Select (canonical: true)
    const gbManeDual = parseGeneBeVariant({
      variants: [
        {
          chr: '3',
          pos: 38550890,
          ref: 'G',
          alt: 'A',
          consequences: [
            {
              gene_symbol: 'SCN5A',
              transcript: 'NM_001099404.2',
              hgvs_c: 'c.5482G>T',
              hgvs_p: 'p.Ala1828Ser',
              mane_select: null,
              mane_plus: 'MANE_Plus_Clinical',
              canonical: false,
            },
            {
              gene_symbol: 'SCN5A',
              transcript: 'ENST00000423572.7',
              hgvs_c: 'c.5479G>T',
              hgvs_p: 'p.Ala1827Ser',
              mane_select: 'MANE_Select',
              mane_plus: null,
              canonical: true,
            },
            {
              gene_symbol: 'SCN5A',
              transcript: 'NM_000335.5',
              hgvs_c: 'c.5479G>T',
              hgvs_p: 'p.Ala1827Ser',
              mane_select: 'MANE_Select',
              mane_plus: null,
              canonical: false,
            },
          ],
        },
      ],
    });
    expect(gbManeDual.transcript).toBe('NM_000335.5');
    expect(gbManeDual.transcriptLabel).toBe('MANE Select');

    // 1b. GeneBe: MANE Plus Clinical beats plain Canonical
    const gbPlusVsCanon = parseGeneBeVariant({
      variants: [
        {
          chr: '3',
          pos: 38550890,
          ref: 'G',
          alt: 'A',
          consequences: [
            {
              gene_symbol: 'SCN5A',
              transcript: 'NM_198056.3',
              hgvs_c: 'c.5482G>T',
              hgvs_p: 'p.Ala1828Ser',
              mane_select: null,
              mane_plus: null,
              canonical: true,
            },
            {
              gene_symbol: 'SCN5A',
              transcript: 'NM_001099404.2',
              hgvs_c: 'c.5482G>T',
              hgvs_p: 'p.Ala1828Ser',
              mane_select: null,
              mane_plus: 'MANE_Plus_Clinical',
              canonical: false,
            },
          ],
        },
      ],
    });
    expect(gbPlusVsCanon.transcript).toBe('NM_001099404.2');
    expect(gbPlusVsCanon.transcriptLabel).toBe('MANE Plus Clinical');

    // 1c. GeneBe honors explicit preferredTranscript when available
    const gbPreferred = parseGeneBeVariant(
      {
        variants: [
          {
            chr: '3',
            pos: 38550890,
            ref: 'G',
            alt: 'A',
            consequences: [
              {
                gene_symbol: 'SCN5A',
                transcript: 'NM_000335.5',
                hgvs_c: 'c.5479G>T',
                hgvs_p: 'p.Ala1827Ser',
                mane_select: 'MANE_Select',
                canonical: false,
              },
              {
                gene_symbol: 'SCN5A',
                transcript: 'NM_198056.3',
                hgvs_c: 'c.5482G>T',
                hgvs_p: 'p.Ala1828Ser',
                mane_select: null,
                mane_plus: null,
                canonical: false,
              },
            ],
          },
        ],
      },
      'GRCh38',
      'NM_198056.3',
    );
    expect(gbPreferred.transcript).toBe('NM_198056.3');
    expect(gbPreferred.transcriptLabel).toBe('Alternative');

    // 2. Payload projection preserves mane_plus and ranks MANE_Plus_Clinical ahead of Canonical
    const rawProjected = projectEnrichmentPayload(
      'api.genebe.net',
      '/cloud/api-public/v1/variant',
      {
        variants: [
          {
            chr: '3',
            pos: 38550890,
            ref: 'G',
            alt: 'A',
            consequences: [
              ...Array.from({ length: 20 }, (_, i) => ({
                transcript: `ENST0000000000${i}.1`,
                canonical: i === 0,
              })),
              {
                transcript: 'NM_001099404.2',
                mane_plus: 'MANE_Plus_Clinical',
                canonical: false,
              },
            ],
          },
        ],
      },
    );
    expect(rawProjected.variants[0].consequences[0].transcript).toBe('NM_001099404.2');
    expect(rawProjected.variants[0].consequences[0].mane_plus).toBe('MANE_Plus_Clinical');

    // 3. VariantValidator ranks MANE Select ahead of alphabetically-earlier MANE Plus Clinical
    const vvDual = parseVariantValidatorResponse(
      {
        'NM_001374258.1:c.1919T>A': {
          gene_symbol: 'BRAF',
          hgvs_transcript_variant: 'NM_001374258.1:c.1919T>A',
          annotations: { mane_select: false, mane_plus_clinical: true, refseq_select: false },
          primary_assembly_loci: {
            grch38: { vcf: { chr: '7', pos: '140753336', ref: 'A', alt: 'T' } },
          },
        },
        'NM_004333.6:c.1799T>A': {
          gene_symbol: 'BRAF',
          hgvs_transcript_variant: 'NM_004333.6:c.1799T>A',
          annotations: { mane_select: true, mane_plus_clinical: false, refseq_select: true },
          primary_assembly_loci: {
            grch38: { vcf: { chr: '7', pos: '140753336', ref: 'A', alt: 'T' } },
          },
        },
      },
      'GRCh38',
    );
    expect(vvDual.transcript).toBe('NM_004333.6');
    expect(vvDual.transcriptLabel).toBe('MANE Select');

    // 4. dbNSFP selects Plus_Clinical ahead of Ensembl_canonical when Select is absent
    const dbParsed = parseDbnsfpResponse(
      {
        tabs: {
          function_prediction: {
            rows: [
              {
                chr: '3',
                'pos(1-based)': 38550890,
                ref: 'G',
                alt: 'A',
                Ensembl_transcriptid: 'ENST1;ENST2;ENST3',
                MANE: 'Irrelevant;Plus_Clinical;.',
                Ensembl_canonical: '.;.;YES',
                REVEL_score: '0.1;0.91;0.2',
              },
            ],
          },
        },
      },
      { expectedRef: 'G', expectedAlt: 'A', build: 'GRCh38' },
    );
    expect(dbParsed.revelScore).toBe(0.91);
  });
});
