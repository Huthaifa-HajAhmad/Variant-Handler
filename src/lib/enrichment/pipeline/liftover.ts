/**
 * Variant Handler — GRCh38 → GRCh37 liftover and transcript-bounds hints
 */
import { GenomeBuild } from '../../parser';
import { liftoverViaGeneBe } from '../../genebe';
import { resolveVariantValidator, resolveVariantValidatorDual, VariantValidatorResult } from '../../variantValidator';
import { buildGenomicKey } from '../../parsers/formatters';
import { PerformFetch } from '../types';
import { reverseComplement, validateRefAllele } from '../ucscSequence';
import { fetchAlternativeSuggestions } from '../networkServices';
import { Attempt, REFSEQ_TRANSCRIPT_PREFIX_REGEX } from './context';
import { acceptStep0VariantValidator } from './mergers';
import { rethrowIfFatal } from './fetchClient';

export interface LiftoverResult {
  hgvsg: string;
  vvRes?: VariantValidatorResult;
  warning?: string;
}

/**
 * Lifts a GRCh38 variant to GRCh37. VariantValidator's dual-assembly mapping
 * is tried first. GeneBe's point liftover is the fallback, accepted only when
 * the lifted span keeps its length and the reference allele still matches the
 * GRCh37 sequence (so a minus-strand or shifted mapping is never trusted).
 */
export async function liftGrch38ToGrch37Safe(
  a: Attempt,
  chr: string,
  pos: string,
  ref: string,
  alt: string,
): Promise<LiftoverResult> {
  const req = a.req;
  let vv37Err: unknown = null;
  a.step0VvAttempted = true;
  const vv37 = await resolveVariantValidatorDual(`${chr}-${pos}-${ref}-${alt}`, 'GRCh38', 'GRCh37', a.performFetch).catch(
    (err: unknown) => {
      rethrowIfFatal(err);
      vv37Err = err;
      return null;
    },
  );
  if (vv37?.hgvsg) {
    acceptStep0VariantValidator(req, vv37);
    return { hgvsg: vv37.hgvsg, vvRes: vv37 };
  }
  req.providerStatus.variantvalidator = vv37Err ? 'error' : 'skipped';

  const posNum = parseInt(pos, 10);
  if (!Number.isInteger(posNum) || posNum < 1) {
    return { hgvsg: '', warning: 'Unable to lift invalid genomic position to GRCh37.' };
  }
  const locusQuery = ref.length > 1 ? `chr${chr}:${posNum}-${posNum + ref.length - 1}` : `chr${chr}:${posNum}`;
  const lifted = await liftoverViaGeneBe(locusQuery, 'GRCh38', 'GRCh37', a.performFetch, req.genebeAuthHeader).catch(
    (e: unknown) => {
      rethrowIfFatal(e);
      return null;
    },
  );
  if (!lifted || lifted.end - lifted.start + 1 !== ref.length) {
    return { hgvsg: '', warning: `Unable to lift chr${chr}:${pos} (${ref}>${alt}) cleanly to GRCh37.` };
  }

  const liftedRef = lifted.strand === -1 ? reverseComplement(ref) : ref;
  const liftedAlt = lifted.strand === -1 ? reverseComplement(alt) : alt;
  const mismatch = await validateRefAllele(
    { raw: '', isValid: true, type: 'genomic', chromosome: lifted.chr, position: String(lifted.start), ref: liftedRef, alt: liftedAlt },
    'GRCh37',
    a.performFetch,
  );
  if (mismatch) return { hgvsg: '', warning: mismatch };
  return { hgvsg: buildGenomicKey(lifted.chr, lifted.start, liftedRef, liftedAlt) };
}

/** Formats an out-of-bounds cDNA diagnostic with cross-build or alternative transcript hints. */
export async function formatCdnaBoundsError(
  errMsg: string,
  accession: string | undefined,
  changeNotation: string,
  build: GenomeBuild,
  performFetch: PerformFetch,
  ncbiApiKey?: string,
): Promise<string | null> {
  const isOutOfBounds =
    /out of (?:bounds|range|transcript|sequence)|beyond.*transcript|exceeds.*length|Unable to map.*cDNA/i.test(errMsg);
  if (!isOutOfBounds) return null;

  let clearMsg = `No annotations found. A potential transcript-coordinate mismatch was detected for ${accession ? `${accession}:${changeNotation}` : changeNotation}.`;

  const otherBuild: GenomeBuild = build === 'GRCh37' ? 'GRCh38' : 'GRCh37';
  if (accession && REFSEQ_TRANSCRIPT_PREFIX_REGEX.test(accession) && changeNotation) {
    try {
      const otherRes = await resolveVariantValidator(`${accession}:${changeNotation}`, otherBuild, performFetch);
      if (otherRes.hgvsg) return `${clearMsg} Switch build to ${otherBuild}?`;
    } catch {
      // ignore cross-build check failure
    }
  }

  try {
    const alternatives = await fetchAlternativeSuggestions(changeNotation, performFetch, ncbiApiKey);
    if (alternatives.length > 0) {
      clearMsg += ` Did you mean: ${alternatives.join(' or ')}?`;
    }
  } catch {
    // ignore suggestion lookup failure
  }
  return clearMsg;
}
