import React from 'react';
import { Activity, RotateCw } from 'lucide-react';
import { ColorTheme } from '../../lib/themes';
import { GenomeBuild } from '../../utils/genomeBuild';
import {
  EnrichmentData,
  EnrichmentProvider,
  EnrichmentSourceProvider,
  ProviderStatus,
} from '../../lib/enrichment/types';

const SOURCE_DISPLAY_NAMES: Record<EnrichmentSourceProvider, string> = {
  genebe: 'GeneBe',
  variantvalidator: 'VariantValidator',
  protvar: 'ProtVar',
  dbnsfp: 'dbNSFP',
  clinvar: 'ClinVar',
};

const PROVIDER_DISPLAY_NAMES: Record<EnrichmentProvider, string> = {
  ...SOURCE_DISPLAY_NAMES,
  gnomadV4: 'gnomAD v4',
  allOfUs: 'All of Us',
};

/** Resolves the visual tone key consistently from `sources` before legacy `source`. */
export function getEnrichmentSourceTone(
  enrichment: Pick<EnrichmentData, 'source' | 'sources'>,
): EnrichmentData['source'] {
  if (enrichment.sources && enrichment.sources.length >= 2) return 'both';
  if (enrichment.sources && enrichment.sources.length === 1) return enrichment.sources[0];
  return enrichment.source;
}

/**
 * Formats the attribution label from the distinct contributing
 * providers so partial lookups only claim providers that contributed data.
 */
export function formatEnrichmentSourceLabel(
  enrichment: Pick<EnrichmentData, 'source' | 'sources'>,
): string {
  if (enrichment.sources && enrichment.sources.length >= 2) {
    return enrichment.sources.map((src) => SOURCE_DISPLAY_NAMES[src] ?? src).join(' + ');
  }
  const effectiveSource = getEnrichmentSourceTone(enrichment);
  switch (effectiveSource) {
    case 'genebe':
      return 'GeneBe';
    case 'variantvalidator':
      return 'VariantValidator';
    case 'protvar':
      return 'ProtVar';
    case 'dbnsfp':
      return 'dbNSFP';
    case 'clinvar':
      return 'ClinVar direct';
    case 'both':
      return 'GeneBe + ClinVar';
    case 'none':
    default:
      return 'No annotations found';
  }
}

interface QueryStatusCardProps {
  isLight: boolean;
  activeTheme: ColorTheme;
  genomeBuild: GenomeBuild;
  enrichment: EnrichmentData | null;
  enrichmentLoading: boolean;
  enrichmentProgress?: string | null;
  enrichmentError: string | null;
  onRefreshEnrichment?: () => void;
}

export default function QueryStatusCard({
  isLight,
  activeTheme,
  genomeBuild,
  enrichment,
  enrichmentLoading,
  enrichmentProgress,
  enrichmentError,
  onRefreshEnrichment,
}: QueryStatusCardProps) {
  const sourceTone = enrichment ? getEnrichmentSourceTone(enrichment) : 'none';
  const degradedProviders: string[] =
    !enrichmentLoading && !enrichmentError && enrichment?.providerStatus
      ? (Object.entries(enrichment.providerStatus) as [EnrichmentProvider, ProviderStatus | undefined][])
          .filter(([, status]) => status === 'error')
          .map(([key]) => PROVIDER_DISPLAY_NAMES[key] ?? key)
      : [];

  const isAmbiguous = Boolean(!enrichmentLoading && !enrichmentError && enrichment?.ambiguousCandidates?.length);
  const isAllUnavailable = Boolean(
    !enrichmentLoading && !enrichmentError && enrichment && sourceTone === 'none' && degradedProviders.length > 0,
  );
  const hasCoordWarning = Boolean(
    !enrichmentLoading && !enrichmentError && (enrichment?.refMismatch || enrichment?.validationWarning),
  );
  const isPartial = Boolean(!enrichmentLoading && !enrichmentError && degradedProviders.length > 0 && !isAllUnavailable);
  const isAttention = Boolean(
    enrichmentError || isAmbiguous || isAllUnavailable || hasCoordWarning || isPartial,
  );

  const statusWord = enrichmentLoading
    ? 'Querying'
    : enrichmentError
    ? 'Failed'
    : isAmbiguous
    ? 'Ambiguous'
    : isAllUnavailable
    ? 'Unavailable'
    : hasCoordWarning
    ? 'Warning'
    : isPartial
    ? 'Partial'
    : enrichment && sourceTone === 'none'
    ? 'No match'
    : enrichment
    ? 'Resolved'
    : 'Idle';

  const dotCls = enrichmentLoading
    ? 'bg-indigo-500 animate-pulse motion-reduce:animate-none'
    : isAttention
    ? 'bg-amber-500'
    : enrichment && sourceTone === 'none'
    ? isLight
      ? 'bg-slate-400'
      : 'bg-slate-500'
    : enrichment
    ? 'bg-emerald-500'
    : isLight
    ? 'bg-slate-300'
    : 'bg-slate-600';

  const amberTextCls = isLight ? 'text-amber-700' : 'text-amber-400';

  const renderSourceChain = (label: string) => {
    const parts = label.split(' + ');
    return (
      <span className="text-[11px] font-medium leading-snug">
        {parts.map((part, idx) => (
          <React.Fragment key={`${part}-${idx}`}>
            {idx > 0 && (
              <span className={isLight ? 'text-slate-400' : 'text-slate-600'}> + </span>
            )}
            <span
              className={
                sourceTone === 'none'
                  ? isLight
                    ? 'text-slate-500 italic'
                    : 'text-slate-400 italic'
                  : isLight
                  ? 'text-slate-700'
                  : 'text-slate-200'
              }
            >
              {part}
            </span>
          </React.Fragment>
        ))}
      </span>
    );
  };

  return (
    <div
      id="workbench-query-status-card"
      role="status"
      aria-live="polite"
      className={`px-3.5 py-2.5 rounded-2xl border transition-colors ${
        isLight
          ? 'bg-white border-slate-200 shadow-[0_1px_4px_rgba(0,0,0,0.02)]'
          : `${activeTheme.cardBg} ${activeTheme.border} shadow-[0_2px_8px_rgba(0,0,0,0.2)]`
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Activity className={`w-3.5 h-3.5 shrink-0 ${activeTheme.iconColor}`} />
          <span className={`text-[11px] font-bold uppercase tracking-wider font-sans ${activeTheme.accentText}`}>
            Query Status
          </span>
          <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotCls}`} />
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className={`text-[10px] font-medium font-mono tabular-nums ${
              isAttention
                ? amberTextCls
                : isLight
                ? 'text-slate-500'
                : 'text-slate-400'
            }`}
          >
            {statusWord} · {genomeBuild}
          </span>
          {onRefreshEnrichment && (
            <button
              type="button"
              onClick={onRefreshEnrichment}
              disabled={enrichmentLoading}
              className={`p-1.5 -mr-1 -my-0.5 rounded-lg transition-colors active:scale-[0.96] cursor-pointer ${
                isLight
                  ? 'text-slate-500 hover:text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40'
              }`}
              title="Force refresh live annotations"
              aria-label="Refresh live annotations"
            >
              <RotateCw className={`w-3 h-3 ${enrichmentLoading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
            </button>
          )}
        </div>
      </div>

      <div className="mt-1.5 flex items-center justify-between flex-wrap gap-x-2 gap-y-1">
        {enrichmentLoading && (
          <div className="flex items-center flex-wrap gap-x-2 gap-y-1">
            <span className={`flex items-center gap-1.5 text-[10.5px] font-medium ${isLight ? 'text-slate-600' : 'text-slate-300'}`}>
              {!onRefreshEnrichment && (
                <RotateCw className="w-3 h-3 text-indigo-500 shrink-0 animate-spin motion-reduce:animate-none" />
              )}
              <span>{enrichmentProgress || 'Live lookup...'}</span>
            </span>
            {enrichment && (enrichment.sources?.length ?? 0) > 0 && renderSourceChain(formatEnrichmentSourceLabel(enrichment))}
          </div>
        )}
        {!enrichmentLoading && enrichmentError && (
          <span className={`text-[11px] font-medium ${amberTextCls}`}>
            Lookup failed — {enrichmentError}
          </span>
        )}
        {!enrichmentLoading && !enrichmentError && enrichment && (
          <>
            {isAmbiguous ? (
              <span className={`text-[11px] font-medium ${amberTextCls}`}>
                Multiple candidate alleles — disambiguation required
              </span>
            ) : isAllUnavailable ? (
              <span className={`text-[11px] font-medium ${amberTextCls}`}>
                {degradedProviders.join(', ')} unavailable — refresh to retry
              </span>
            ) : (
              renderSourceChain(formatEnrichmentSourceLabel(enrichment))
            )}
            {hasCoordWarning && !isAmbiguous && !isAllUnavailable && (
              <span className={`text-[10px] font-medium ${amberTextCls}`}>
                Check coordinate warning below
              </span>
            )}
            {isPartial && !hasCoordWarning && (
              <span className={`text-[10px] font-medium ${amberTextCls}`}>
                {degradedProviders.join(', ')} unavailable
              </span>
            )}
          </>
        )}
        {!enrichmentLoading && !enrichmentError && !enrichment && (
          <span className={`text-[10.5px] italic ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
            Ready to query live annotations
          </span>
        )}
      </div>
    </div>
  );
}
