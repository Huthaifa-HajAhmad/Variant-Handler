/**
 * Helpers shared by the TSV, Excel and slide-deck exporters.
 *
 * Every exporter HTML-escapes user strings (escapeHtml) or neutralises
 * spreadsheet formulas (sanitizeTsvCell); see ../sanitize.ts.
 */
import { BatchItem } from '../../lib/types';
import { parseVariant } from '../../lib/parser';
import type { ParsedVariant } from '../../lib/parser';

export type OnAlert = (msg: string) => void;
export type ParsedQueueItem = { item: BatchItem; parsed: ParsedVariant };
export type ParsedHistoryItem = { input: string; parsed: ParsedVariant };

/** Alerts and returns true when there is nothing to export. */
export function isWorkspaceEmpty(batchQueue: BatchItem[], history: string[], onAlert: OnAlert): boolean {
  if (batchQueue.length > 0 || history.length > 0) return false;
  onAlert('Workspace is empty. Add variants or run history searches to export!');
  return true;
}

/** Parses each variant once per export, not once per row. */
export function parseQueue(batchQueue: BatchItem[]): ParsedQueueItem[] {
  return batchQueue.map((item) => ({ item, parsed: parseVariant(item.input) }));
}

export function parseHistory(history: string[]): ParsedHistoryItem[] {
  return history.map((input) => ({ input, parsed: parseVariant(input) }));
}

/** Label for a history row: the transcript prefix, the chromosome, or RAW. */
export function inferHistorySource({ input, parsed }: ParsedHistoryItem): string {
  if (parsed.transcript) return input.split(':')[0] || 'Genomic';
  return parsed.chromosome ? `chr${parsed.chromosome}` : 'RAW';
}
