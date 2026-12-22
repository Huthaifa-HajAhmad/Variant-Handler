# Product Requirements Document — Variant Handler Extension

**Version:** 2.8.0 | **Status:** Active Development

> **Scope:** Rare-disease (germline) genomics is the primary use case. Handles SNVs and small sequence-level indels; does **not** support cytogenetic/structural CNVs, translocations, or somatic calling / VAF-based workflows. The latest release supports oncology **lookups** via Franklin and OncoKB launch buttons, plus parsing of trailing `(VAF 32%)` report annotations and the `GENE amplification/deletion` shorthand. See the top-level README "Scope & Intended Use" and [`LIMITATIONS.md`](./LIMITATIONS.md).

---

## 1. Executive Summary

**Variant Handler** is a stateful, persistent Chrome sidebar extension for clinical geneticists, molecular pathologists, and bioinformaticians. It eliminates a fundamental friction in genomic workflows: each annotation database (ClinVar, gnomAD, UCSC, SpliceAI, VariantValidator, and others) demands variant coordinates in a different format — HGVSg, HGVSc, VCF dash notation, coordinate ranges — and there is no cross-database format translation tool.

Variant Handler acts as a persistent, format-aware clipboard that:
1. Accepts a variant in any notation
2. Parses it into structured fields (chromosome, position, alleles, transcript, coding change, protein change) entirely client-side
3. Presents launch buttons to 16 clinical databases, each pre-formatted for that platform's expected input
4. Autofills the reformatted variant directly into the target site's search field

It also provides a multi-variant worklist with saved lookup snapshots, search history, and three export formats (TSV, styled Excel, clinical slide deck).

---

## 2. Core Objectives

| Objective | How It Is Met |
|-----------|--------------|
| Standardise input parsing | Local regex engine covering HGVSg, VCF, HGVSc, HGVSp, NC_ accessions, and mitochondrial MT |
| Cross-portal interoperability | Content script injects an autofill button into 15 supported clinical databases; format translation is automatic |
| Diagnostic workflow continuity | Batch queue with `localStorage` persistence survives browser restart; history debounced to avoid noise |
| Cohort export | TSV for downstream analysis; styled XLS for lab records; HTML slide deck for MDT case discussions |
| Security | All user-derived strings sanitised before HTML export; `https:`-only URL validation; optional live lookup (GeneBe, VariantValidator, ProtVar, UCSC, All of Us, dbNSFP, ClinVar) can be disabled in Settings for sensitive variants; no third-party favicon/analytics requests |

---

## 3. User Personas

### Primary: Clinical Scientist / Molecular Pathologist
- Annotates 10–50 variants per session across 3–5 databases
- Needs fast cross-portal navigation without reformatting coordinates by hand
- Produces reports (PDF / Excel) for clinical discussion

### Secondary: Bioinformatician
- Bulk-processing candidate variants from a VCF or clinical report
- Uses export (TSV) to feed downstream pipelines
- Appreciates the diagnostics panel for understanding parse decisions

---

## 4. Product Features

### 4.1 Real-Time Variant Parser

**Input:** Any text field input — the user pastes or types a variant in any format.

**Behaviour:**
- Parses to `chromosome`, `position`, `ref`, `alt`, `transcript`, `codingChange`, `proteinChange` as available
- Displays a syntax-highlighted breakdown with `HighlightedCoordinate`
- Shows the parsed fields panel
- Shows step-by-step diagnostics for the current parse

**Supported formats:**
- Genomic: HGVSg (`chr7:g.140753336A>T`), VCF (`7-140753336-A-T`), simple (`chr12:25245350C>T`), coordinate-only (`chr17:43044295`)
- Coding: `NM_000492.4:c.1521_1523delCTT`, ENST, NR_, intronic (`c.+1`), UTR (`c.*3`)
- Hybrid: `NM_000277.3:c.1222C>T(p.Arg408Trp)`
- Protein: `p.Arg408Trp`, `p.Phe508del`, `p.Arg54*`, `p.(Phe508del)`, `p.Gln1756fs`
- NC_ genomic accessions with chromosome inference
- Mitochondrial: `chrM`, `chrMT`, `NC_012920`

**Accuracy requirements:**
- Two-digit chromosomes must never be parsed as single-digit (chr12 ≠ chr1)
- Genomic regexes are anchored at `^` so a transcript accession can't partial-match a genomic token (N5)
- Transcript version differences (NM_000277.2 vs .5) resolve the same notation fields; genomic coordinates come from the live lookup pipeline (VariantValidator, GeneBe, dbNSFP, ClinVar), not a static table
- NC_ genomic accessions use `g.` notation and are classified as genomic, not coding (T3)

### 4.2 Platform Launchpad

**Input:** Parsed variant + active platform list

**Behaviour:**
- Grid of 19 platform buttons
- Button is **enabled** when the parsed variant provides all fields required by that platform
- Button is **disabled** with a tooltip when fields are missing
- On click: opens platform URL in a new tab using `window.open('url', '_blank', 'noopener,noreferrer')`

**Format requirements per platform:**
- `gnomAD`, `SpliceAI`: chrom + pos + ref + alt (VCF dash format)
- `UCSC`: chrom + pos (coordinate format, with correct end position for indels)
- `VariantValidator`: transcript + coding change (HGVSc format)
- `ClinVar`, `dbSNP`, `Mutalyzer`, `AlphaMissense`: raw input (no special requirements)
- Full per-platform table: `doc/features.md` §2.1

### 4.3 Batch Worklist Queue

**Storage:** `localStorage` key `variant_handler_sidepanel_queue`

**Item schema:** `{ id, input, gene, enrichmentSnapshot? }`

**Behaviour:**
- Items persist across browser restart
- The live lookup result (rsID, gnomAD AF, ClinVar) is saved onto the item while it is active
- Click any item to load it into the workbench
- Items removable individually

**Data integrity:**
- Shape-validated on read — malformed items dropped, not propagated
- Lookup snapshots are kept only if their shape is valid and their time is a real date

### 4.4 Search History

**Storage:** `localStorage` key `variant_handler_sidepanel_history`

**Behaviour:**
- Automatically records successful (valid) variant parses
- 600 ms debounce — partial entries not recorded
- 100 entries by default (20, 50, 200 or 500 in Settings); oldest dropped on overflow
- Fully clearable

### 4.5 Export Suite

| Format | Filename | Contents |
|--------|----------|----------|
| TSV | `variant_report.tsv` | All queue items + history with all parsed fields |
| XLS | `variant_report.xls` | Styled HTML workbook with parsed-field columns |
| PPT | `print-ready.html` | Dark-theme slide deck, one slide per item, print-to-PDF |

**Security:** All user strings escaped via `escapeHtml()` before HTML embedding.

### 4.6 Content Script Autofill

**Trigger:** User navigates to a supported clinical database while the extension is open

**Behaviour:**
1. Content script detects the domain and finds the site's primary search input
2. Injects an "Autofill Variant" button adjacent to the input (shown only when panel is open)
3. On click: reads active variant from storage, reformats for this site, injects via native value setter + `input`/`change` events (SPA-compatible)

**Supported sites:** gnomAD, UCSC, SpliceAI, AlphaMissense, NCBI (ClinVar+dbSNP), Mutalyzer, VariantValidator

**Error handling:** Non-blocking toast notifications replace `alert()` — messages never appear to originate from the host database

**Performance:** MutationObserver debounced at 150 ms, self-disconnects on success, interval fallback capped at 5 attempts

### 4.7 Themes

Three colour themes, switchable via Settings modal or header toggle:
- **Slate Dark** (default) — `slate-900` background, indigo/emerald accents
- **Slate Light** — `white` background, indigo accents
- **Emerald Dark** — `zinc-900` background, emerald accents

Preference persisted. Toggle remembers last dark theme when returning from light.

---

## 5. Technical Constraints & Design Decisions

| Constraint | Decision | Rationale |
|-----------|----------|-----------|
| Chrome Extension Manifest V3 | Required | Side Panel API is MV3-only |
| React 19 | Used for side panel UI | Component model suits the panel layout; hooks clean up state logic |
| All parsing client-side | No external API calls | Privacy (patient data), offline reliability, zero latency |
| Tailwind CSS v4 | Utility-first styling | Rapid iteration on narrow-viewport layout |
| Vite + esbuild | Build tooling | Vite for React bundle; esbuild for content/background scripts (faster, simpler) |
| `localStorage` only | No `chrome.storage.sync` | Sync has a 8 KB item limit; queue + history can exceed this |
| `https:` only URLs | Enforced by `isSafeUrl()` | Hospital networks may proxy/intercept `http:` — downgrade risk |
| No `alert()` in content script | Non-blocking toast | `alert()` in content scripts appears to originate from the host site — phishing risk |

---

## 6. Non-Goals (Out of Scope)

- **Live variant annotation API** — implemented: concurrent pipeline over GeneBe, VariantValidator, ProtVar, UCSC (gnomAD v4.1, CADD), All of Us, dbNSFP and ClinVar E-utilities (see `doc/ARCHITECTURE.md`).
- **GRCh37 support** — implemented: build selector, VariantValidator dual-assembly mapping and sequence-checked GeneBe liftover, ClinVar both-build coords, bounds validator catches mismatches
- **Multi-user / team sync** — no server backend; data is entirely local
- **FHIR / HL7 integration** — not a clinical data exchange tool
- **Firefox / Safari support** — Side Panel API is Chrome/Edge only

---

## 7. Future Roadmap

| Priority | Feature | Notes |
|----------|---------|-------|
| High | Icon assets | Add `assets/icon{16,32,48,128}.png` (manifest is ready) |
| High | Exporter unit tests | JSDOM setup required for HTML assertion |
| High | GDPR sanitised export mode | Option to strip diagnostics trace (raw input) from exported files |
| Medium | Optional portals | Add PanelApp and DECIPHER behind a Settings toggle (the unused preset data was removed in v2.8.0; Franklin ships in `INITIAL_PLATFORMS`) |
| Medium | ClinVar accession input | Accept `VCV000036974` / `RCV` accession numbers as input format |
| Low | HGVS left-normalisation | Normalise indels before URL construction |
| Low | History search/filter | Filter history panel by gene or coordinate substring |
| Low | Batch import | Accept a VCF file or pasted list of variants to populate the queue |
