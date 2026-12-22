/**
 * Variant Handler — Step 0 for rsID input
 *
 * GeneBe converts the rsID to GRCh38 coordinates (lifted to GRCh37 when that
 * build is selected). dbNSFP can confirm or replace the result. An rsID that
 * covers several alternate alleles is reported as ambiguous, never guessed.
 */
import { Attempt, ResolvedCoordContext, resolveUnchanged, setProgressIfCurrent } from './context';
import { liftGrch38ToGrch37Safe } from './liftover';
import { convertWithDbnsfp, settleConversion } from './step0Shared';

export async function resolveRsId(a: Attempt): Promise<ResolvedCoordContext> {
  const req = a.req;
  const rsId = req.rawQueryKey;
  setProgressIfCurrent(req, `Resolving ${rsId} coordinates via GeneBe...`);
  const outcome = await convertWithDbnsfp(a, rsId, { rsId });

  const gbRes = outcome.gbDetailed.result;
  let resolvedKey = '';
  if (gbRes && req.build === 'GRCh38') {
    resolvedKey = gbRes.hgvsG;
  } else if (gbRes) {
    const lifted = await liftGrch38ToGrch37Safe(a, gbRes.chr, gbRes.pos, gbRes.ref, gbRes.alt);
    if (lifted.hgvsg) {
      resolvedKey = lifted.hgvsg;
    } else if (lifted.warning && !req.enrichmentData.validationWarning) {
      req.enrichmentData.validationWarning = lifted.warning;
    }
  }

  const settled = settleConversion(
    a,
    outcome,
    resolvedKey,
    (cands) =>
      `Multiple alleles map to ${rsId} (${cands.join(', ')}). Enter explicit coordinates or HGVS alleles to disambiguate.`,
  );
  if (settled) return settled;

  if (outcome.gbErr) {
    req.providerStatus.genebe = 'error';
  } else if (!gbRes && !req.enrichmentData.validationWarning) {
    req.providerStatus.genebe = 'skipped';
  }
  return resolveUnchanged(req, null);
}
