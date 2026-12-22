/**
 * Variant Handler — VariantWorkbench
 *
 * Primary interactive workbench view for coordinate breakdown, live variant annotation,
 * population frequencies, in-silico predictor evaluation, and active tab automation.
 */
import { Layers } from 'lucide-react';
import { ParsedVariant, parseGenomicHgvs } from '../lib/parser';
import { formatGenomicKeyAsHgvs, toHgvsGenomic } from '../lib/parsers/formatters';
import { isConcreteBase } from '../lib/platforms';
import { GenomeBuild } from '../utils/genomeBuild';
import { ColorTheme } from '../lib/themes';
import { EnrichmentData } from '../lib/enrichment/types';
import { compareTranscriptAccessions } from '../lib/enrichment/transcriptLadder';

import VariantInputSection from './workbench/VariantInputSection';
import QueryStatusCard from './workbench/QueryStatusCard';
import CoordinateBreakdownCard from './workbench/CoordinateBreakdownCard';
import LiveEnrichmentDetailsCard from './workbench/LiveEnrichmentDetailsCard';
import InSilicoPredictorsCard from './workbench/InSilicoPredictorsCard';
import ActiveTabIntegrationCard from './workbench/ActiveTabIntegrationCard';
import SidepanelAlertBanner from './SidepanelAlertBanner';

export { getEnrichmentSourceTone, formatEnrichmentSourceLabel } from './workbench/QueryStatusCard';

interface VariantWorkbenchProps {
  activeInput: string;
  setActiveInput: (val: string) => void;
  parsed: ParsedVariant;
  handleCopyValue: (text: string, id: string) => void;
  copiedId: string | null;
  activeTheme: ColorTheme;
  triggerAlert: (msg: string) => void;
  genomeBuild: GenomeBuild;
  onGenomeBuildChange: (build: GenomeBuild) => void;
  enrichment: EnrichmentData | null;
  enrichmentLoading: boolean;
  enrichmentProgress?: string | null;
  enrichmentError: string | null;
  liveEnrichmentEnabled: boolean;
  onRefreshEnrichment?: () => void;
  onAutofillVariant?: () => void;
  onAutofillGene?: () => void;
  onHighlightInTab?: () => void;
  activeTabUrl?: string;
  onInstantLookup?: (text: string) => void;
  /** Notice-banner state — rendered in the space below the Active Tab card. */
  alertMsg?: string;
  alertVisible?: boolean;
  onDismissAlert?: () => void;
  onSelectSuggestion?: (sug: string) => void;
}

export default function VariantWorkbench({
  activeInput,
  setActiveInput,
  parsed,
  handleCopyValue,
  copiedId,
  activeTheme,
  triggerAlert,
  genomeBuild,
  onGenomeBuildChange,
  enrichment,
  enrichmentLoading,
  enrichmentProgress,
  enrichmentError,
  liveEnrichmentEnabled,
  onRefreshEnrichment,
  onAutofillVariant,
  onAutofillGene,
  onHighlightInTab,
  activeTabUrl,
  onInstantLookup,
  alertMsg,
  alertVisible,
  onDismissAlert,
  onSelectSuggestion,
}: VariantWorkbenchProps) {
  const isLight = activeTheme.isLight;

  // Auto-detected build from raw input
  const autoDetectedBuild = parsed.genomeBuild;

  let chromosome = parsed.chromosome;
  let position = parsed.position;
  let ref = parsed.ref;
  let alt = parsed.alt;
  let isGenomicLiveResolved = false;

  if (enrichment?.hgvsg) {
    const resolvedGenomic = parseGenomicHgvs(enrichment.hgvsg);
    if (resolvedGenomic) {
      chromosome = resolvedGenomic.chromosome;
      position = resolvedGenomic.position;
      ref = resolvedGenomic.ref;
      alt = resolvedGenomic.alt;
      isGenomicLiveResolved = !parsed.chromosome;
    } else {
      const match = enrichment.hgvsg.match(/^chr(2[0-2]|1[0-9]|[1-9]|X|Y|MT|M):g\.([0-9]+)(?:_([0-9]+))?(?:([ACGTN\-]+)>([ACGTN\-]+)|(delins|del|ins|dup|inv)([ACGTN]*))?$/i);
      if (match) {
        chromosome = match[1];
        position = match[2];
        isGenomicLiveResolved = !parsed.chromosome;
      }
    }
  }

  const codingChange = enrichment?.codingChange || parsed.codingChange;
  const explicitParsedTranscript = !parsed.transcriptBackfilled ? parsed.transcript : undefined;
  const transcript =
    explicitParsedTranscript && /\.\d+$/.test(explicitParsedTranscript)
      ? explicitParsedTranscript
      : enrichment?.transcript ||
        (!parsed.transcriptBackfilled || codingChange ? parsed.transcript : undefined);
  const txMatch =
    transcript && enrichment?.transcript
      ? compareTranscriptAccessions(transcript, enrichment.transcript)
      : null;
  const transcriptLabel =
    transcript &&
    enrichment?.transcriptLabel &&
    (!enrichment.transcript || txMatch === 'exact' || txMatch === 'unversioned-match')
      ? enrichment.transcriptLabel
      : undefined;
  const isCodingLiveResolved = !!(enrichment?.codingChange && !parsed.codingChange);

  const proteinChange = enrichment?.proteinChange || parsed.proteinChange;
  const isProteinLiveResolved = !!(enrichment?.proteinChange && !parsed.proteinChange);

  const genomicValue = enrichment?.hgvsg
    ? formatGenomicKeyAsHgvs(enrichment.hgvsg)
    : chromosome && position && isConcreteBase(ref) && isConcreteBase(alt)
      ? toHgvsGenomic(`chr${chromosome}`, parseInt(position, 10), ref!, alt!)
      : chromosome && position && ref && alt
        ? `chr${chromosome}:g.${position}${ref}>${alt}`
        : '';
  const codingValue = codingChange && transcript ? `${transcript}:${codingChange}` : '';
  const proteinValue = proteinChange ?? '';
  const isSplicingOrIntronic = codingChange ? /c\.\d+([+-]\d+)/.test(codingChange) : false;

  return (
    <div className="space-y-3 pb-2 animate-fade-in">
      {/* 1. Anchored Master Input & Assembly Control */}
      <VariantInputSection
        activeInput={activeInput}
        setActiveInput={setActiveInput}
        isLight={isLight}
        activeTheme={activeTheme}
        triggerAlert={triggerAlert}
        genomeBuild={genomeBuild}
        onGenomeBuildChange={onGenomeBuildChange}
        autoDetectedBuild={autoDetectedBuild}
        onInstantLookup={onInstantLookup}
      />

      {/* 1b. Dedicated Query Status Box (directly beneath input capsule) */}
      {liveEnrichmentEnabled && parsed.isValid && (
        <QueryStatusCard
          isLight={isLight}
          activeTheme={activeTheme}
          genomeBuild={genomeBuild}
          enrichment={enrichment}
          enrichmentLoading={enrichmentLoading}
          enrichmentProgress={enrichmentProgress}
          enrichmentError={enrichmentError}
          onRefreshEnrichment={onRefreshEnrichment}
        />
      )}

      {/* 2. Main Coordinate Breakdown Card */}
      <div className={`p-3.5 rounded-2xl border transition-all duration-200 ${
        isLight
          ? 'bg-white border-slate-200 shadow-[0_1px_4px_rgba(0,0,0,0.02)]'
          : `${activeTheme.cardBg} ${activeTheme.border} shadow-[0_2px_8px_rgba(0,0,0,0.2)]`
      }`}>
        {/* Card Header (Clean Single-Line Hierarchy) */}
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            <Layers className={`w-3.5 h-3.5 shrink-0 ${activeTheme.iconColor}`} />
            <span className={`text-[11px] font-bold uppercase tracking-wider ${activeTheme.accentText}`}>
              Parsed Coordinates
            </span>
            {parsed.copyNumberChange && (
              <span
                className={`text-[9px] font-semibold px-1.5 py-0.5 rounded-full border font-mono ${
                  isLight
                    ? 'text-orange-700 border-orange-200 bg-orange-50/80'
                    : 'text-orange-300 border-orange-800 bg-orange-950/40'
                }`}
                title={`Copy-number change: ${parsed.copyNumberChange}`}
              >
                {parsed.copyNumberChange.toUpperCase()}
              </span>
            )}
            {parsed.vaf !== undefined && (
              <span
                className={`text-[9px] font-semibold px-1.5 py-0.5 rounded-full border font-mono ${
                  isLight
                    ? 'text-rose-700 border-rose-200 bg-rose-50/80'
                    : 'text-rose-300 border-rose-800 bg-rose-950/40'
                }`}
                title={parsed.annotationText ? `Report annotation: ${parsed.annotationText}` : 'Allele fraction from report annotation'}
              >
                VAF {(parsed.vaf * 100).toFixed(1).replace(/\.0$/, '')}%
              </span>
            )}
          </div>
        </div>

        {/* Coordinate Breakdown Fields */}
        <CoordinateBreakdownCard
          activeInput={activeInput}
          parsed={parsed}
          enrichment={enrichment}
          isLight={isLight}
          handleCopyValue={handleCopyValue}
          copiedId={copiedId}
          chromosome={chromosome}
          position={position}
          ref={ref}
          alt={alt}
          isGenomicLiveResolved={isGenomicLiveResolved}
          codingChange={codingChange}
          transcript={transcript}
          transcriptLabel={transcriptLabel}
          isCodingLiveResolved={isCodingLiveResolved}
          proteinChange={proteinChange}
          isProteinLiveResolved={isProteinLiveResolved}
          genomicValue={genomicValue}
          codingValue={codingValue}
          proteinValue={proteinValue}
          isSplicingOrIntronic={isSplicingOrIntronic}
        />

        {/* Live Enrichment Grid (Zero Divider Lines) */}
        <div className="grid grid-cols-2 gap-2 mt-2.5">
          {liveEnrichmentEnabled && parsed.isValid && (
            <LiveEnrichmentDetailsCard
              enrichment={enrichment}
              enrichmentLoading={enrichmentLoading}
              isLight={isLight}
              copiedId={copiedId}
              handleCopyValue={handleCopyValue}
              parsedGeneSymbol={parsed.geneSymbol}
            />
          )}

          {liveEnrichmentEnabled &&
            parsed.isValid &&
            enrichment &&
            (!enrichmentLoading ||
              enrichment.caddPhred !== undefined ||
              enrichment.revelScore !== undefined ||
              enrichment.amScore !== undefined ||
              enrichment.spliceAiScore !== undefined ||
              enrichment.bayesDelScore !== undefined) && (
            <InSilicoPredictorsCard
              enrichment={enrichment}
              enrichmentLoading={enrichmentLoading}
              isLight={isLight}
            />
          )}

          {liveEnrichmentEnabled && parsed.isValid && (enrichment?.refMismatch || enrichment?.validationWarning) && (
            <div className={`col-span-2 p-2 rounded-xl border text-[10px] font-medium flex items-center gap-1.5 ${
              isLight ? 'bg-amber-50/80 border-amber-200 text-amber-800' : 'bg-amber-950/30 border-amber-900/50 text-amber-300'
            }`}>
              <span>{enrichment.refMismatch || enrichment.validationWarning}</span>
            </div>
          )}
        </div>
      </div>

      {/* 3. Standalone Active Tab Integration Card */}
      {parsed.isValid && (
        <ActiveTabIntegrationCard
          isLight={isLight}
          activeTabUrl={activeTabUrl}
          parsed={parsed}
          enrichment={enrichment}
          onAutofillVariant={onAutofillVariant}
          onAutofillGene={onAutofillGene}
          onHighlightInTab={onHighlightInTab}
        />
      )}

      {/* 4. Notice banner — occupies the free space below the Active Tab card */}
      {alertMsg && onDismissAlert && onSelectSuggestion && (
        <SidepanelAlertBanner
          alertMsg={alertMsg}
          alertVisible={!!alertVisible}
          isLight={isLight}
          onDismiss={onDismissAlert}
          onSelectSuggestion={onSelectSuggestion}
          onGenomeBuildChange={onGenomeBuildChange}
          triggerAlert={triggerAlert}
        />
      )}
    </div>
  );
}
