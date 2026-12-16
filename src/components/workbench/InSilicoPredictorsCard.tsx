import React from 'react';
import { Cpu } from 'lucide-react';
import { EnrichmentData } from '../../hooks/useVariantEnrichment';

interface InSilicoPredictorsCardProps {
  enrichment: EnrichmentData;
  isLight: boolean;
  enrichmentLoading?: boolean;
}

type VerdictTone = 'pathogenic' | 'moderate' | 'benign' | 'neutral';
type MissingState = 'loading' | 'unavailable' | 'nodata';

interface PredictorVerdict {
  label: string;
  tone: VerdictTone;
}

const TONE_BADGE_CLS: Record<VerdictTone, { light: string; dark: string }> = {
  pathogenic: {
    light: 'text-rose-700 bg-rose-50 border-rose-200',
    dark: 'text-rose-300 bg-rose-950/50 border-rose-800/80',
  },
  moderate: {
    light: 'text-amber-700 bg-amber-50 border-amber-200',
    dark: 'text-amber-300 bg-amber-950/50 border-amber-800/80',
  },
  benign: {
    light: 'text-emerald-700 bg-emerald-50 border-emerald-200',
    dark: 'text-emerald-300 bg-emerald-950/50 border-emerald-800/80',
  },
  neutral: {
    light: 'text-slate-600 bg-slate-100 border-slate-200',
    dark: 'text-slate-300 bg-slate-800/70 border-slate-700',
  },
};

/** Classifies CADD v1.7 PHRED scores along calibrated predictor impact tiers. */
function classifyCadd(score: number): PredictorVerdict {
  if (score >= 28.1) return { label: 'Deleterious (Mod.)', tone: 'pathogenic' };
  if (score >= 25.3) return { label: 'Deleterious', tone: 'pathogenic' };
  if (score >= 20) return { label: 'Elevated (Top 1%)', tone: 'moderate' };
  if (score <= 17.3) return { label: 'Tolerated', tone: 'benign' };
  return { label: 'Uncertain', tone: 'neutral' };
}

/** Classifies REVEL scores using ClinGen SVI (Pejaver et al. 2022) calibrated bands. */
function classifyRevel(score: number): PredictorVerdict {
  if (score >= 0.932) return { label: 'Deleterious (Strong)', tone: 'pathogenic' };
  if (score >= 0.773) return { label: 'Deleterious (Mod.)', tone: 'pathogenic' };
  if (score >= 0.644) return { label: 'Deleterious', tone: 'pathogenic' };
  if (score <= 0.29) return { label: 'Tolerated', tone: 'benign' };
  return { label: 'Uncertain', tone: 'neutral' };
}

function classifyAlphaMissense(score: number, rawPred?: string): PredictorVerdict {
  const clean = (rawPred || '').trim().toLowerCase().replace(/_/g, ' ');
  if (clean === 'p' || clean === 'pathogenic') return { label: 'Pathogenic', tone: 'pathogenic' };
  if (clean === 'lp' || clean.includes('likely pathogenic')) {
    return { label: 'Likely Pathogenic', tone: 'pathogenic' };
  }
  if (clean === 'b' || clean === 'benign') return { label: 'Benign', tone: 'benign' };
  if (clean === 'lb' || clean.includes('likely benign')) {
    return { label: 'Likely Benign', tone: 'benign' };
  }
  if (clean) return { label: 'Ambiguous', tone: 'neutral' };

  if (score >= 0.564) return { label: 'Likely Pathogenic', tone: 'pathogenic' };
  if (score <= 0.34) return { label: 'Likely Benign', tone: 'benign' };
  return { label: 'Ambiguous', tone: 'neutral' };
}

function classifySpliceAi(score: number, rawPred?: string): PredictorVerdict {
  const clean = (rawPred || '').trim().toLowerCase().replace(/_/g, ' ');
  if (clean) {
    if (clean.includes('high') || clean.includes('pathogenic') || clean === 'd') {
      return { label: 'High splice', tone: 'pathogenic' };
    }
    if (clean.includes('moderate') || clean.includes('medium')) {
      return { label: 'Moderate', tone: 'moderate' };
    }
    if (clean.includes('benign') || clean.includes('low')) {
      return { label: clean.includes('benign') ? 'Benign' : 'Low impact', tone: 'benign' };
    }
    return { label: 'Uncertain', tone: 'neutral' };
  }
  if (score >= 0.5) return { label: 'High splice', tone: 'pathogenic' };
  if (score >= 0.2) return { label: 'Moderate', tone: 'moderate' };
  return { label: 'Low impact', tone: 'benign' };
}

/**
 * Classifies BayesDel using recognized provider labels first, failing safe to
 * "Uncertain" for unknown strings, and applying model-specific Pejaver 2022 cutoffs.
 */
function classifyBayesDel(
  score: number,
  rawPred?: string,
  model: 'noAF' | 'addAF' = 'noAF',
): PredictorVerdict {
  const clean = (rawPred || '').trim().toLowerCase().replace(/_/g, ' ');
  if (clean) {
    if (clean === 'd' || clean === 'deleterious' || clean === 'pathogenic') {
      return { label: 'Deleterious', tone: 'pathogenic' };
    }
    if (clean === 'lp' || clean === 'likely pathogenic' || clean.includes('likely pathogenic')) {
      return { label: 'Likely Del.', tone: 'pathogenic' };
    }
    if (clean === 't' || clean === 'tolerated' || clean === 'benign') {
      return { label: 'Tolerated', tone: 'benign' };
    }
    if (clean === 'lb' || clean === 'likely benign' || clean.includes('likely benign')) {
      return { label: 'Likely Tol.', tone: 'benign' };
    }
    return { label: 'Uncertain', tone: 'neutral' };
  }

  if (model === 'addAF') {
    return score >= 0.0693
      ? { label: 'Deleterious', tone: 'pathogenic' }
      : { label: 'Tolerated', tone: 'benign' };
  }
  if (score >= 0.27) return { label: 'Deleterious (Mod.)', tone: 'pathogenic' };
  if (score >= 0.13) return { label: 'Deleterious', tone: 'pathogenic' };
  if (score <= -0.18) return { label: 'Tolerated', tone: 'benign' };
  return { label: 'Uncertain', tone: 'neutral' };
}

function getMissingPredictorState(
  enrichment: EnrichmentData,
  enrichmentLoading: boolean | undefined,
  providers: Array<'genebe' | 'dbnsfp'>,
): MissingState {
  const ps = enrichment.providerStatus;
  if (enrichmentLoading) {
    if (providers.length === 0) return 'loading';
    if (providers.some((p) => !ps?.[p] || ps[p] === 'pending')) return 'loading';
  }
  if (
    providers.length > 0 &&
    ps &&
    providers.some((p) => ps[p] === 'error') &&
    providers.every((p) => ps[p] === 'error' || ps[p] === 'skipped')
  ) {
    return 'unavailable';
  }
  return 'nodata';
}

interface PredictorRowProps {
  name: string;
  formattedScore?: string;
  verdict?: PredictorVerdict;
  missingState: MissingState;
  isLight: boolean;
}

function PredictorRow({
  name,
  formattedScore,
  verdict,
  missingState,
  isLight,
}: PredictorRowProps) {
  const missingText =
    missingState === 'loading'
      ? 'Loading…'
      : missingState === 'unavailable'
      ? 'Unavailable'
      : 'No data';
  const missingCls =
    missingState === 'unavailable'
      ? isLight
        ? 'text-amber-700'
        : 'text-amber-400'
      : isLight
      ? 'text-slate-500'
      : 'text-slate-400';

  return (
    <div className="flex items-center justify-between gap-2 py-1.5 first:pt-0.5 last:pb-0.5 min-h-[26px]">
      <span className={`text-[10.5px] font-semibold tracking-tight ${
        isLight ? 'text-slate-600' : 'text-slate-300'
      }`}>
        {name}
      </span>
      {formattedScore !== undefined && verdict ? (
        <div className="flex items-center justify-end gap-2 shrink-0">
          <span
            className={`px-1.5 py-0.5 rounded border text-[9px] font-semibold leading-none whitespace-nowrap ${
              isLight ? TONE_BADGE_CLS[verdict.tone].light : TONE_BADGE_CLS[verdict.tone].dark
            }`}
          >
            {verdict.label}
          </span>
          <span
            className={`min-w-[48px] text-right font-mono tabular-nums text-xs font-bold ${
              isLight ? 'text-slate-900' : 'text-slate-100'
            }`}
          >
            {formattedScore}
          </span>
        </div>
      ) : (
        <span className={`text-[10px] italic font-normal ${missingCls}`}>
          {missingText}
        </span>
      )}
    </div>
  );
}

export default function InSilicoPredictorsCard({
  enrichment,
  isLight,
  enrichmentLoading,
}: InSilicoPredictorsCardProps) {
  const caddMissing = enrichmentLoading ? 'loading' : 'nodata';
  const gbOrDbnsfpMissing = getMissingPredictorState(
    enrichment,
    enrichmentLoading,
    ['genebe', 'dbnsfp'],
  );
  const fullAcmgText = enrichment.acmgCriteria
    ? `${enrichment.acmgClassification ? `${enrichment.acmgClassification} ` : ''}(${enrichment.acmgCriteria})`
    : undefined;

  return (
    <div
      id="in-silico-predictors-card"
      className={`col-span-2 p-3 rounded-xl border transition-colors ${
        isLight
          ? 'bg-slate-50/80 border-slate-200 hover:border-slate-300 hover:bg-white'
          : 'bg-slate-900/50 border-slate-800 hover:border-slate-700'
      }`}
    >
      <div className="min-h-[20px] flex items-center gap-1.5 mb-2">
        <Cpu className={`w-3.5 h-3.5 shrink-0 ${isLight ? 'text-indigo-600' : 'text-indigo-400'}`} />
        <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${
          isLight ? 'text-indigo-600' : 'text-indigo-400'
        }`}>
          In Silico Predictors
        </span>
      </div>

      <div className={`divide-y ${isLight ? 'divide-slate-200/70' : 'divide-slate-800/70'}`}>
        <PredictorRow
          name="CADD v1.7"
          formattedScore={enrichment.caddPhred !== undefined ? enrichment.caddPhred.toFixed(1) : undefined}
          verdict={enrichment.caddPhred !== undefined ? classifyCadd(enrichment.caddPhred) : undefined}
          missingState={caddMissing}
          isLight={isLight}
        />
        <PredictorRow
          name="REVEL"
          formattedScore={enrichment.revelScore !== undefined ? enrichment.revelScore.toFixed(3) : undefined}
          verdict={enrichment.revelScore !== undefined ? classifyRevel(enrichment.revelScore) : undefined}
          missingState={gbOrDbnsfpMissing}
          isLight={isLight}
        />
        <PredictorRow
          name="AlphaMissense"
          formattedScore={enrichment.amScore !== undefined ? enrichment.amScore.toFixed(3) : undefined}
          verdict={enrichment.amScore !== undefined ? classifyAlphaMissense(enrichment.amScore, enrichment.amPred) : undefined}
          missingState={gbOrDbnsfpMissing}
          isLight={isLight}
        />
        {enrichment.spliceAiScore !== undefined && (
          <PredictorRow
            name="SpliceAI Max"
            formattedScore={enrichment.spliceAiScore.toFixed(2)}
            verdict={classifySpliceAi(enrichment.spliceAiScore, enrichment.spliceAiPred)}
            missingState="nodata"
            isLight={isLight}
          />
        )}
        {enrichment.bayesDelScore !== undefined && (
          <PredictorRow
            name="BayesDel"
            formattedScore={enrichment.bayesDelScore.toFixed(3)}
            verdict={classifyBayesDel(enrichment.bayesDelScore, enrichment.bayesDelPred, enrichment.bayesDelModel)}
            missingState={gbOrDbnsfpMissing}
            isLight={isLight}
          />
        )}
        {fullAcmgText && (
          <div className="flex items-center justify-between gap-2 py-1.5 first:pt-0.5 last:pb-0.5 min-h-[26px]">
            <span className={`text-[10.5px] font-semibold tracking-tight shrink-0 ${
              isLight ? 'text-slate-600' : 'text-slate-300'
            }`}>
              GeneBe ACMG
            </span>
            <span
              title={fullAcmgText}
              className={`text-[10px] font-mono font-semibold text-right truncate ${
                isLight ? 'text-slate-700' : 'text-slate-300'
              }`}
            >
              {fullAcmgText}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
