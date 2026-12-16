/**
 * Variant Handler — Transcript Ladder & Cross-Provider Merge Engine
 *
 * Implements arrival-order-independent transcript arbitration across
 * VariantValidator, GeneBe, and user-supplied coordinates/notations:
 *   MANE Select > MANE Plus Clinical > Canonical / RefSeq Select > Alternative
 * while respecting version-exact user transcript pins and preventing chimeric
 * `<wrong_transcript>:<user_c>` pairs on gene-level coding inputs.
 */

import { EnrichmentData, TranscriptLabel } from './types';

export type TranscriptAccessionMatch =
  | 'exact'
  | 'unversioned-match'
  | 'version-mismatch'
  | 'different';

export interface TranscriptMergeState {
  transcriptGroupRank: number;
  labelSourceRank: number;
  explicitUserTranscript?: string;
  userHasCoding: boolean;
  userCodingChange?: string;
  userHasProtein: boolean;
  preserveUserGene: boolean;
}

export interface TranscriptCandidate {
  sourceRank: 1 | 2;
  transcript?: string;
  transcriptLabel?: TranscriptLabel;
  codingChange?: string;
  proteinChange?: string;
  geneSymbol?: string;
  /** True when derived from GeneBe /v2/convert normalizedInput for the active query. */
  fromNormalizedConvert?: boolean;
}

const TRANSCRIPT_TIER_RANK: Record<TranscriptLabel, number> = {
  'MANE Select': 4,
  'MANE Plus Clinical': 3,
  Canonical: 2,
  'RefSeq Select': 2,
  Alternative: 1,
};

/** Returns numeric priority rank for a transcript designation label. */
export function getTranscriptTierRank(label?: TranscriptLabel): number {
  return label ? TRANSCRIPT_TIER_RANK[label] ?? 0 : 0;
}

/** Compares two transcript accessions while distinguishing missing vs mismatched `.version` suffixes. */
export function compareTranscriptAccessions(a?: string, b?: string): TranscriptAccessionMatch {
  const cleanA = a?.trim().toUpperCase();
  const cleanB = b?.trim().toUpperCase();
  if (!cleanA || !cleanB) return 'different';

  const [baseA, verA] = cleanA.split('.');
  const [baseB, verB] = cleanB.split('.');
  if (!baseA || !baseB || baseA !== baseB) return 'different';
  if (verA && verB) {
    return verA === verB ? 'exact' : 'version-mismatch';
  }
  return 'unversioned-match';
}

/** Creates initial mutable arbitration state for a variant enrichment run. */
export function createTranscriptMergeState(opts: {
  explicitUserTranscript?: string;
  userCodingChange?: string;
  userHasProtein: boolean;
  preserveUserGene: boolean;
}): TranscriptMergeState {
  return {
    transcriptGroupRank: 0,
    labelSourceRank: 0,
    explicitUserTranscript: opts.explicitUserTranscript,
    userHasCoding: Boolean(opts.userCodingChange),
    userCodingChange: opts.userCodingChange,
    userHasProtein: opts.userHasProtein,
    preserveUserGene: opts.preserveUserGene,
  };
}

/** Commutative label comparator: higher tier always wins; ties prefer higher sourceRank. */
function shouldAcceptLabel(
  currentLabel: TranscriptLabel | undefined,
  currentLabelRank: number,
  incomingLabel: TranscriptLabel | undefined,
  incomingRank: number,
): incomingLabel is TranscriptLabel {
  if (!incomingLabel) return false;
  if (!currentLabel) return true;
  const curTier = getTranscriptTierRank(currentLabel);
  const incTier = getTranscriptTierRank(incomingLabel);
  if (incTier !== curTier) return incTier > curTier;
  return incomingRank >= currentLabelRank;
}

function applyResolvedProtein(
  target: EnrichmentData,
  p: string | undefined,
  allowOverwriteUser: boolean,
  userHasProtein: boolean,
): boolean {
  if (userHasProtein && !allowOverwriteUser) return false;
  if (p) {
    target.proteinChange = p;
    delete target.proteinNote;
    return true;
  }
  if (target.proteinNote?.startsWith('UniProt ')) {
    delete target.proteinChange;
    delete target.proteinNote;
  }
  return false;
}

/**
 * Merges a provider's transcript/coding/protein/gene group into `target` in an
 * arrival-order-independent manner while enforcing version pinning and anti-chimera rules.
 */
export function mergeTranscriptCandidate(
  target: EnrichmentData,
  state: TranscriptMergeState,
  cand: TranscriptCandidate,
): boolean {
  if (!cand.transcript && !cand.codingChange && !cand.proteinChange && !cand.transcriptLabel) {
    return false;
  }

  // ── Branch 1: Explicit user-entered transcript accession ──────────────────
  if (state.explicitUserTranscript) {
    const match = cand.transcript
      ? compareTranscriptAccessions(state.explicitUserTranscript, cand.transcript)
      : 'unversioned-match';
    if (cand.transcript && (match === 'different' || match === 'version-mismatch')) {
      return false;
    }

    let changed = false;
    if (
      shouldAcceptLabel(
        target.transcriptLabel,
        state.labelSourceRank,
        cand.transcriptLabel,
        cand.sourceRank,
      )
    ) {
      target.transcriptLabel = cand.transcriptLabel;
      state.labelSourceRank = cand.sourceRank;
      changed = true;
    }

    if (cand.sourceRank < state.transcriptGroupRank) {
      return changed;
    }

    if (
      match === 'unversioned-match' &&
      cand.transcript &&
      /\.\d+$/.test(cand.transcript.trim())
    ) {
      target.transcript = cand.transcript;
      changed = true;
    }
    if (!state.userHasCoding && cand.codingChange) {
      target.codingChange = cand.codingChange;
      changed = true;
    }
    if (applyResolvedProtein(target, cand.proteinChange, false, state.userHasProtein)) {
      changed = true;
    }
    if (cand.geneSymbol && !state.preserveUserGene) {
      target.geneSymbol = cand.geneSymbol;
      changed = true;
    }
    if (cand.transcript) {
      state.transcriptGroupRank = cand.sourceRank;
    }
    return changed;
  }

  // ── Branch 2: Auto-selected transcript (genomic / rsID / gene-level c. / p.) ─
  if (!cand.fromNormalizedConvert && state.userHasCoding && state.userCodingChange) {
    if (
      !cand.codingChange ||
      cand.codingChange.trim().toUpperCase() !== state.userCodingChange.trim().toUpperCase()
    ) {
      return false;
    }
  }

  const existingMatch: TranscriptAccessionMatch =
    target.transcript && cand.transcript
      ? compareTranscriptAccessions(target.transcript, cand.transcript)
      : 'different';

  // Same transcript (including unversioned -> versioned upgrade)
  if (
    state.transcriptGroupRank > 0 &&
    (existingMatch === 'exact' || existingMatch === 'unversioned-match')
  ) {
    let changed = false;
    if (
      shouldAcceptLabel(
        target.transcriptLabel,
        state.labelSourceRank,
        cand.transcriptLabel,
        cand.sourceRank,
      )
    ) {
      target.transcriptLabel = cand.transcriptLabel;
      state.labelSourceRank = cand.sourceRank;
      changed = true;
    }
    if (cand.sourceRank < state.transcriptGroupRank) {
      return changed;
    }
    state.transcriptGroupRank = cand.sourceRank;
    if (cand.transcript && (/\.\d+$/.test(cand.transcript.trim()) || !target.transcript)) {
      target.transcript = cand.transcript;
      changed = true;
    }
    if (cand.codingChange && (!state.userHasCoding || cand.fromNormalizedConvert)) {
      target.codingChange = cand.codingChange;
      changed = true;
    }
    if (applyResolvedProtein(target, cand.proteinChange, true, state.userHasProtein)) {
      changed = true;
    }
    if (cand.geneSymbol && !state.preserveUserGene) {
      target.geneSymbol = cand.geneSymbol;
      changed = true;
    }
    return changed;
  }

  // Different transcript (or first resolved transcript)
  const curTier = getTranscriptTierRank(target.transcriptLabel);
  const incTier = getTranscriptTierRank(cand.transcriptLabel);
  const bothHaveKnownTier = curTier > 0 && incTier > 0;
  const curIsNm = /^NM_/i.test(target.transcript || '');
  const incIsNm = /^NM_/i.test(cand.transcript || '');

  const incomingWins =
    state.transcriptGroupRank === 0
      ? true
      : bothHaveKnownTier
      ? incTier > curTier ||
        (incTier === curTier &&
          (cand.sourceRank > state.transcriptGroupRank ||
            (cand.sourceRank === state.transcriptGroupRank && incIsNm && !curIsNm)))
      : cand.sourceRank > state.transcriptGroupRank ||
        (cand.sourceRank === state.transcriptGroupRank && incTier > curTier);

  if (!incomingWins) return false;

  const wasUnranked = state.transcriptGroupRank === 0;
  if (!wasUnranked) {
    delete target.transcriptLabel;
    state.labelSourceRank = 0;
    if (!state.userHasCoding || cand.fromNormalizedConvert) {
      delete target.codingChange;
    }
    delete target.proteinChange;
    delete target.proteinNote;
  }

  state.transcriptGroupRank = cand.sourceRank;
  let changed = false;
  if (cand.transcript) {
    target.transcript = cand.transcript;
    changed = true;
  }
  if (cand.transcriptLabel) {
    target.transcriptLabel = cand.transcriptLabel;
    state.labelSourceRank = cand.sourceRank;
    changed = true;
  }
  if (cand.codingChange && (!state.userHasCoding || cand.fromNormalizedConvert)) {
    target.codingChange = cand.codingChange;
    changed = true;
  }
  const preserveInitialUserProtein = wasUnranked && state.userHasProtein && !cand.proteinChange;
  if (
    !preserveInitialUserProtein &&
    applyResolvedProtein(target, cand.proteinChange, true, state.userHasProtein)
  ) {
    changed = true;
  }
  if (cand.geneSymbol && !state.preserveUserGene) {
    target.geneSymbol = cand.geneSymbol;
    changed = true;
  }
  return changed;
}
