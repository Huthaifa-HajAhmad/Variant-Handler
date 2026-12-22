import { BatchItem } from '../../lib/types';
import { escapeHtml, downloadBlob } from '../sanitize';
import { OnAlert, ParsedHistoryItem, ParsedQueueItem, inferHistorySource, isWorkspaceEmpty, parseHistory, parseQueue } from './shared';

function documentHead(): string {
  let html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">`;
  html += `<head>`;
  html += `<!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet><x:Name>Clinical Variants Report</x:Name><x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions></x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]-->`;
  html += `<meta charset="utf-8">`;
  html += `<style>`;
  html += `  body { font-family: 'Segoe UI', Arial, sans-serif; margin: 0; padding: 25px; background-color: #f8fafc; }`;
  html += `  .section-title { font-size: 16px; font-weight: bold; color: #0f172a; margin-top: 30px; margin-bottom: 10px; border-bottom: 2px solid #cbd5e1; padding-bottom: 5px; text-transform: uppercase; letter-spacing: 0.5px; }`;
  html += `  table { border-collapse: collapse; width: 100%; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); margin-bottom: 30px; }`;
  html += `  th { background-color: #1e293b; color: #ffffff; font-weight: bold; font-size: 11px; text-transform: uppercase; padding: 10px; border: 1px solid #cbd5e1; text-align: left; }`;
  // mso-number-format "\@" makes Excel treat every cell as text, so a value
  // such as =HYPERLINK(...) is shown, never run as a formula.
  html += `  td { padding: 8px 10px; border: 1px solid #cbd5e1; font-size: 11px; color: #334155; mso-number-format: "\\@"; }`;
  html += `  tr:nth-child(even) { background-color: #f1f5f9; }`;
  html += `  .gene-badge { font-weight: bold; color: #4f46e5; }`;
  html += `  .coordinate { font-family: 'Consolas', 'Courier New', monospace; font-size: 11px; color: #0f172a; font-weight: 500; }`;
  html += `</style>`;
  html += `</head>`;
  html += `<body>`;
  html += `<h2 style="color:#0f172a; margin-bottom:5px;">Comprehensive Variant Examination Matrix</h2>`;
  html += `<p style="font-size: 11px; color: #64748b; margin-top:0; margin-bottom: 25px;">Exported via Variant Handler Diagnostic Suite on: ${escapeHtml(new Date().toLocaleString())}</p>`;
  html += `<p style="font-size: 10px; color: #94a3b8; margin-top:0; margin-bottom: 18px;">Enrichment columns (rsID, gnomAD AF, ClinVar) are a point-in-time snapshot captured when each variant was active. May lag the upstream source — verify against the source for clinical use.</p>`;
  return html;
}

function queueTable(parsedQueue: ParsedQueueItem[]): string {
  let html = `<table><thead><tr>`;
  html += `<th style="width:6%;">ID</th><th style="width:18%;">Gene/Transcript</th>`;
  html += `<th style="width:50%;">Variant Coordinate</th>`;
  html += `<th style="width:26%;">Location (Type)</th>`;
  html += `</tr></thead><tbody>`;

  parsedQueue.forEach(({ item, parsed }, idx) => {
    const typeLabel   = parsed.type === 'unknown' ? 'Unspecified' : parsed.type.toUpperCase();
    const detailCoord = parsed.chromosome ? `chr${parsed.chromosome}:${parsed.position}` : 'N/A';

    // FIX: all user data is HTML-escaped before embedding
    html += `<tr>`;
    html += `<td style="text-align:center;font-weight:bold;">${idx + 1}</td>`;
    html += `<td><span class="gene-badge">${escapeHtml(item.gene || 'N/A')}</span></td>`;
    html += `<td><span class="coordinate">${escapeHtml(item.input)}</span></td>`;
    html += `<td><span style="font-size:10px;font-weight:bold;color:#64748b;">${escapeHtml(typeLabel)} (${escapeHtml(detailCoord)})</span></td>`;
    html += `</tr>`;
  });

  html += `</tbody></table>`;
  return html;
}

/** R3: enrichment snapshot sub-table, only when at least one item has a snapshot. */
function snapshotTable(parsedQueue: ParsedQueueItem[]): string {
  if (!parsedQueue.some(({ item }) => item.enrichmentSnapshot)) return '';
  let html = '';
  html += `<div class="section-title" style="margin-top:18px;">1b. Enrichment Snapshot (captured when each variant was active)</div>`;
  html += `<table><thead><tr>`;
  html += `<th style="width:4%;">ID</th><th style="width:24%;">Variant</th><th style="width:12%;">dbSNP rsID</th>`;
  html += `<th style="width:12%;">gnomAD AF</th><th style="width:22%;">ClinVar Significance</th><th style="width:18%;">ClinVar Review</th><th style="width:12%;">Snapshot At</th>`;
  html += `</tr></thead><tbody>`;
  parsedQueue.forEach(({ item }, idx) => {
    const snap = item.enrichmentSnapshot;
    html += `<tr>`;
    html += `<td style="text-align:center;font-weight:bold;">${idx + 1}</td>`;
    html += `<td><span class="coordinate">${escapeHtml(item.input)}</span></td>`;
    html += `<td style="font-family:monospace;">${escapeHtml(snap?.rsId || '—')}</td>`;
    html += `<td style="font-family:monospace;">${snap?.gnomadAf !== undefined ? escapeHtml(String(snap.gnomadAf)) : '—'}</td>`;
    html += `<td>${escapeHtml(snap?.clinvarSignificance || '—')}</td>`;
    html += `<td style="font-size:10px;color:#64748b;">${escapeHtml(snap?.clinvarReview || '—')}</td>`;
    html += `<td style="font-family:monospace;font-size:10px;">${snap ? escapeHtml(new Date(snap.snapshotAt).toLocaleString()) : '—'}</td>`;
    html += `</tr>`;
  });
  html += `</tbody></table>`;
  return html;
}

function queueSection(parsedQueue: ParsedQueueItem[]): string {
  let html = `<div class="section-title">1. Active Diagnostic Batch Queue (${parsedQueue.length})</div>`;
  if (parsedQueue.length === 0) {
    html += `<p style="font-size: 11px; color: #64748b;">No active batch variants registered in queue during export.</p>`;
  } else {
    html += queueTable(parsedQueue) + snapshotTable(parsedQueue);
  }
  return html;
}

function historyRow(entry: ParsedHistoryItem, idx: number): string {
  const { input, parsed } = entry;
  const inferredGene   = inferHistorySource(entry);
      const coordType      = parsed.type === 'unknown' ? 'Unresolved' : parsed.type.toUpperCase();
      const alignmentText  = parsed.chromosome ? `chr${parsed.chromosome}:${parsed.position || ''} (${parsed.ref || ''}>${parsed.alt || ''})` : 'No Genomic Range';
      const transcriptText = parsed.transcript ? `${parsed.transcript} (${parsed.codingChange || ''} ${parsed.proteinChange || ''})` : 'No Transcript Mapping';

  let html = `<tr>`;
      html += `<td style="text-align:center;font-weight:bold;">${idx + 1}</td>`;
      html += `<td><span style="font-weight:bold;color:#4338ca;">${escapeHtml(inferredGene)}</span></td>`;
      html += `<td><span class="coordinate">${escapeHtml(input)}</span></td>`;
      html += `<td style="font-weight:500;font-size:10px;">${escapeHtml(coordType)}</td>`;
      html += `<td style="font-family:monospace;font-size:10px;">${escapeHtml(alignmentText)}</td>`;
      html += `<td style="font-family:monospace;font-size:10px;">${escapeHtml(transcriptText)}</td>`;
      html += `</tr>`;
  return html;
}

function historySection(parsedHistory: ParsedHistoryItem[]): string {
  let html = `<div class="section-title">2. Recent Search History Logs (${parsedHistory.length})</div>`;
  if (parsedHistory.length === 0) {
    html += `<p style="font-size: 11px; color: #64748b;">No recent coordinate searches captured in history.</p>`;
  } else {
    html += `<table><thead><tr>`;
    html += `<th style="width:4%;">ID</th><th style="width:12%;">Gene Reference</th>`;
    html += `<th style="width:25%;">Search Query / Input</th><th style="width:12%;">Format Category</th>`;
    html += `<th style="width:22%;">Parsed Genomic Alignment</th><th style="width:25%;">Parsed Transcript Changes</th>`;
    html += `</tr></thead><tbody>`;
    parsedHistory.forEach((entry, idx) => {
      html += historyRow(entry, idx);
    });

    html += `</tbody></table>`;
  }
  return html;
}

/** Styled HTML workbook that Excel opens as a .xls file. */
export function exportExcel(batchQueue: BatchItem[], history: string[], onAlert: OnAlert): void {
  if (isWorkspaceEmpty(batchQueue, history, onAlert)) return;
  let html = documentHead();
  html += queueSection(parseQueue(batchQueue));
  html += historySection(parseHistory(history));
  html += `</body></html>`;

  const blob = new Blob([html], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  downloadBlob(blob, `clin_comprehensive_matrix_${Date.now()}.xls`);
  onAlert('Successfully generated XLS workbook summarizing both datasets!');
}
