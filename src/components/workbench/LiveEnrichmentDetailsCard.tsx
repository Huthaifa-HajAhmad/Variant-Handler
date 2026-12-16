import React from 'react';
import { Check, Copy } from 'lucide-react';
import { EnrichmentData } from '../../hooks/useVariantEnrichment';
import { getReviewStars } from '../../lib/enrichment/responseParsers';

function clinvarSignificanceBadge(sig?: string, isLight = true): { bg: string; text: string; border: string } {
  if (!sig) return { bg: 'bg-slate-50', text: 'text-slate-500', border: 'border-slate-200' };
  const s = sig.toLowerCase();
  if (s.includes('pathogenic') && !s.includes('conflict')) {
    return isLight
      ? { bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200' }
      : { bg: 'bg-rose-950/40', text: 'text-rose-300', border: 'border-rose-900/60' };
  }
  if (s.includes('benign') && !s.includes('conflict')) {
    return isLight
      ? { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200' }
      : { bg: 'bg-emerald-950/40', text: 'text-emerald-300', border: 'border-emerald-900/60' };
  }
  if (s.includes('uncertain') || s.includes('vus') || s.includes('conflict')) {
    return isLight
      ? { bg: 'bg-amber-50', text: 'text-amber-800', border: 'border-amber-200' }
      : { bg: 'bg-amber-950/40', text: 'text-amber-300', border: 'border-amber-900/60' };
  }
  return isLight
    ? { bg: 'bg-slate-100', text: 'text-slate-700', border: 'border-slate-200' }
    : { bg: 'bg-slate-800', text: 'text-slate-300', border: 'border-slate-700' };
}

function afColor(af: number): string {
  if (af >= 0.05)  return '#10b981'; // common   — emerald
  if (af >= 0.001) return '#f59e0b'; // low freq — amber
  if (af >= 1e-4)  return '#ef4444'; // rare     — red
  return '#6366f1';                  // very rare — indigo
}

function formatAf(af: number): string {
  if (af === 0) return '0';
  if (af < 0.0001) return af.toExponential(2);
  return af.toPrecision(3);
}

function formatAfOrCount(af?: number, ac?: number, an?: number): string {
  if (ac !== undefined && an !== undefined) {
    return `${ac}/${an.toLocaleString()}`;
  }
  if (af !== undefined) return formatAf(af);
  return 'Not found';
}

interface LiveEnrichmentDetailsCardProps {
  enrichment: EnrichmentData | null;
  enrichmentLoading: boolean;
  isLight: boolean;
  copiedId: string | null;
  handleCopyValue: (text: string, id: string) => void;
  parsedGeneSymbol?: string;
}

export default function LiveEnrichmentDetailsCard({
  enrichment,
  enrichmentLoading,
  isLight,
  copiedId,
  handleCopyValue,
  parsedGeneSymbol,
}: LiveEnrichmentDetailsCardProps) {
  const cellBaseCls = `p-2.5 rounded-xl border transition-colors flex flex-col justify-start ${
    isLight
      ? 'bg-slate-50/80 border-slate-200 hover:border-slate-300 hover:bg-white'
      : 'bg-slate-900/50 border-slate-800 hover:border-slate-700'
  }`;

  const cellHeaderCls = 'flex items-center justify-between min-h-[20px]';
  const rowValCls = `font-mono text-xs break-all select-text font-semibold ${isLight ? 'text-slate-900' : 'text-slate-100'}`;

  const pulseCls = `rounded animate-pulse motion-reduce:animate-none ${isLight ? 'bg-slate-200' : 'bg-slate-800'}`;

  if (enrichmentLoading && !enrichment) {
    return (
      <>
        <div className={cellBaseCls}>
          <div className={cellHeaderCls}>
            <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${isLight ? 'text-emerald-600' : 'text-emerald-400'}`}>
              Gene Symbol
            </span>
          </div>
          <div className={`h-4 w-12 mt-1.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading gene symbol" />
        </div>
        <div className={cellBaseCls}>
          <div className={cellHeaderCls}>
            <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${isLight ? 'text-sky-600' : 'text-sky-400'}`}>
              dbSNP ID
            </span>
          </div>
          <div className={`h-4 w-16 mt-1.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading dbSNP ID" />
        </div>
        <div className={cellBaseCls}>
          <div className={cellHeaderCls}>
            <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${isLight ? 'text-amber-700' : 'text-amber-400'}`}>
              gnomAD / All of Us
            </span>
          </div>
          <div className={`h-4 w-20 mt-1.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading population frequencies" />
        </div>
        <div className={cellBaseCls}>
          <div className={cellHeaderCls}>
            <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${isLight ? 'text-rose-600' : 'text-rose-400'}`}>
              ClinVar Status
            </span>
          </div>
          <div className={`h-4 w-24 mt-1.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading ClinVar status" />
        </div>
      </>
    );
  }

  if (!enrichment) return null;

  const effectiveGeneSymbol = enrichment.geneSymbol || parsedGeneSymbol;
  const isGeneLiveResolved = Boolean(
    enrichment.geneSymbol &&
      (!parsedGeneSymbol || enrichment.geneSymbol.toUpperCase() !== parsedGeneSymbol.toUpperCase()),
  );
  const mutedTextCls = isLight ? 'text-slate-500' : 'text-slate-400';
  const amberTextCls = isLight ? 'text-amber-700' : 'text-amber-400';

  const ps = enrichment.providerStatus;
  const genebePending = enrichmentLoading && (!ps?.genebe || ps.genebe === 'pending');
  const vvPending = enrichmentLoading && ps?.variantvalidator !== 'skipped' && (!ps?.variantvalidator || ps.variantvalidator === 'pending');
  const dbnsfpPending = enrichmentLoading && ps?.dbnsfp !== 'skipped' && (!ps?.dbnsfp || ps.dbnsfp === 'pending');
  const clinvarPending = enrichmentLoading && (!ps?.clinvar || ps.clinvar === 'pending');
  const v4Skipped = ps?.gnomadV4 === 'skipped';
  const v4Pending = enrichmentLoading && !v4Skipped && (!ps?.gnomadV4 || ps.gnomadV4 === 'pending');
  const allOfUsSkipped = ps?.allOfUs === 'skipped';
  const allOfUsPending = enrichmentLoading && !allOfUsSkipped && (!ps?.allOfUs || ps.allOfUs === 'pending');

  const clinvarBadge = clinvarSignificanceBadge(enrichment.clinvarSignificance, isLight);
  const hasGnomadFreq =
    enrichment.gnomadAf !== undefined ||
    enrichment.gnomadV4ExomeAf !== undefined ||
    enrichment.gnomadV4GenomeAf !== undefined;
  const hasAllOfUsFreq = enrichment.allOfUsAf !== undefined;
  const gnomadPending = genebePending || v4Pending;
  const gnomadError = ps?.genebe === 'error' || (!v4Skipped && ps?.gnomadV4 === 'error');

  return (
    <>
      {/* 1. Gene Symbol */}
      <div className={cellBaseCls}>
        <div className={cellHeaderCls}>
          <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${
            isLight ? 'text-emerald-600' : 'text-emerald-400'
          }`}>
            Gene Symbol
          </span>
          <div className="flex items-center gap-1">
            {isGeneLiveResolved && (
              <span className={`text-[8px] font-mono px-1 rounded border font-semibold ${
                isLight ? 'text-emerald-700 border-emerald-200 bg-emerald-50' : 'text-emerald-400 border-emerald-900 bg-emerald-950/40'
              }`}>
                Live
              </span>
            )}
            {effectiveGeneSymbol && (
              <button
                type="button"
                id="copy-gene-symbol-btn"
                title="Copy gene symbol"
                aria-label="Copy gene symbol"
                onClick={() => handleCopyValue(effectiveGeneSymbol, 'copy-gene')}
                className={`p-1 rounded transition-colors active:scale-[0.96] cursor-pointer ${
                  copiedId === 'copy-gene'
                    ? isLight
                      ? 'text-emerald-600 bg-emerald-50'
                      : 'bg-emerald-500/10 text-emerald-400'
                    : isLight
                    ? 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/60'
                    : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800'
                }`}
              >
                {copiedId === 'copy-gene' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              </button>
            )}
          </div>
        </div>
        <div className="mt-1.5">
          {effectiveGeneSymbol ? (
            <span className={rowValCls}>{effectiveGeneSymbol}</span>
          ) : genebePending || vvPending ? (
            <div className={`h-4 w-12 mt-0.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading gene symbol" />
          ) : ps?.genebe === 'error' && (ps?.variantvalidator === 'error' || ps?.variantvalidator === 'skipped') ? (
            <span className={`text-[10px] ${amberTextCls} italic`}>Unavailable</span>
          ) : (
            <span className={rowValCls}>—</span>
          )}
        </div>
      </div>

      {/* 2. dbSNP ID */}
      <div className={cellBaseCls}>
        <div className={cellHeaderCls}>
          <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${
            isLight ? 'text-sky-600' : 'text-sky-400'
          }`}>
            dbSNP ID
          </span>
          {enrichment.rsId && (
            <button
              type="button"
              id="copy-dbsnp-id-btn"
              title="Copy dbSNP ID"
              aria-label="Copy dbSNP ID"
              onClick={() => handleCopyValue(enrichment.rsId!, 'copy-rs')}
              className={`p-1 rounded transition-colors active:scale-[0.96] cursor-pointer ${
                copiedId === 'copy-rs'
                  ? isLight
                    ? 'text-emerald-600 bg-emerald-50'
                    : 'bg-emerald-500/10 text-emerald-400'
                  : isLight
                  ? 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/60'
                  : 'text-slate-500 hover:text-slate-200 hover:bg-slate-800'
              }`}
            >
              {copiedId === 'copy-rs' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
            </button>
          )}
        </div>
        <div className="mt-1.5">
          {enrichment.rsId ? (
            <span className={rowValCls}>{enrichment.rsId}</span>
          ) : genebePending || clinvarPending || dbnsfpPending ? (
            <div className={`h-4 w-16 mt-0.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading dbSNP ID" />
          ) : ps?.genebe === 'error' && ps?.clinvar === 'error' ? (
            <span className={`text-[10px] ${amberTextCls} italic`}>Unavailable</span>
          ) : (
            <span className={rowValCls}>—</span>
          )}
        </div>
      </div>

      {/* 3. Population Frequencies (gnomAD / All of Us) */}
      <div className={cellBaseCls}>
        <div className={cellHeaderCls}>
          <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${
            isLight ? 'text-amber-700' : 'text-amber-400'
          }`}>
            gnomAD / All of Us
          </span>
        </div>
        {!hasGnomadFreq && !hasAllOfUsFreq ? (
          gnomadPending || allOfUsPending ? (
            <div className={`h-4 w-20 mt-1.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading population frequencies" />
          ) : gnomadError ? (
            <div className={`mt-1.5 py-0.5 text-[10px] ${amberTextCls} italic flex items-center justify-start font-normal`}>
              Unavailable — refresh to retry
            </div>
          ) : (
            <div className="mt-1.5 flex flex-col gap-0.5">
              <div className={`py-0.5 text-[10px] ${mutedTextCls} italic flex items-center justify-start font-normal`}>
                Not found in gnomAD
              </div>
              {ps?.allOfUs === 'error' && (
                <div className="flex items-center justify-between text-[10px] pt-0.5">
                  <span className={`${mutedTextCls} font-normal`}>
                    All of Us{enrichment.allOfUsSource === 'dbnsfp-250k' ? ' (250K)' : ' (v8)'}:
                  </span>
                  <span className={`${amberTextCls} italic`}>Unavailable</span>
                </div>
              )}
            </div>
          )
        ) : (
          <div className="mt-1.5 flex flex-col gap-1 text-[10px]">
            {/* Primary gnomAD (GeneBe v4.1 Genome / Exome) */}
            <div className="flex items-center justify-between">
              <span className={`${mutedTextCls} font-normal`}>
                {enrichment.gnomadVersion ?? 'v4.1 Genome'}:
              </span>
              {enrichment.gnomadAf !== undefined ? (
                <span className="font-mono font-semibold" style={{ color: afColor(enrichment.gnomadAf) }}>
                  {formatAfOrCount(enrichment.gnomadAf, enrichment.gnomadAc, enrichment.gnomadAn)}
                </span>
              ) : genebePending ? (
                <span className={`${mutedTextCls} italic`}>…</span>
              ) : ps?.genebe === 'error' ? (
                <span className={`${amberTextCls} italic`}>Unavailable</span>
              ) : (
                <span className={`${mutedTextCls} italic`}>Not found</span>
              )}
            </div>
            {/* v4.1 Exome & Genome (GRCh38 SNVs only) */}
            {!v4Skipped && (
              <>
                <div className="flex items-center justify-between">
                  <span className={`${mutedTextCls} font-normal`}>v4 Exome:</span>
                  {enrichment.gnomadV4ExomeAf !== undefined ? (
                    <span className="font-mono font-semibold" style={{ color: afColor(enrichment.gnomadV4ExomeAf) }}>
                      {formatAfOrCount(enrichment.gnomadV4ExomeAf, enrichment.gnomadV4ExomeAc, enrichment.gnomadV4ExomeAn)}
                    </span>
                  ) : v4Pending ? (
                    <span className={`${mutedTextCls} italic`}>…</span>
                  ) : ps?.gnomadV4 === 'error' ? (
                    <span className={`${amberTextCls} italic`}>Unavailable</span>
                  ) : (
                    <span className={`${mutedTextCls} italic`}>Not found</span>
                  )}
                </div>
                <div className="flex items-center justify-between">
                  <span className={`${mutedTextCls} font-normal`}>v4 Genome:</span>
                  {enrichment.gnomadV4GenomeAf !== undefined ? (
                    <span className="font-mono font-semibold" style={{ color: afColor(enrichment.gnomadV4GenomeAf) }}>
                      {formatAfOrCount(enrichment.gnomadV4GenomeAf, enrichment.gnomadV4GenomeAc, enrichment.gnomadV4GenomeAn)}
                    </span>
                  ) : v4Pending ? (
                    <span className={`${mutedTextCls} italic`}>…</span>
                  ) : ps?.gnomadV4 === 'error' ? (
                    <span className={`${amberTextCls} italic`}>Unavailable</span>
                  ) : (
                    <span className={`${mutedTextCls} italic`}>Not found</span>
                  )}
                </div>
              </>
            )}
            {/* All of Us (CDR v8 on GRCh38 / dbNSFP 250K on GRCh37) */}
            {(hasAllOfUsFreq || allOfUsPending || ps?.allOfUs === 'error') && (
              <div className="flex items-center justify-between pt-0.5">
                <span className={`${mutedTextCls} font-normal`}>
                  All of Us:{enrichment.allOfUsSource === 'dbnsfp-250k' ? ' (250K)' : enrichment.allOfUsSource === 'cdr-v8' ? ' (v8)' : ''}
                </span>
                {hasAllOfUsFreq ? (
                  <span className="font-mono font-semibold" style={{ color: afColor(enrichment.allOfUsAf!) }}>
                    {formatAfOrCount(enrichment.allOfUsAf, enrichment.allOfUsAc, enrichment.allOfUsAn)}
                  </span>
                ) : allOfUsPending ? (
                  <span className={`${mutedTextCls} italic`}>…</span>
                ) : (
                  <span className={`${amberTextCls} italic`}>Unavailable</span>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 4. ClinVar Clinical Significance */}
      <div className={cellBaseCls}>
        <div className={cellHeaderCls}>
          <span className={`text-[10px] uppercase font-bold tracking-wider font-sans ${
            isLight ? 'text-rose-600' : 'text-rose-400'
          }`}>
            ClinVar Status
          </span>
        </div>
        <div className="mt-1.5">
          {enrichment.clinvarSignificance ? (
            <div className="flex flex-col items-start gap-1">
              <span className={`inline-flex items-center text-[11px] font-semibold px-2 py-0.5 rounded-md border capitalize leading-tight break-words ${clinvarBadge.bg} ${clinvarBadge.text} ${clinvarBadge.border}`}>
                {enrichment.clinvarSignificance}
              </span>
              {getReviewStars(enrichment.clinvarReview) > 0 && (
                <span
                  role="img"
                  className="flex items-center gap-0.5 leading-none"
                  aria-label={`ClinVar review stars: ${getReviewStars(enrichment.clinvarReview)} of 4`}
                >
                  {Array.from({ length: 4 }).map((_, i) => (
                    <span
                      key={i}
                      aria-hidden="true"
                      className={`text-[10px] leading-none ${
                        i < getReviewStars(enrichment.clinvarReview)
                          ? isLight ? 'text-amber-500' : 'text-amber-400'
                          : isLight ? 'text-slate-300' : 'text-slate-700'
                      }`}
                    >
                      ★
                    </span>
                  ))}
                </span>
              )}
              {enrichment.clinvarReview && (
                <span className={`text-[9.5px] leading-snug break-words ${mutedTextCls} font-normal`}>
                  {enrichment.clinvarReview}
                </span>
              )}
              {enrichment.clinvarSource === 'genebe' && (
                <span className={`text-[8.5px] leading-snug ${mutedTextCls} italic font-normal`}>
                  ClinVar via GeneBe (may be out of date)
                </span>
              )}
              {ps?.clinvar === 'error' && (
                <span className={`text-[8.5px] leading-snug ${amberTextCls} italic font-normal`}>
                  Live ClinVar unavailable — refresh to retry
                </span>
              )}
            </div>
          ) : clinvarPending ? (
            <div className={`h-4 w-24 mt-0.5 ${pulseCls}`} role="status" aria-busy="true" aria-label="Loading ClinVar status" />
          ) : ps?.clinvar === 'error' && !enrichment.clinvarSignificance ? (
            <div className={`py-0.5 text-[10px] ${amberTextCls} italic flex items-center justify-start font-normal`}>
              Unavailable — refresh to retry
            </div>
          ) : (
            <div className={`py-0.5 text-[10px] ${mutedTextCls} italic flex items-center justify-start font-normal`}>
              Not found in ClinVar
            </div>
          )}
        </div>
      </div>
    </>
  );
}
