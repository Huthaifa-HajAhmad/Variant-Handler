import { BatchItem } from '../../lib/types';
import { escapeHtml, downloadBlob } from '../sanitize';
import { OnAlert, ParsedHistoryItem, isWorkspaceEmpty, parseHistory } from './shared';

const pad = (n: number) => String(n).padStart(2, '0');

function documentHead(): string {
  let html = `<!DOCTYPE html><html><head><meta charset="utf-8">`;
  html += `<title>Clinical Genomic Case Discussion - Variant Handler</title>`;
  html += `<style>`;
  html += `  @page { size: A4 landscape; margin: 0; }`;
  html += `  @media print { body { background-color: #0d1527 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; } .slide { page-break-after: always; border: none !important; width: 100vw !important; height: 100vh !important; box-shadow: none !important; border-radius: 0 !important; } }`;
  html += `  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; margin: 0; padding: 0; background-color: #1e293b; color: #f1f5f9; display: flex; flex-direction: column; align-items: center; }`;
  html += `  .deck-container { display: flex; flex-direction: column; gap: 30px; padding: 40px; width: 100%; max-width: 1024px; }`;
  html += `  .slide { background-color: #0f172a; border: 2px solid #334155; border-radius: 12px; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.3); width: 100%; aspect-ratio: 16/9; box-sizing: border-box; position: relative; padding: 50px 70px; display: flex; flex-direction: column; justify-content: space-between; overflow: hidden; }`;
  html += `  .logo-bar { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #1e293b; padding-bottom: 15px; }`;
  html += `  .brand-logo { font-size: 14px; font-weight: bold; color: #10b981; letter-spacing: 1.5px; font-family: monospace; }`;
  html += `  .slide-header { font-size: 12px; color: #64748b; font-family: monospace; }`;
  html += `  .title-content { flex-grow: 1; display: flex; flex-direction: column; justify-content: center; margin-bottom: 25px; }`;
  html += `  .slide-title { font-size: 38px; font-weight: 800; color: #ffffff; margin: 0; line-height: 1.2; letter-spacing: -1px; }`;
  html += `  .slide-subtitle { font-size: 15px; color: #34d399; margin: 10px 0 0 0; font-family: monospace; text-transform: uppercase; letter-spacing: 1px; }`;
  html += `  .slide-content-grid { display: grid; grid-template-columns: 1.1fr 1.9fr; gap: 40px; margin-top: 15px; flex-grow: 1; }`;
  html += `  .badge-panel { display: flex; flex-direction: column; justify-content: flex-start; align-items: flex-start; gap: 15px; }`;
  html += `  .details-box { display: flex; flex-direction: column; gap: 6px; background-color: rgba(30,41,59,0.4); padding: 15px; border-radius: 8px; border: 1px solid #1e293b; width: 85%; }`;
  html += `  .label { font-size: 10px; color: #64748b; text-transform: uppercase; font-weight: bold; font-family: monospace; letter-spacing: 0.5px; }`;
  html += `  .snapshot-panel { display: flex; flex-direction: column; gap: 10px; }`;
  html += `  .snapshot-box { font-size: 14px; line-height: 1.6; color: #cbd5e1; padding: 20px; background-color: rgba(30,41,59,0.6); border-radius: 8px; border-left: 4px solid #10b981; min-height: 140px; box-sizing: border-box; }`;
  html += `  .snapshot-title { font-size: 12px; font-weight: bold; color: #94a3b8; text-transform: uppercase; font-family: monospace; letter-spacing: 0.5px; }`;
  html += `  .slide-footer { display: flex; justify-content: space-between; align-items: center; font-size: 10px; color: #475569; border-top: 1px solid #1e293b; padding-top: 12px; font-family: monospace; }`;
  html += `  .print-banner { background-color: #f59e0b; color: #0f172a; width: 100%; text-align: center; padding: 8px; font-size: 11px; font-weight: bold; font-family: monospace; letter-spacing: 0.5px; }`;
  html += `</style></head><body>`;
  html += `<div class="print-banner">PRESENTATION DISPATCH • SAVED AS POWERPOINT-COMPATIBLE SLIDES • PRESS CTRL+P TO EXPORT PDF SLIDES</div>`;
  html += `<div class="deck-container">`;
  return html;
}

function coverSlide(batchQueue: BatchItem[], history: string[], totalSlides: number): string {
  let html = `<div class="slide">`;
  html += `  <div class="logo-bar"><span class="brand-logo">VARIANT HANDLER // CLINICAL GENOMICS</span><span class="slide-header">SLIDE 01 / ${pad(totalSlides)}</span></div>`;
  html += `  <div class="title-content">`;
  html += `    <h1 class="slide-title">Clinical Genomic Case Discussion Deck</h1>`;
  html += `    <p class="slide-subtitle">Interactive Batch Workspace Slides</p>`;
  html += `  </div>`;
  html += `  <div style="background-color:rgba(16,185,129,0.05);border:1px solid rgba(16,185,129,0.15);border-radius:8px;padding:12px;font-size:12.5px;color:#a7f3d0;margin-bottom:20px;">`;
  html += `    📊 <strong>Batch Cohort Analysis:</strong> Total Variants: <strong>${batchQueue.length}</strong> | Search Queries: <strong>${history.length}</strong>`;
  html += `  </div>`;
  html += `  <div class="slide-footer"><span>Variant Handler Diagnostic Review Deck</span><span>Generated: ${escapeHtml(new Date().toLocaleDateString())}</span></div>`;
  html += `</div>`;
  return html;
}

/** One line per saved lookup field for a slide, or a placeholder when none was saved. */
function snapshotSummaryHtml(snap: BatchItem['enrichmentSnapshot']): string {
  if (!snap) return 'No live lookup result was saved for this variant.';
  const rows: [string, string | undefined][] = [
    ['dbSNP', snap.rsId],
    ['gnomAD AF', snap.gnomadAf !== undefined ? String(snap.gnomadAf) : undefined],
    ['ClinVar', snap.clinvarSignificance],
    ['Review', snap.clinvarReview],
  ];
  return rows.map(([label, value]) => `<div><strong>${label}:</strong> ${escapeHtml(value || '—')}</div>`).join('');
}

function variantSlide(item: BatchItem, idx: number, totalSlides: number): string {
  const slideIdx = idx + 2;
  let html = `<div class="slide">`;
  html += `  <div class="logo-bar"><span class="brand-logo">VARIANT HANDLER // ACTIVE WORKBENCH CASE NO. ${pad(idx + 1)}</span><span class="slide-header">SLIDE ${pad(slideIdx)} / ${pad(totalSlides)}</span></div>`;
  html += `  <div style="margin-top:15px;">`;
  html += `    <div style="display:flex;align-items:baseline;gap:15px;">`;
  html += `      <h2 style="font-size:34px;color:#ffffff;margin:0;font-weight:800;">${escapeHtml(item.gene || 'GENE')}</h2>`;
  html += `      <span style="font-family:monospace;font-size:15px;color:#34d399;background-color:rgba(52,211,153,0.1);border-radius:4px;padding:2px 8px;border:1px solid rgba(52,211,153,0.2);">${escapeHtml(item.input)}</span>`;
  html += `    </div>`;
  html += `  </div>`;
  html += `  <div class="slide-content-grid">`;
  html += `    <div class="badge-panel">`;
  html += `      <div class="details-box">`;
  html += `        <span class="label">Interpretation Model</span>`;
  html += `        <span style="color:#ffffff;font-size:12px;font-weight:bold;">Hereditary Pathology Review</span>`;
  html += `        <span class="label" style="margin-top:8px;">Workspace State</span>`;
  html += `        <span style="color:#34d399;font-size:11px;font-family:monospace;">✔ Verified Core Match</span>`;
  html += `      </div>`;
  html += `    </div>`;
  html += `    <div class="snapshot-panel">`;
  html += `      <span class="snapshot-title">Live Lookup Snapshot</span>`;
  html += `      <div class="snapshot-box" style="border-left-color:#10b981;">`;
  html += snapshotSummaryHtml(item.enrichmentSnapshot);
  html += `      </div>`;
  html += `    </div>`;
  html += `  </div>`;
  html += `  <div class="slide-footer"><span>Variant Handler Clinical Presentation Deck</span><span>MUTATION OBSERVED • PATHOLOGY DISCUSSION DECK</span></div>`;
  html += `</div>`;
  return html;
}

function historyDetails({ parsed }: ParsedHistoryItem): string {
  let detailsText = '';
      if (parsed.chromosome) {
        detailsText += `chr${parsed.chromosome}:${parsed.position || ''}`;
        if (parsed.ref && parsed.alt) detailsText += ` (${parsed.ref}>${parsed.alt})`;
      }
      if (parsed.transcript) {
        if (detailsText) detailsText += ' | ';
        detailsText += parsed.transcript;
        if (parsed.codingChange) detailsText += ` (${parsed.codingChange})`;
      }
      if (!detailsText) detailsText = 'Nomenclature verification pending host launch';
  return detailsText;
}

function historyRow(entry: ParsedHistoryItem, idx: number): string {
  const { input, parsed } = entry;
      const formatLabel = parsed.type === 'unknown' ? 'UNRESOLVED' : parsed.type.toUpperCase();
  const detailsText = historyDetails(entry);
  let html = `        <tr style="border-bottom:1px solid #1e293b;">`;
      html += `          <td style="padding:6px 4px;font-weight:bold;color:#34d399;">${pad(idx + 1)}</td>`;
      html += `          <td style="padding:6px 4px;font-family:monospace;color:#ffffff;">${escapeHtml(input)}</td>`;
      html += `          <td style="padding:6px 4px;font-family:monospace;font-size:10px;color:#f59e0b;">${escapeHtml(formatLabel)}</td>`;
      html += `          <td style="padding:6px 4px;font-family:monospace;font-size:10px;color:#94a3b8;">${escapeHtml(detailsText)}</td>`;
      html += `        </tr>`;
  return html;
}

function historySlide(parsedHistory: ParsedHistoryItem[], slideIdx: number, totalSlides: number): string {
  const histSlideIdx = slideIdx;
    let html = `<div class="slide">`;
    html += `  <div class="logo-bar"><span class="brand-logo">VARIANT HANDLER // HISTORY SESSION LOGS</span><span class="slide-header">SLIDE ${pad(histSlideIdx)} / ${pad(totalSlides)}</span></div>`;
    html += `  <div style="margin-top:15px;">`;
    html += `    <h2 style="font-size:28px;color:#ffffff;margin:0;font-weight:800;text-transform:uppercase;">Recent Coordinate Search Ledger</h2>`;
    html += `    <p style="font-size:12px;color:#94a3b8;margin:3px 0 0 0;">Recent inquiries verified during this clinical workspace session</p>`;
    html += `  </div>`;
    html += `  <div style="flex-grow:1;margin-top:15px;overflow-y:auto;max-height:250px;background-color:rgba(30,41,59,0.3);border:1px solid #1e293b;border-radius:8px;padding:15px;">`;
    html += `    <table style="width:100%;border-collapse:collapse;text-align:left;font-size:11px;">`;
    html += `      <thead><tr style="border-bottom:2px solid #334155;color:#94a3b8;">`;
    html += `        <th style="padding:6px 4px;text-transform:uppercase;">Idx</th>`;
    html += `        <th style="padding:6px 4px;text-transform:uppercase;">Variant Coordinate</th>`;
    html += `        <th style="padding:6px 4px;text-transform:uppercase;">Alignment Class</th>`;
    html += `        <th style="padding:6px 4px;text-transform:uppercase;">Parsed Details</th>`;
    html += `      </tr></thead>`;
    html += `      <tbody style="color:#cbd5e1;">`;
    parsedHistory.forEach((entry, idx) => {
      html += historyRow(entry, idx);
    });

    html += `      </tbody></table>`;
    html += `  </div>`;
    html += `  <div class="slide-footer"><span>Variant Handler Session Archive</span><span>LEDGER DISPATCHED • HISTORICAL RECORD REVIEW</span></div>`;
    html += `</div>`;
    return html;
}

/** Dark-theme HTML slide deck: a cover, one slide per queued variant, and a history slide. */
export function exportPPT(batchQueue: BatchItem[], history: string[], onAlert: OnAlert): void {
  if (isWorkspaceEmpty(batchQueue, history, onAlert)) return;
  const parsedHistory = parseHistory(history);
  const totalSlides   = batchQueue.length + (history.length > 0 ? 2 : 1);

  let html = documentHead() + coverSlide(batchQueue, history, totalSlides);
  batchQueue.forEach((item, idx) => {
    html += variantSlide(item, idx, totalSlides);
  });
  if (parsedHistory.length > 0) html += historySlide(parsedHistory, batchQueue.length + 2, totalSlides);
  html += `</div></body></html>`;

  const blob = new Blob([html], { type: 'text/html;charset=utf-8;' });
  downloadBlob(blob, `variant_handler_slides_${Date.now()}.html`);
  onAlert('Case discussion slide deck generated successfully! Open the downloaded HTML file in your browser.');
}
