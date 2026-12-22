/**
 * Variant Handler — Step 0: resolve any input to concrete genomic coordinates
 *
 * Provider tasks need chromosome, position and alleles. Inputs that lack them
 * (rsIDs, transcript or gene notation, structural shorthand without alleles)
 * are resolved here first. Tasks that need coordinates wait on the promise
 * this returns; the rest start at once.
 */
import { resolveUcscSequence } from '../ucscSequence';
import { Attempt, ResolvedCoordContext, publishProgress, resolveTo, resolveUnchanged } from './context';
import { resolveRsId } from './resolveRsId';
import { resolveGeneOrEnsemblInput, resolveRefSeqInput } from './resolveTranscriptInput';

/** Structural shorthand (e.g. g.100_102del) gets its alleles from the UCSC reference sequence. */
async function resolveStructural(a: Attempt): Promise<ResolvedCoordContext> {
  const req = a.req;
  const ucscRes = await resolveUcscSequence(req.parsed, req.build, a.performFetch);
  if (!ucscRes) return resolveUnchanged(req, req.initialGenomicMatch);
  req.enrichmentData.hgvsg = ucscRes.resolvedHgvsg;
  publishProgress(a);
  return resolveTo(req, ucscRes.resolvedHgvsg);
}

async function resolveCoordinates(a: Attempt): Promise<ResolvedCoordContext> {
  const req = a.req;
  // A 429 retry keeps coordinates an earlier attempt already resolved.
  if (req.resolvedCoordCtx) return req.resolvedCoordCtx;
  if (req.needsStructuralUcsc) return resolveStructural(a);
  if (req.isRsIdInput) return resolveRsId(a);
  if (req.needsStep0Mapping && req.targetSymbolOrTx) {
    const resolved = req.isRefSeqInput ? await resolveRefSeqInput(a) : await resolveGeneOrEnsemblInput(a);
    if (resolved) return resolved;
  }
  return resolveUnchanged(req, req.initialGenomicMatch);
}

/**
 * Starts Step 0. The returned promise may reject; tasks that await it handle
 * that, and the empty catch stops an "unhandled rejection" warning when no
 * task awaits it.
 */
export function startCoordinateResolution(a: Attempt): Promise<ResolvedCoordContext> {
  const promise = resolveCoordinates(a);
  promise.catch(() => {});
  return promise;
}
