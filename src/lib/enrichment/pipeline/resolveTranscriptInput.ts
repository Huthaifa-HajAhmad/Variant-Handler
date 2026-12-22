/**
 * Variant Handler — Step 0 for transcript and gene input
 *
 * RefSeq transcripts (NM_/NR_/...) map through VariantValidator, with GeneBe
 * as a GRCh38 backup. Gene-level input (BRAF:c.1799T>A, BRAF:p.V600E) and
 * Ensembl transcripts map through GeneBe; on GRCh37 the result is lifted with
 * VariantValidator first and GeneBe's liftover second.
 */
import { convertViaGeneBeDetailed } from '../../genebe';
import { resolveVariantValidator } from '../../variantValidator';
import { Attempt, REFSEQ_TRANSCRIPT_PREFIX_REGEX, ResolvedCoordContext, publishProgress, resolveTo, setProgressIfCurrent } from './context';
import { acceptStep0VariantValidator, addEnrichmentSource, applyTranscriptGroup, applyVariantValidatorTranscript } from './mergers';
import { formatCdnaBoundsError, liftGrch38ToGrch37Safe } from './liftover';
import { rethrowIfFatal } from './fetchClient';
import { convertWithDbnsfp, settleConversion, throwIfAborted } from './step0Shared';

function changeNotationOf(a: Attempt): string {
  return (a.req.parsed.codingChange || a.req.parsed.proteinChange)!;
}

/** Returns resolved coordinates, or null to let Step 0 fall back to the raw input. */
export async function resolveRefSeqInput(a: Attempt): Promise<ResolvedCoordContext | null> {
  const req = a.req;
  const { build, enrichmentData, providerStatus } = req;
  const changeNotation = changeNotationOf(a);
  const hgvsNotation = `${req.targetSymbolOrTx}:${changeNotation}`;
  setProgressIfCurrent(req, 'Mapping RefSeq coordinates via VariantValidator...');
  a.step0VvAttempted = true;
  let vvErr: unknown = null;
  let gbErr: unknown = null;

  const [vvRes, gbConv] = await Promise.all([
    resolveVariantValidator(hgvsNotation, build, a.performFetch).catch((err: unknown) => {
      rethrowIfFatal(err);
      vvErr = err;
      return null;
    }),
    build === 'GRCh38'
      ? convertViaGeneBeDetailed(hgvsNotation, a.performFetch, req.genebeAuthHeader)
          .then((d) => d.result)
          .catch((err: unknown) => {
            rethrowIfFatal(err);
            gbErr = err;
            return null;
          })
      : Promise.resolve(null),
  ]);
  throwIfAborted(a);

  if (vvRes && (vvRes.hgvsg || vvRes.transcript || vvRes.geneSymbol)) {
    providerStatus.variantvalidator = 'ok';
    if (vvRes.hgvsg) enrichmentData.hgvsg = vvRes.hgvsg;
    applyVariantValidatorTranscript(req, vvRes);
    if (vvRes.validationWarning) enrichmentData.validationWarning = vvRes.validationWarning;
    addEnrichmentSource(enrichmentData, 'variantvalidator');
  } else {
    providerStatus.variantvalidator = vvErr ? 'error' : 'skipped';
  }

  const resolvedHgvsg = vvRes?.hgvsg || gbConv?.hgvsG || '';
  if (resolvedHgvsg) {
    enrichmentData.hgvsg = resolvedHgvsg;
    publishProgress(a);
    return resolveTo(req, resolvedHgvsg);
  }
  if (vvRes?.validationWarning) {
    const formatted = await formatCdnaBoundsError(
      vvRes.validationWarning,
      req.parsed.transcript,
      changeNotation,
      build,
      a.performFetch,
      req.ncbiApiKey,
    );
    if (formatted) throw new Error(formatted);
  }
  if (vvErr && (build === 'GRCh37' || gbErr)) throw vvErr;
  return null;
}

/** GRCh37 coordinates for a GeneBe conversion: VariantValidator on the RefSeq form first, then liftover. */
async function liftConversionToGrch37(
  a: Attempt,
  gbConv: NonNullable<Awaited<ReturnType<typeof convertViaGeneBeDetailed>>['result']>,
): Promise<string> {
  const req = a.req;
  if (gbConv.normalizedInput && REFSEQ_TRANSCRIPT_PREFIX_REGEX.test(gbConv.normalizedInput)) {
    a.step0VvAttempted = true;
    let vv37Err: unknown = null;
    const vv37 = await resolveVariantValidator(gbConv.normalizedInput, 'GRCh37', a.performFetch, req.expectedGeneCodingChange).catch(
      (e: unknown) => {
        rethrowIfFatal(e);
        vv37Err = e;
        return null;
      },
    );
    if (vv37?.hgvsg) {
      acceptStep0VariantValidator(req, vv37);
      return vv37.hgvsg;
    }
    req.providerStatus.variantvalidator = vv37Err ? 'error' : 'skipped';
  }
  const lifted = await liftGrch38ToGrch37Safe(a, gbConv.chr, gbConv.pos, gbConv.ref, gbConv.alt);
  if (!lifted.hgvsg && lifted.warning && !req.enrichmentData.validationWarning) {
    req.enrichmentData.validationWarning = lifted.warning;
  }
  return lifted.hgvsg;
}

/** When GeneBe cannot convert a gene-level input, try the transcript the parser filled in. */
async function resolveBackfilledTranscript(a: Attempt): Promise<string> {
  const { parsed, build } = a.req;
  if (!parsed.transcriptBackfilled || !parsed.transcript || !parsed.codingChange) return '';
  a.step0VvAttempted = true;
  const vvFallback = await resolveVariantValidator(`${parsed.transcript}:${parsed.codingChange}`, build, a.performFetch).catch(
    (e: unknown) => {
      rethrowIfFatal(e);
      return null;
    },
  );
  if (vvFallback?.hgvsg) {
    acceptStep0VariantValidator(a.req, vvFallback);
    return vvFallback.hgvsg;
  }
  a.req.providerStatus.variantvalidator = 'skipped';
  return '';
}

/** Returns resolved coordinates, or null to let Step 0 fall back to the raw input. */
export async function resolveGeneOrEnsemblInput(a: Attempt): Promise<ResolvedCoordContext | null> {
  const req = a.req;
  const { parsed, build } = req;
  const hgvsNotation = `${req.targetSymbolOrTx}:${changeNotationOf(a)}`;
  setProgressIfCurrent(req, `Mapping ${parsed.geneSymbol || req.targetSymbolOrTx} coordinates via GeneBe...`);

  const isProteinQuery = Boolean(!parsed.codingChange && parsed.proteinChange && parsed.geneSymbol);
  const outcome = await convertWithDbnsfp(
    a,
    hgvsNotation,
    isProteinQuery ? { geneProteinQuery: `${parsed.geneSymbol}:${parsed.proteinChange}` } : null,
  );

  const gbConv = outcome.gbDetailed.result;
  let resolvedHgvsg = '';
  if (gbConv) {
    if (gbConv.normalizedInput?.includes(':')) {
      const [normTx, normChange] = gbConv.normalizedInput.split(':');
      applyTranscriptGroup(req, { sourceRank: 1, transcript: normTx, codingChange: normChange, fromNormalizedConvert: true });
    }
    resolvedHgvsg = build === 'GRCh38' ? gbConv.hgvsG : await liftConversionToGrch37(a, gbConv);
  } else if (!outcome.gbDetailed.ambiguousCandidates?.length) {
    resolvedHgvsg = await resolveBackfilledTranscript(a);
  }

  const settled = settleConversion(
    a,
    outcome,
    resolvedHgvsg,
    (cands) =>
      `Multiple variants map to ${hgvsNotation} (${cands.join(', ')}). Enter explicit genomic coordinates or cDNA alleles to disambiguate.`,
  );
  if (settled) return settled;
  if (outcome.gbErr && !outcome.dbRes?.hgvsg) throw outcome.gbErr;
  return null;
}
