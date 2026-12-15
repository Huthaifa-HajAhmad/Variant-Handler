/**
 * Variant Handler — Deterministic Runtime & Critical-Path Benchmark (`npm run bench`)
 *
 * Offline micro-benchmark measuring:
 *   1. Cold & warm `parseVariant()` throughput
 *   2. 16-portal `buildPlatformUrl()` recompute cost
 *   3. `findMatchingVariantElement()` DOM table scan (TreeWalker vs legacy multi-pass)
 *   4. Simulated enrichment critical-path DAG (t=0 parallel fan-out vs legacy serial waterfall)
 */
import { performance } from 'perf_hooks';
// @ts-ignore jsdom has no bundled .d.ts in devDependencies
import { JSDOM } from 'jsdom';
import {
  parseVariant,
  _clearParseVariantCache,
  buildPlatformUrl,
  INITIAL_PLATFORMS,
} from '../src/lib/parser';
import { findMatchingVariantElement } from '../src/content/highlight';

const SAMPLE_VARIANTS = [
  'chr7:g.140753336A>T',
  '7-140753336-A-T',
  'chr6-32038297 C>T',
  'NM_004333.6:c.1799T>A',
  'PAH:c.1222C>T',
  'BRAF V600E (VAF 32%)',
  'chr9:g.38068458_38068460del',
  'rs113488022',
  'ERBB2 amplification',
  'NC_000007.14:g.117559590A>G',
  'Figure 3 prose text that should be rejected quickly',
  'ATM:p.Thr1675del',
];

function legacyDomScan(doc: Document, searchTerms: string[]): HTMLElement | null {
  const candidates = Array.from(doc.querySelectorAll('td, span, div, a, tr')) as HTMLElement[];
  let matchElement: HTMLElement | null = null;
  for (const term of searchTerms) {
    const lowerTerm = term.toLowerCase();
    const found = candidates.find((el) => (el.textContent ?? '').trim().toLowerCase() === lowerTerm);
    if (found) {
      matchElement = found;
      break;
    }
  }
  if (!matchElement) {
    const tds = Array.from(doc.querySelectorAll('td')) as HTMLElement[];
    for (const term of searchTerms) {
      const lowerTerm = term.toLowerCase();
      const found = tds.find((el) => (el.textContent ?? '').trim().toLowerCase().includes(lowerTerm));
      if (found) {
        matchElement = found;
        break;
      }
    }
  }
  return matchElement;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function runBench(): Promise<void> {
  console.log('\nVariant Handler — Runtime Benchmark Suite\n=========================================');

  // 1. Parser Throughput (Cold vs Warm)
  for (const s of SAMPLE_VARIANTS) parseVariant(s);

  const coldIters = 1000;
  let t0 = performance.now();
  for (let i = 0; i < coldIters; i++) {
    _clearParseVariantCache();
    for (const s of SAMPLE_VARIANTS) parseVariant(s);
  }
  const coldTotalMs = performance.now() - t0;
  const coldUs = (coldTotalMs * 1000) / (coldIters * SAMPLE_VARIANTS.length);

  t0 = performance.now();
  for (let i = 0; i < coldIters; i++) {
    for (const s of SAMPLE_VARIANTS) parseVariant(s);
  }
  const warmTotalMs = performance.now() - t0;
  const warmUs = (warmTotalMs * 1000) / (coldIters * SAMPLE_VARIANTS.length);

  console.log(
    `1. Parser (12k ops):       cold = ${coldUs.toFixed(2)} us/call | cached = ${warmUs.toFixed(2)} us/call`,
  );

  // 2. 16-Platform URL Builders
  const parsedTx = parseVariant('NM_004333.6:c.1799T>A');
  const enrich = {
    hgvsg: 'chr7:g.140753336A>T',
    geneSymbol: 'BRAF',
    rsId: 'rs113488022',
    proteinChange: 'p.Val600Glu',
    codingChange: 'c.1799T>A',
    transcript: 'NM_004333.6',
  };
  t0 = performance.now();
  for (let i = 0; i < 2000; i++) {
    for (const plat of INITIAL_PLATFORMS) {
      buildPlatformUrl(parsedTx, plat, 'GRCh38', enrich);
    }
  }
  const urlUs = ((performance.now() - t0) * 1000) / 2000;
  console.log(
    `2. Launchpad (${INITIAL_PLATFORMS.length} portals): ${urlUs.toFixed(2)} us per full recompute`,
  );

  // 3. Content Script DOM Highlighting (2,000-row table, median of 7 runs)
  let rowsHtml = '';
  for (let i = 0; i < 2000; i++) {
    rowsHtml += `<tr><td><div><span>chr7:14075${1000 + i} A&gt;G</span></div></td><td><span>c.${100 + i}A&gt;G</span></td><td><div><a href="#">p.Ala${100 + i}Thr</a></div></td><td><span>0.00012</span></td></tr>`;
  }
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body><div id="app"><div class="wrapper"><table><tbody>${rowsHtml}</tbody></table></div></div></body></html>`,
  );
  const doc = dom.window.document;
  const legacyTerms = ['p.Val600Glu', 'Val600Glu', 'p.V600E', 'V600E'];
  const hitTerms = ['p.Ala2050Thr', 'Ala2050Thr', 'p.A2050T', 'A2050T'];

  // Warmup
  findMatchingVariantElement(doc.body, 'p.Ala2050Thr');
  legacyDomScan(doc, hitTerms);

  const trials = 7;
  const legMissRuns: number[] = [];
  const fastMissRuns: number[] = [];
  const legHitRuns: number[] = [];
  const fastHitRuns: number[] = [];

  for (let i = 0; i < trials; i++) {
    t0 = performance.now();
    legacyDomScan(doc, legacyTerms);
    legMissRuns.push(performance.now() - t0);

    t0 = performance.now();
    findMatchingVariantElement(doc.body, 'p.Val600Glu');
    fastMissRuns.push(performance.now() - t0);

    t0 = performance.now();
    legacyDomScan(doc, hitTerms);
    legHitRuns.push(performance.now() - t0);

    t0 = performance.now();
    findMatchingVariantElement(doc.body, 'p.Ala2050Thr');
    fastHitRuns.push(performance.now() - t0);
  }

  const legacyMissMs = median(legMissRuns);
  const fastMissMs = median(fastMissRuns);
  const legacyHitMs = median(legHitRuns);
  const fastHitMs = median(fastHitRuns);

  console.log(
    `3. DOM Highlight (2k rows, median/${trials}): miss ${legacyMissMs.toFixed(1)} ms -> ${fastMissMs.toFixed(1)} ms (${(legacyMissMs / Math.max(0.01, fastMissMs)).toFixed(1)}x) | hit ${legacyHitMs.toFixed(1)} ms -> ${fastHitMs.toFixed(1)} ms (${(legacyHitMs / Math.max(0.01, fastHitMs)).toFixed(1)}x)`,
  );

  // 4. Illustrative Enrichment Critical-Path Model (deterministic fixed-RTT DAG calculation)
  // Models a GRCh38 SNV lookup using representative provider RTTs (ms):
  const rtt = {
    ucscRef: 400,
    ensemblMap: 400,
    myVariant: 250,
    clinvar: 800,
    ncbiAlfa: 600,
    ucscGnomad: 400,
    ensemblVep: 1200,
  };
  // Legacy serial waterfall gated all cells behind `!enrichmentLoading`, so legacy first-paint === full completion:
  const legacyDoneMs =
    rtt.ucscRef +
    rtt.ensemblMap +
    rtt.myVariant +
    Math.max(rtt.ensemblVep, rtt.ucscGnomad, rtt.clinvar + rtt.ncbiAlfa);
  // Optimized t=0 parallel DAG renders partial cells as soon as MyVariant resolves and finishes at max parallel branch:
  const optFirstPaintMs = rtt.myVariant;
  const optDoneMs = Math.max(
    rtt.ucscRef,
    rtt.ucscGnomad,
    rtt.ensemblVep,
    rtt.clinvar,
    rtt.myVariant + rtt.ncbiAlfa,
  );

  console.log(
    `4. Enrichment Critical-Path Model (illustrative fixed RTT): first-paint ${legacyDoneMs} ms -> ${optFirstPaintMs} ms (${(legacyDoneMs / optFirstPaintMs).toFixed(1)}x) | full ${legacyDoneMs} ms -> ${optDoneMs} ms (${(legacyDoneMs / optDoneMs).toFixed(1)}x)\n`,
  );
}

void runBench();
