## 🧬 What's New in v2.5.0

### 1. ⚡ 10x+ Parallel Enrichment & Single-Pass Highlighting
- **Concurrent provider DAG** — fires MyVariant (`?assembly=hg38|hg19`), Ensembl VEP, ClinVar E-utilities direct, UCSC gnomAD v4, and ALFA in parallel from `t=0` with progressive UI streaming, preserved partial results across `429` retries, and bounded `Retry-After` backoff.
- **Background IPC payload projection** — strips oversized NCBI RefSNP payloads down to the required `dbGaP_PopFreq` annotations inside the MV3 service worker before IPC transfer.
- **Single-pass DOM highlighter** — replaces quadratic `.textContent` subtree scans with a `TreeWalker` scanner featuring cached visibility checks, closed `<details>`/`<dialog>` and zero-opacity filtering, and fallback matching for coding/rsID table rows.

### 2. 🎯 Native ClinVar, dbSNP & Active-Tab Portal Autofill
- **Multi-field ClinVar targeting** — `Autofill Gene` and `Autofill Variant` resolve dedicated `variant`, `gene`, `location`, and `assembly` controls (even inside collapsed `/clinvar/search/` drawers), clear stale sibling fields, and omit `[gene]` qualifiers on ClinVar's gene box while preserving `[gene]` for single-box Entrez `term` inputs (dbSNP `/snp/`).
- **Native NCBI search formats** — `clinvarBuilder` now emits ClinVar's canonical gnomAD-style `/clinvar/search/?variant=chrom-pos-ref-alt&assembly=GRCh38|GRCh37` URLs for genomic coordinates, and `dbsnpBuilder` prioritizes `rsId` followed by Entrez `[CHR] AND [CPOS|CPOS_GRCH37]`.
- **Live-enriched payloads & safe gene resolution** — active-tab autofill merges live-resolved coordinates, transcripts, alleles, and builds across portals (`InterVar`, `VariantValidator`, `Mutalyzer`, `ClinVar`, `dbSNP`, `Open Targets`, `UCSC`), while `resolveActualGeneSymbol` prevents worklist labels such as `"chr19"` or `"dbSNP"` from leaking into portal search fields.

### 3. 🔍 Truthful UI Attribution, MV3 Hardening & Tests
- **Exact multi-provider badges** — distinguishes `MyVariant + Ensembl` from `MyVariant + ClinVar` when ClinVar returns no matches, aligns ClinVar review star scoring (`0` stars for `no criteria`), adds VCF dash/space syntax highlighting in `HighlightedCoordinate`, and clarifies live-resolved VariantValidator hints.
- **Race-free filter handoff** — awaits `REGISTER_PENDING_NAV` with a one-shot UUID nonce, normalizes destination URLs against `www.` and query-order drift, and cleans up loading state cleanly when switching to CNV shorthands.
- **Verification** — **459 unit tests pass across 28 files**, `tsc --noEmit` is clean, `npm run build` succeeds, and all **11 Playwright E2E tests** pass (including new `/clinvar/search/` autofill/field-clearing specs).

---

### Installation
1. Download `variant-handler-v2.5.0.zip` from this release.
2. Unzip the file to a folder on your computer.
3. In Chrome or Edge, go to `chrome://extensions` (or `edge://extensions`).
4. Toggle **Developer mode** in the top-right corner.
5. Click **Load unpacked** and select the extracted folder.
