import React from 'react';
import { Cpu, ChevronDown, ChevronUp } from 'lucide-react';
import { EnrichmentData } from '../../hooks/useVariantEnrichment';

interface InSilicoPredictorsCardProps {
  enrichment: EnrichmentData;
  isLight: boolean;
  isPredictorsExpanded: boolean;
  setIsPredictorsExpanded: (val: boolean) => void;
}

function classifyPredictionTone(rawPred?: string): 'pathogenic' | 'benign' | 'ambiguous' {
  const clean = (rawPred || '').trim().toLowerCase();
  if (clean === 'p' || clean === 'lp' || clean.includes('pathogenic')) return 'pathogenic';
  if (clean === 'b' || clean === 'lb' || clean.includes('benign')) return 'benign';
  return 'ambiguous';
}

function formatAmPredLabel(rawPred?: string): string {
  const clean = (rawPred || '').trim().toLowerCase();
  if (clean === 'p' || clean === 'pathogenic') return 'Pathogenic';
  if (clean === 'lp' || clean.includes('likely pathogenic') || clean.includes('likely_pathogenic')) {
    return 'Likely Pathogenic';
  }
  if (clean === 'b' || clean === 'benign') return 'Benign';
  if (clean === 'lb' || clean.includes('likely benign') || clean.includes('likely_benign')) {
    return 'Likely Benign';
  }
  return 'Ambiguous';
}

export default function InSilicoPredictorsCard({
  enrichment,
  isLight,
  isPredictorsExpanded,
  setIsPredictorsExpanded,
}: InSilicoPredictorsCardProps) {
  const availableCount = [
    enrichment.caddPhred,
    enrichment.revelScore,
    enrichment.amScore,
    enrichment.spliceAiScore,
    enrichment.bayesDelScore,
  ].filter((x) => x !== undefined).length;

  const amTone = classifyPredictionTone(enrichment.amPred);

  return (
    <div className={`col-span-2 rounded-lg border overflow-hidden ${
      isLight ? 'bg-slate-50 border-slate-200' : 'bg-slate-900/40 border-slate-800/80'
    }`}>
      <button
        type="button"
        onClick={() => setIsPredictorsExpanded(!isPredictorsExpanded)}
        className={`w-full p-2.5 px-3 flex items-center justify-between text-xs font-semibold select-none transition-colors hover:no-underline outline-none border-none ${
          isLight ? 'hover:bg-slate-100/70 text-slate-700 bg-slate-50' : 'hover:bg-slate-800/45 text-slate-300 bg-slate-900/10'
        }`}
      >
        <div className="flex items-center gap-1.5">
          <Cpu className="w-4 h-4 text-slate-500" />
          <span>In Silico Predictors</span>
          <span className={`text-[9px] px-1.5 py-0.5 rounded font-mono ${
            isLight ? 'bg-slate-200/75 text-slate-600' : 'bg-slate-800 text-slate-400'
          }`}>
            {availableCount} available
          </span>
        </div>
        {isPredictorsExpanded ? (
          <ChevronUp className="w-4 h-4 text-slate-400" />
        ) : (
          <ChevronDown className="w-4 h-4 text-slate-400" />
        )}
      </button>

      {isPredictorsExpanded && (
        <div className={`p-3 border-t space-y-2.5 text-xs ${
          isLight ? 'border-slate-200 bg-white' : 'border-slate-800 bg-slate-950/20'
        }`}>
          <div className="grid grid-cols-3 gap-3">
            {/* CADD v1.7 */}
            <div className="flex flex-col gap-1">
              <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">CADD v1.7</span>
              {enrichment.caddPhred !== undefined ? (
                <div className="flex flex-col gap-0.5 mt-0.5">
                  <span className={`text-sm font-mono font-bold ${isLight ? 'text-slate-800' : 'text-slate-100'}`}>
                    {enrichment.caddPhred.toFixed(1)}
                  </span>
                  <span className={`text-[8px] font-medium ${
                    enrichment.caddPhred >= 20 ? 'text-rose-500' : 'text-slate-400'
                  }`}>
                    {enrichment.caddPhred >= 30
                      ? 'Top 0.1% deleterious'
                      : enrichment.caddPhred >= 20
                      ? 'Top 1% deleterious'
                      : enrichment.caddPhred >= 10
                      ? 'Top 10% deleterious'
                      : 'Likely benign'}
                  </span>
                </div>
              ) : (
                <span className="text-slate-400 italic">No data</span>
              )}
            </div>

            {/* REVEL */}
            <div className="flex flex-col gap-1">
              <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">REVEL</span>
              {enrichment.revelScore !== undefined ? (
                <div className="flex flex-col gap-0.5 mt-0.5">
                  <span className={`text-sm font-mono font-bold ${isLight ? 'text-slate-800' : 'text-slate-100'}`}>
                    {enrichment.revelScore.toFixed(3)}
                  </span>
                  <span className={`text-[8px] font-medium ${
                    enrichment.revelScore >= 0.5 ? 'text-rose-500' : 'text-slate-400'
                  }`}>
                    {enrichment.revelScore >= 0.75
                      ? 'Strongly Pathogenic'
                      : enrichment.revelScore >= 0.5
                      ? 'Pathogenic'
                      : enrichment.revelScore < 0.15
                      ? 'Benign'
                      : 'VUS'}
                  </span>
                </div>
              ) : (
                <span className="text-slate-400 italic">No data</span>
              )}
            </div>

            {/* AlphaMissense */}
            <div className="flex flex-col gap-1">
              <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">AlphaMissense</span>
              {enrichment.amScore !== undefined ? (
                <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                  <span className={`text-sm font-mono font-extrabold ${isLight ? 'text-slate-800' : 'text-slate-100'}`}>
                    {enrichment.amScore.toFixed(3)}
                  </span>
                  {enrichment.amPred && (
                    <span className={`text-[10px] font-semibold ${
                      amTone === 'pathogenic'
                        ? isLight ? 'text-rose-500' : 'text-rose-400'
                        : amTone === 'benign'
                        ? isLight ? 'text-emerald-600' : 'text-emerald-400'
                        : isLight ? 'text-slate-400' : 'text-slate-500'
                    }`}>
                      · {formatAmPredLabel(enrichment.amPred)}
                    </span>
                  )}
                </div>
              ) : (
                <span className="text-slate-400 italic">No data</span>
              )}
            </div>
          </div>

          {(enrichment.spliceAiScore !== undefined || enrichment.bayesDelScore !== undefined || enrichment.acmgCriteria) && (
            <div className={`pt-2 border-t grid grid-cols-2 gap-3 ${isLight ? 'border-slate-100' : 'border-slate-800/70'}`}>
              {/* SpliceAI */}
              {enrichment.spliceAiScore !== undefined && (
                <div className="flex flex-col gap-0.5">
                  <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">SpliceAI Max</span>
                  <div className="flex items-center gap-1.5">
                    <span className={`text-xs font-mono font-bold ${isLight ? 'text-slate-800' : 'text-slate-100'}`}>
                      {enrichment.spliceAiScore.toFixed(2)}
                    </span>
                    {enrichment.spliceAiPred && (
                      <span className="text-[9px] text-slate-400">{enrichment.spliceAiPred}</span>
                    )}
                  </div>
                </div>
              )}

              {/* BayesDel */}
              {enrichment.bayesDelScore !== undefined && (
                <div className="flex flex-col gap-0.5">
                  <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">BayesDel</span>
                  <div className="flex items-center gap-1.5">
                    <span className={`text-xs font-mono font-bold ${isLight ? 'text-slate-800' : 'text-slate-100'}`}>
                      {enrichment.bayesDelScore.toFixed(3)}
                    </span>
                    {enrichment.bayesDelPred && (
                      <span className="text-[9px] text-slate-400">{enrichment.bayesDelPred}</span>
                    )}
                  </div>
                </div>
              )}

              {/* GeneBe Automated ACMG */}
              {enrichment.acmgCriteria && (
                <div className="col-span-2 flex items-center justify-between gap-2 text-[10px]">
                  <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">GeneBe ACMG</span>
                  <span className={`font-mono font-semibold truncate ${isLight ? 'text-slate-700' : 'text-slate-300'}`}>
                    {enrichment.acmgClassification ? `${enrichment.acmgClassification} ` : ''}({enrichment.acmgCriteria})
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
