import { BatchItem } from '../../lib/types';
import { downloadBlob, sanitizeTsvCell } from '../sanitize';
import { OnAlert, ParsedHistoryItem, ParsedQueueItem, inferHistorySource, isWorkspaceEmpty, parseHistory, parseQueue } from './shared';

function queueSection(parsedQueue: ParsedQueueItem[]): string {
  let content = '--- CLINICAL VARIANT BATCH QUEUE ---\r\n';
  content += '# Enrichment columns (rsID, gnomAD AF, ClinVar Sig, ClinVar Review, Snapshot At) are a point-in-time snapshot captured when the variant was active. May lag the upstream source — verify against the source for clinical use.\r\n';
  content +=
    'ID\tGene/Transcript\tVariant Notation\tNomenclature Type\tChromosome\tPosition\tRef Allele\tAlt Allele\tTranscript Ref\tCoding Change\tProtein Change\tdbSNP rsID\tgnomAD AF\tClinVar Significance\tClinVar Review\tEnrichment Snapshot At\r\n';

  parsedQueue.forEach(({ item, parsed }, idx) => {
    const snap = item.enrichmentSnapshot;
    content +=
      `${idx + 1}\t` +
      `${sanitizeTsvCell(item.gene)}\t` +
      `${sanitizeTsvCell(item.input)}\t` +
      `${sanitizeTsvCell(parsed.type)}\t` +
      `${sanitizeTsvCell(parsed.chromosome || 'N/A')}\t` +
      `${sanitizeTsvCell(parsed.position || 'N/A')}\t` +
      `${sanitizeTsvCell(parsed.ref || 'N/A')}\t` +
      `${sanitizeTsvCell(parsed.alt || 'N/A')}\t` +
      `${sanitizeTsvCell(parsed.transcript || 'N/A')}\t` +
      `${sanitizeTsvCell(parsed.codingChange || 'N/A')}\t` +
      `${sanitizeTsvCell(parsed.proteinChange || 'N/A')}\t` +
      `${sanitizeTsvCell(snap?.rsId || 'N/A')}\t` +
      `${snap?.gnomadAf !== undefined ? snap.gnomadAf : 'N/A'}\t` +
      `${sanitizeTsvCell(snap?.clinvarSignificance || 'N/A')}\t` +
      `${sanitizeTsvCell(snap?.clinvarReview || 'N/A')}\t` +
      `${snap ? new Date(snap.snapshotAt).toISOString() : 'N/A'}\r\n`;
  });
  return content;
}

function historySection(parsedHistory: ParsedHistoryItem[]): string {
  if (parsedHistory.length === 0) return '';
  let content = '\r\n--- RECENT SEARCH HISTORY LEDGER ---\r\n';
    content +=
      'ID\tVariant Notation\tInferred Source\tNomenclature Type\tChromosome\tPosition\tRef Allele\tAlt Allele\tTranscript Ref\tCoding Change\tProtein Change\r\n';

    parsedHistory.forEach((entry, idx) => {
      const { input, parsed } = entry;
      const inferredGene = inferHistorySource(entry);

      content +=
        `${idx + 1}\t` +
        `${sanitizeTsvCell(input)}\t` +
        `${sanitizeTsvCell(inferredGene)}\t` +
        `${sanitizeTsvCell(parsed.type)}\t` +
        `${sanitizeTsvCell(parsed.chromosome || 'N/A')}\t` +
        `${sanitizeTsvCell(parsed.position || 'N/A')}\t` +
        `${sanitizeTsvCell(parsed.ref || 'N/A')}\t` +
        `${sanitizeTsvCell(parsed.alt || 'N/A')}\t` +
        `${sanitizeTsvCell(parsed.transcript || 'N/A')}\t` +
        `${sanitizeTsvCell(parsed.codingChange || 'N/A')}\t` +
        `${sanitizeTsvCell(parsed.proteinChange || 'N/A')}\r\n`;
    });
  return content;
}

/** Queue and history as tab-separated text, safe to open in a spreadsheet. */
export function exportTSV(batchQueue: BatchItem[], history: string[], onAlert: OnAlert): void {
  if (isWorkspaceEmpty(batchQueue, history, onAlert)) return;
  const content = queueSection(parseQueue(batchQueue)) + historySection(parseHistory(history));
  const blob = new Blob([content], { type: 'text/tab-separated-values;charset=utf-8;' });
  downloadBlob(blob, `clin_variants_full_report_${Date.now()}.tsv`);
  onAlert('Successfully exported full TSV dataset (Queue & History)!');
}
