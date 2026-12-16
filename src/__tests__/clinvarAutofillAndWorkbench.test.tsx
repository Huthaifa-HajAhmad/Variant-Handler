// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  parseVariant,
  INITIAL_PLATFORMS,
  buildPlatformUrl,
  formatAutofillVariantForPlatform,
  toRefSeqGenomicHgvs,
} from '../lib/parser';
import { parseVariantValidatorResponse } from '../hooks/useVariantEnrichment';
import LiveEnrichmentDetailsCard from '../components/workbench/LiveEnrichmentDetailsCard';
import { getPlatformUnavailableActionInfo } from '../lib/platformActionHelper';
import { resolveActualGeneSymbol, formatMobiDetailsPayload } from '../utils/variantUtils';
import { findClinVarInputs, fillNCBIForm } from '../content/clinvarForm';
import { findMatchingVariantElement } from '../content/highlight';
import VariantWorkbench, { formatEnrichmentSourceLabel } from '../components/VariantWorkbench';
import HighlightedCoordinate from '../components/HighlightedCoordinate';
import { THEMES } from '../lib/themes';

const CLINVAR_SEARCH_HTML = `
  <form id="clinvar-search-form" action="/clinvar/search/" method="get" style="display: none;">
    <div class="row">
      <div class="col">
        <span>Variant</span>
        <input type="text" name="variant" id="id_variant" value="chr19:g.14157289G>C" />
      </div>
      <div class="col">
        <span>Gene</span>
        <input type="text" name="gene" id="id_gene" value="" />
      </div>
      <div class="col">
        <span>Location</span>
        <input type="text" name="location" id="id_location" value="19:14157289" />
      </div>
      <select name="assembly" id="id_assembly">
        <option value="GRCh38" selected>GRCh38</option>
        <option value="GRCh37">GRCh37</option>
      </select>
    </div>
  </form>
  <input type="search" placeholder="Filter results table" />
`;

describe('ClinVar multi-field form autofill & NCBI builders', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('targets dedicated gene input, clears stale variant/location, and omits [gene] tag on ClinVar search', () => {
    document.body.innerHTML = CLINVAR_SEARCH_HTML;
    const inputs = findClinVarInputs(document);
    expect(inputs.variant?.name).toBe('variant');
    expect(inputs.gene?.name).toBe('gene');
    expect(inputs.location?.name).toBe('location');

    const res = fillNCBIForm({
      mode: 'gene',
      value: 'ADGRL1',
      genomeBuild: 'GRCh37',
      doc: document,
      pathname: '/clinvar/search/',
      origin: 'https://www.ncbi.nlm.nih.gov',
    });

    expect(res.handled).toBe(true);
    expect(res.success).toBe(true);
    expect(res.submitForm?.id).toBe('clinvar-search-form');
    expect(inputs.gene?.value).toBe('ADGRL1');
    expect(inputs.variant?.value).toBe('');
    expect(inputs.location?.value).toBe('');
    expect(document.querySelector<HTMLSelectElement>('select[name="assembly"]')?.value).toBe('GRCh37');
  });

  it('targets variant input, clears stale gene/location, and syncs GRCh38 on ClinVar search', () => {
    document.body.innerHTML = CLINVAR_SEARCH_HTML;
    const inputs = findClinVarInputs(document);
    inputs.gene!.value = 'ADGRL1';
    inputs.variant!.value = '';

    const res = fillNCBIForm({
      mode: 'variant',
      value: '19-14157289-G-C',
      genomeBuild: 'GRCh38',
      doc: document,
      pathname: '/clinvar/search/',
      origin: 'https://www.ncbi.nlm.nih.gov',
    });

    expect(res.handled).toBe(true);
    expect(res.success).toBe(true);
    expect(inputs.variant?.value).toBe('19-14157289-G-C');
    expect(inputs.gene?.value).toBe('');
    expect(inputs.location?.value).toBe('');
    expect(document.querySelector<HTMLSelectElement>('select[name="assembly"]')?.value).toBe('GRCh38');
  });

  it('never falls back to variant input or table filters on ClinVar pages without gene input', () => {
    document.body.innerHTML = `
      <form><input type="text" name="variant" value="19-14157289-G-C" /></form>
      <input type="search" placeholder="Filter table" />
    `;
    const res = fillNCBIForm({
      mode: 'gene',
      value: 'ADGRL1',
      genomeBuild: 'GRCh38',
      doc: document,
      pathname: '/clinvar/variation/12345/',
      origin: 'https://www.ncbi.nlm.nih.gov',
    });

    expect(res.handled).toBe(true);
    expect(res.success).toBe(true);
    expect(res.submitForm).toBeUndefined();
    expect(res.navigateUrl).toBe(
      'https://www.ncbi.nlm.nih.gov/clinvar/search/?variant=&gene=ADGRL1&location=&assembly=GRCh38',
    );
    expect(document.querySelector<HTMLInputElement>('input[name="variant"]')?.value).toBe('19-14157289-G-C');
  });

  it('appends [gene] tag on single-box dbSNP term input', () => {
    document.body.innerHTML = `
      <form id="dbsnp-form" action="/snp/" method="get">
        <input type="text" name="term" id="term" />
      </form>
    `;
    const res = fillNCBIForm({
      mode: 'gene',
      value: 'ADGRL1',
      genomeBuild: 'GRCh38',
      doc: document,
      pathname: '/snp/',
      origin: 'https://www.ncbi.nlm.nih.gov',
    });

    expect(res.handled).toBe(true);
    expect(res.success).toBe(true);
    expect(res.submitForm?.id).toBe('dbsnp-form');
    expect(document.querySelector<HTMLInputElement>('input[name="term"]')?.value).toBe('ADGRL1[gene]');
  });

  it('prevents label-based association from picking variant input across a shared .row', () => {
    document.body.innerHTML = `
      <div class="row">
        <label>Variant</label><input type="text" id="v-box" />
        <label>Gene</label><span>not a direct wrapper</span>
      </div>
    `;
    const inputs = findClinVarInputs(document);
    expect(inputs.gene).toBeUndefined();
  });

  it('builds RefSeq NC_ ClinVar Entrez URLs, direct /variation/ links, and Entrez CPOS/rsID dbSNP URLs', () => {
    const clinvar = INITIAL_PLATFORMS.find((p) => p.id === 'clinvar')!;
    const dbsnp = INITIAL_PLATFORMS.find((p) => p.id === 'dbsnp')!;

    expect(toRefSeqGenomicHgvs('19', '14151082', 'T', 'C', 'GRCh38')).toBe('NC_000019.10:g.14151082T>C');
    expect(toRefSeqGenomicHgvs('19', '14157289', 'G', 'C', 'GRCh37')).toBe('NC_000019.9:g.14157289G>C');

    const parsedDash = parseVariant('19-14157289-G-C');
    expect(buildPlatformUrl(parsedDash, clinvar, 'GRCh38')).toBe(
      'https://www.ncbi.nlm.nih.gov/clinvar/?term=NC_000019.10%3Ag.14157289G%3EC&vh_clear_filters=true',
    );
    expect(buildPlatformUrl(parsedDash, clinvar, 'GRCh37')).toBe(
      'https://www.ncbi.nlm.nih.gov/clinvar/?term=NC_000019.9%3Ag.14157289G%3EC&vh_clear_filters=true',
    );

    const parsedHgvsC = parseVariant('NM_014921.5(ADGRL1):c.4201A>G');
    expect(parsedHgvsC.transcript).toBe('NM_014921.5');
    expect(parsedHgvsC.geneSymbol).toBe('ADGRL1');
    expect(parsedHgvsC.codingChange).toBe('c.4201A>G');
    expect(buildPlatformUrl(parsedHgvsC, clinvar, 'GRCh38', { clinvarVariationId: '2244506' })).toBe(
      'https://www.ncbi.nlm.nih.gov/clinvar/variation/2244506/',
    );
    expect(
      buildPlatformUrl(parsedHgvsC, clinvar, 'GRCh38', {
        hgvsg: 'chr19:g.14151082T>C',
        geneSymbol: 'ADGRL1',
      }),
    ).toBe('https://www.ncbi.nlm.nih.gov/clinvar/?term=NM_014921.5%3Ac.4201A%3EG&vh_clear_filters=true');

    const ncParsed = parseVariant('NC_000007.14:g.117559590A>G');
    expect(buildPlatformUrl(ncParsed, clinvar, 'GRCh38')).toContain('term=NC_000007.14%3Ag.117559590A%3EG');

    expect(buildPlatformUrl(parsedDash, dbsnp, 'GRCh38')).toBe(
      'https://www.ncbi.nlm.nih.gov/snp/?term=19%5BCHR%5D%20AND%2014157289%5BCPOS%5D',
    );
    expect(buildPlatformUrl(parsedDash, dbsnp, 'GRCh37')).toBe(
      'https://www.ncbi.nlm.nih.gov/snp/?term=19%5BCHR%5D%20AND%2014157289%5BCPOS_GRCH37%5D',
    );
    expect(buildPlatformUrl(parsedDash, dbsnp, 'GRCh38', { rsId: 'rs777777' })).toBe(
      'https://www.ncbi.nlm.nih.gov/snp/?term=rs777777',
    );
  });

  it('merges live enrichment into active-tab autofill payloads across ClinVar, dbSNP, InterVar, and VariantValidator', () => {
    const clinvar = INITIAL_PLATFORMS.find((p) => p.id === 'clinvar')!;
    const dbsnp = INITIAL_PLATFORMS.find((p) => p.id === 'dbsnp')!;
    const intervar = INITIAL_PLATFORMS.find((p) => p.id === 'intervar')!;
    const vv = INITIAL_PLATFORMS.find((p) => p.id === 'variantvalidator')!;

    const parsedDash = parseVariant('19-14157289-G-C');
    const enrichment = {
      geneSymbol: 'ADGRL1',
      transcript: 'NM_014921.5',
      codingChange: 'c.2707C>G',
      hgvsg: 'chr19:g.14157289G>C',
    };

    const clinvarEnriched = formatAutofillVariantForPlatform(
      parsedDash,
      clinvar,
      'GRCh38',
      enrichment,
      '19-14157289-G-C',
    );
    expect(clinvarEnriched.formatted).toBe('NM_014921.5:c.2707C>G');
    expect(clinvarEnriched.clinvarFields).toEqual({
      variant: 'c.2707C>G',
      gene: 'ADGRL1',
      location: '',
    });

    const clinvarOffline = formatAutofillVariantForPlatform(parsedDash, clinvar, 'GRCh38', null, '19-14157289-G-C');
    expect(clinvarOffline.directUrl).toBe(
      'https://www.ncbi.nlm.nih.gov/clinvar/?term=NC_000019.10%3Ag.14157289G%3EC',
    );

    const clinvarDirectHit = formatAutofillVariantForPlatform(
      parsedDash,
      clinvar,
      'GRCh38',
      { clinvarVariationId: '2244506', vcvAccession: 'VCV002244506' },
      '19-14157289-G-C',
    );
    expect(clinvarDirectHit.directUrl).toBe('https://www.ncbi.nlm.nih.gov/clinvar/variation/2244506/');
    expect(clinvarDirectHit.formatted).toBe('VCV002244506');

    expect(
      formatAutofillVariantForPlatform(parsedDash, dbsnp, 'GRCh38', enrichment, '19-14157289-G-C').formatted,
    ).toBe('19[CHR] AND 14157289[CPOS]');
    expect(
      formatAutofillVariantForPlatform(parsedDash, vv, 'GRCh38', enrichment, '19-14157289-G-C').formatted,
    ).toBe('NM_014921.5:c.2707C>G');

    const parsedRs = parseVariant('rs113488022');
    const ivPayload = formatAutofillVariantForPlatform(
      parsedRs,
      intervar,
      'GRCh38',
      { hgvsg: 'chr7:g.140753336A>T' },
      'rs113488022',
    );
    expect(ivPayload.effectiveParsed.chromosome).toBe('7');
    expect(ivPayload.effectiveParsed.position).toBe('140753336');
    expect(ivPayload.effectiveParsed.ref).toBe('A');
    expect(ivPayload.effectiveParsed.alt).toBe('T');
  });

  it('fills ClinVar 3-box form via clinvarFields (separating GENE and c. change) without [VARNAME] full-HGVS failures', () => {
    document.body.innerHTML = CLINVAR_SEARCH_HTML;
    const inputs = findClinVarInputs(document);
    const res = fillNCBIForm({
      mode: 'variant',
      value: 'NM_014921.5:c.4201A>G',
      clinvarFields: { variant: 'c.4201A>G', gene: 'ADGRL1', location: '' },
      genomeBuild: 'GRCh38',
      doc: document,
      pathname: '/clinvar/search/',
      origin: 'https://www.ncbi.nlm.nih.gov',
    });

    expect(res.handled).toBe(true);
    expect(res.success).toBe(true);
    expect(inputs.variant?.value).toBe('c.4201A>G');
    expect(inputs.gene?.value).toBe('ADGRL1');
    expect(inputs.location?.value).toBe('');
  });

  it('resolves minus-strand RefSeq coding transcripts to forward-strand genomic HGVSg via VariantValidator', () => {
    const vvPayload = {
      'NM_014921.5:c.4201A>G': {
        gene_symbol: 'ADGRL1',
        hgvs_transcript_variant: 'NM_014921.5:c.4201A>G',
        hgvs_predicted_protein_consequence: { tlr: 'NP_055736.2:p.(Ser1401Gly)' },
        primary_assembly_loci: {
          grch38: { vcf: { chr: '19', pos: '14151082', ref: 'T', alt: 'C' } },
        },
      },
    };
    const res = parseVariantValidatorResponse(vvPayload, 'GRCh38');
    expect(res.hgvsg).toBe('chr19:g.14151082T>C');
    expect(res.proteinChange).toBe('p.Ser1401Gly');

    // Ignores genome build annotations in parentheses rather than misidentifying them as genes
    const buildAnnotated = parseVariant('NM_000277.3(GRCh38):c.1222C>T');
    expect(buildAnnotated.geneSymbol).toBe('PAH'); // via transcript table, not 'GRCh38'
  });

  it('resolves only genuine gene symbols (never chr19 or dbSNP)', () => {
    expect(resolveActualGeneSymbol(parseVariant('19-14157289-G-C'), null)).toBeUndefined();
    expect(resolveActualGeneSymbol(parseVariant('rs113488022'), null)).toBeUndefined();
    expect(resolveActualGeneSymbol(parseVariant('19-14157289-G-C'), { geneSymbol: 'ADGRL1' })).toBe('ADGRL1');
    expect(resolveActualGeneSymbol(parseVariant('NM_004333.6:c.1799T>A'), null)).toBe('BRAF');

    const mobi = formatMobiDetailsPayload(undefined, undefined, 'chr19', '19-14157289-G-C');
    expect(mobi.isFallbackGene).toBe(false);
  });

  it('explains VariantValidator HGVSc requirement without contradicting live-resolved transcript checkmarks', () => {
    const vv = INITIAL_PLATFORMS.find((p) => p.id === 'variantvalidator')!;
    const info = getPlatformUnavailableActionInfo({
      platform: vv,
      reason: 'Transcript and coding change required for Variant Validator',
      parsed: parseVariant('19-14157289-G-C'),
      genomeBuild: 'GRCh38',
      liveEnrichmentEnabled: true,
      enrichment: {
        geneSymbol: 'ADGRL1',
        transcript: 'NM_014921.5',
        codingChange: 'c.2707C>G',
      },
    });
    expect(info.detail).toContain('NM_014921.5:c.2707C>G');
    expect(info.detail).not.toContain('no transcript-level change');
  });
});

describe('Source attribution badge & VCF coordinate highlighting', () => {
  let container: HTMLDivElement;
  let root: any;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('formats multi-provider attribution truthfully without blaming ClinVar on empty results', () => {
    expect(formatEnrichmentSourceLabel({ source: 'both', sources: ['genebe', 'variantvalidator'] })).toBe(
      'GeneBe + VariantValidator',
    );
    expect(formatEnrichmentSourceLabel({ source: 'both', sources: ['genebe', 'clinvar'] })).toBe(
      'GeneBe + ClinVar',
    );
    expect(
      formatEnrichmentSourceLabel({ source: 'both', sources: ['genebe', 'variantvalidator', 'clinvar'] }),
    ).toBe('GeneBe + VariantValidator + ClinVar');
    expect(formatEnrichmentSourceLabel({ source: 'both' })).toBe('GeneBe + ClinVar');
  });

  it('renders GeneBe + VariantValidator pill inside VariantWorkbench when sources exclude ClinVar', async () => {
    const parsed = parseVariant('19-14157289-G-C');
    await act(async () => {
      root.render(
        <VariantWorkbench
          activeInput="19-14157289-G-C"
          setActiveInput={() => {}}
          parsed={parsed}
          handleCopyValue={() => {}}
          copiedId={null}
          activeTheme={THEMES[0]}
          triggerAlert={() => {}}
          genomeBuild="GRCh38"
          onGenomeBuildChange={() => {}}
          enrichment={{
            geneSymbol: 'ADGRL1',
            transcript: 'NM_014921.5',
            codingChange: 'c.2707C>G',
            proteinChange: 'p.Leu903Val',
            source: 'both',
            sources: ['genebe', 'variantvalidator'],
            fetchedAt: Date.now(),
          }}
          enrichmentLoading={false}
          enrichmentError={null}
          liveEnrichmentEnabled={true}
        />,
      );
    });

    expect(container.textContent).toContain('GeneBe + VariantValidator');
    expect(container.textContent).not.toContain('GeneBe + ClinVar');
  });

  it('renders syntax-colored spans for VCF dash coordinates (19-14157289-G-C)', async () => {
    await act(async () => {
      root.render(<HighlightedCoordinate input="19-14157289-G-C" isLight={true} />);
    });

    expect(container.textContent).toBe('19-14157289-G-C');
    expect(container.querySelector('.text-sky-700')?.textContent).toBe('14157289');
    expect(container.querySelector('.text-rose-600')?.textContent).toBe('G');
    expect(container.querySelector('.text-emerald-600')?.textContent).toBe('C');
  });

  it('highlights non-coding or rsID table entries using fallback terms', () => {
    document.body.innerHTML = `
      <table>
        <tbody>
          <tr id="row-match"><td>NM_014921.5:c.2707C>G</td><td>Splice/Coding</td></tr>
        </tbody>
      </table>
    `;
    const el = findMatchingVariantElement(document.body, '', ['NM_014921.5:c.2707C>G', 'c.2707C>G']);
    expect(el?.closest('tr')?.id).toBe('row-match');
  });

  it('keeps gnomAD showing "Not found in gnomAD" when only All of Us fails and renders All of Us counts when resolved', async () => {
    await act(async () => {
      root.render(
        <LiveEnrichmentDetailsCard
          enrichment={{
            source: 'both',
            sources: ['variantvalidator', 'clinvar'],
            geneSymbol: 'ADGRL1',
            rsId: 'rs2512696201',
            clinvarSignificance: 'Uncertain significance',
            clinvarReview: 'criteria provided, single submitter',
            fetchedAt: Date.now(),
            providerStatus: {
              genebe: 'ok',
              variantvalidator: 'ok',
              clinvar: 'ok',
              gnomadV4: 'ok',
              allOfUs: 'error',
            },
          }}
          enrichmentLoading={false}
          isLight={true}
          copiedId={null}
          handleCopyValue={() => {}}
        />,
      );
    });

    expect(container.textContent).toContain('Not found in gnomAD');
    expect(container.textContent).toContain('All of Us (v8):Unavailable');
    expect(container.textContent).not.toContain('Unavailable — refresh to retry');

    await act(async () => {
      root.render(
        <LiveEnrichmentDetailsCard
          enrichment={{
            source: 'both',
            sources: ['genebe', 'clinvar'],
            geneSymbol: 'ADGRL1',
            clinvarSignificance: 'Uncertain significance',
            clinvarSource: 'genebe',
            allOfUsAf: 3.0e-6,
            allOfUsAc: 3,
            allOfUsAn: 1068700,
            allOfUsSource: 'cdr-v8',
            fetchedAt: Date.now(),
            providerStatus: {
              genebe: 'ok',
              clinvar: 'error',
              gnomadV4: 'ok',
              allOfUs: 'ok',
            },
          }}
          enrichmentLoading={false}
          isLight={true}
          copiedId={null}
          handleCopyValue={() => {}}
        />,
      );
    });

    expect(container.textContent).toContain('All of Us: (v8)');
    expect(container.textContent).toContain('3/1,068,700');
    expect(container.textContent).toContain('ClinVar via GeneBe (may be out of date)');
    expect(container.textContent).toContain('Live ClinVar unavailable — refresh to retry');
  });
});
