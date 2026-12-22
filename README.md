<div align="center">

# 🧬 Variant Handler

![Variant Handler Banner](assets/github_showcase_banner.png)

**A stateful Chrome sidebar extension for clinical genomic coordinate parsing, and cross-portal navigation.**

[![CI](https://github.com/Huthaifa-HajAhmad/Variant-Handler/actions/workflows/ci.yml/badge.svg)](https://github.com/Huthaifa-HajAhmad/Variant-Handler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61dafb?logo=react&logoColor=black)](https://react.dev/)
[![Manifest V3](https://img.shields.io/badge/Chrome_Extension-MV3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![Tests](https://img.shields.io/badge/Tests-515%20passing-10b981)](./src/__tests__/parser.test.ts)

</div>

> [!IMPORTANT]
> **Research & Academic Use Disclaimer:**
> Variant Handler is developed for research, educational, and workflow efficiency purposes. It is **not certified as a clinical diagnostic device** and must **not be used as the sole basis for clinical diagnosis or treatment decisions**. All coordinates, transcript alignments, and annotations should be independently validated against authoritative primary databases (e.g., NCBI ClinVar, Ensembl VEP, gnomAD). For full technical caveats, see [`doc/LIMITATIONS.md`](./doc/LIMITATIONS.md).

---

## What It Is

Variant Handler is a Chrome extension that lives in the browser's side panel. It solves a real workflow problem in clinical genomics: scientists cross-reference patient variants across multiple web databases (gnomAD, ClinVar, UCSC, SpliceAI, VariantValidator, and others), each of which demands a different coordinate format — VCF dash notation, HGVSg, HGVSc, or raw coordinates. Copying and reformatting between tabs is error-prone and time-consuming.

Variant Handler acts as a **persistent, format-aware clipboard** that travels across all those tabs. Paste a variant once in any format; the extension parses it, resolves coordinates, and autofills the correct format into whichever database you open next.

---

## Scope & Intended Use

**Variant Handler is designed for rare-disease (germline) genomics workflows.** The parser and enrichment layer are oriented toward constitutional variants reported in HGVS nomenclature. The latest release also supports **oncology lookups** — Franklin and OncoKB launch buttons, VAF report-annotation parsing, and `GENE amplification/deletion` shorthand — without performing somatic calling or VAF-based analysis.

### ✅ Supported Variant Classes

* **SNVs (Single Nucleotide Variants):** Primary use case — HGVSg, VCF dash, simple `chr:posREF>ALT`, HGVSc, and HGVSp all parse and launch to every target platform.
* **Small Indels (≤ a few kb):** Full support for HGVS `del`, `ins`, `dup`, `delins`, and `inv` at sequence level. Lacking sequence details (e.g., range deletions or duplications) are automatically resolved via the UCSC Sequence API at runtime to construct standard VCF alleles and enable target portal launching.

> [!NOTE]
> **Out of Scope / Unsupported Classes:**
> Cytogenetic CNVs (e.g., `del(17)(p13.1)`), large structural variants, chromosomal translocations/fusions, RNA-level changes (`r.76a>u`), and multi-allelic/complex genotypes are not supported by the parser or portal launchers.
> Somatic **calling** and VAF-based workflows (tumor purity, TMB/MSI) remain out of scope; OncoKB/Franklin are supported as therapeutic-actionability **lookups**, and a trailing `(VAF 32%)` report annotation is parsed for display only.

---

## Feature Overview

### 🔬 Real-Time Genomic Parser
Accepts any variant notation and extracts structured fields (chromosome, position, ref, alt, transcript, coding change, protein change) client-side. Optional live lookups backfill missing annotations from public APIs.

**Supported input formats:**

| Format | Example |
|--------|---------|
| HGVSg (with/without `chr` prefix) | `chr7:g.140753336A>T`, `7:g.140753336A>T` |
| VCF dash/colon | `7-140753336-A-T`, `12:25245350:C:T` |
| Franklin label (chrom-pos + change) | `chr6-32038297 C>T` |
| Hybrid VCF/HGVSg combinators | `Chr2(GRCh38):g.10675808-C-T` |
| Simple coordinate+change | `chr12:25245350C>T` |
| Coordinate-only | `chr17:43044295` |
| HGVSc transcript:coding (coordinates resolved by live lookup) | `NM_022482.5:c.865G>T`, `NM_000492.4:c.1521_1523delCTT` |
| ENST coding | `ENST00000288602:c.1799T>A` |
| Hybrid (coding + protein) | `NM_000277.3:c.1222C>T(p.Arg408Trp)` |
| HGVSp protein | `p.Arg408Trp`, `p.Phe508del`, `p.Gln1756fs`, `p.Arg54*`, `p.(Phe508del)` |
| NC_ genomic accession | `NC_000007.14:c.117559590A>G` → infers chr7 |
| Mitochondrial | `NC_012920.1:c.1555A>G` → infers chrMT |

### 🌐 Live Coordinate & Sequence Resolution (Layered Enrichment)
Genomic coordinates, population frequencies, and functional scores are resolved concurrently at runtime directly from your browser:
1. **GeneBe** (`/v1/variant`, `/v2/convert`, `/v2/liftover`) — MANE/canonical transcript mapping, gnomAD, REVEL, AlphaMissense, BayesDel, SpliceAI, ACMG criteria, and GRCh38↔GRCh37 liftover (optional per-user personal API key in Settings)
2. **VariantValidator** — authoritative RefSeq transcript validation (`NM_`/`NR_`), MANE Select mapping, and protein consequences on both GRCh38 and GRCh37
3. **EMBL-EBI ProtVar** — canonical UniProt isoform accession and amino-acid context mapping
4. **dbNSFP v5.4c (`query.dbnsfp.org`)** — Cloudflare CDN-cached `/data/variant` permalinks on GRCh38 + dynamic `/api/query` for GRCh37/rsID/`GENE:p.`, with per-user **Auto (CDN)**, **Quota Saver**, **Custom Server URL + Bearer Key**, or **Off** modes
5. **All of Us Research Program** — CDR v8 allele frequencies, counts, and allele numbers (`public.api.researchallofus.org` on GRCh38; dbNSFP 250K lifted frequencies on GRCh37)
6. **UCSC Genome Browser API** — reference allele validation, structural indel anchoring, gnomAD v4.1 exomes/genomes, and CADD v1.7 PHRED scores (GRCh38 & GRCh37)
7. **ClinVar E-utilities direct** — real-time ClinVar significance, review status, VCV ID, and dbSNP rsID (optional per-user NCBI API key for 10 req/s)

Disable Live Lookup in Settings for sensitive/unpublished variants — parsing and URL-building work fully offline.

### 🚀 Platform Launchpad
One-click launch to 19 partner databases with automatic format translation:

| Database | Format Used |
|----------|-------------|
| gnomAD Browser | `chrom-pos-ref-alt` (VCF dash) |
| UCSC Genome Browser | `chrN:start-end` (correct range for indels) |
| SpliceAI Lookup | `chrN-pos-ref-alt` |
| AlphaMissense | Raw input (custom search) |
| ClinVar (NCBI) | Direct `/clinvar/variation/<UID>`, RefSeq `NC_:g.` / `NM_:c.`, rsID, or `GENE[gene]` |
| dbSNP (NCBI) | `rsID`, `chrom[CHR] AND pos[CPOS\|CPOS_GRCH37]`, HGVS, or `GENE[gene]` |
| Mutalyzer | Raw input (HGVS checker) |
| VariantValidator | HGVSc `transcript:c.change` |
| Franklin (Genoox) | `chrN-pos-ref-alt?hg=38\|19`, or gene page |
| OncoKB | HGVSg coordinates (`refGenome`), `gene/alteration`, `gene/Amplification`, or gene page |
| VarSome Clinical | `chrN-pos-ref-alt`, `GENE:PROTEIN`, HGVS c., rsID, or gene |
| VarChat | `search?text=` with HGVSc, gene + protein, or gene |
| GeneBe | `chrom-pos-ref-alt` / HGVS / `GENE:p.Alteration`, or gene page |
| InterVar | ACMG form (Autofill populates chr/pos/ref/alt) |
| Open Targets | Variant search (`q=` variant ID or gene) |
| MobiDetails | Gene variant list (`/vars/GENE`) |
| All of Us | CDR v8 `chrom-pos-ref-alt`, rsID, or gene |
| ProtVar | EMBL-EBI genomic/protein query (`chrom-pos-ref-alt`) |
| dbNSFP | `query.dbnsfp.org/variant/chrom-pos-ref-alt` (v5.4c permalink) |

Buttons are disabled with a descriptive tooltip when the active variant is missing required fields for that platform (e.g., VariantValidator requires a transcript accession).

### 📋 Batch Worklist Queue
- Persistent queue stored in `localStorage`; survives browser restart
- Paste many variants at once; each is parsed and validated on entry
- Live lookup results are saved with each queued variant, so exports include them
- Click any queued variant to load it instantly into the workbench

### 📜 Search History
- Automatically records validated variant searches with 600 ms debounce
- Only records inputs that parse successfully (no partial-entry noise)
- Capped at a configurable limit (default 100, selectable in Settings); individual entries can be cleared
- Persisted to `localStorage`

### 📤 Export Suite
Three export formats, all generated client-side:

| Format | Contents | Use Case |
|--------|----------|----------|
| **TSV** | Queue + history with all parsed fields (chr, pos, ref, alt, transcript, c., p.) | Import into Excel, R, Python |
| **XLS** | Styled HTML-based Excel workbook with color-coded significance badges | Clinical reporting |
| **Presentation** | Dark-theme HTML slide deck, one slide per variant, print-to-PDF ready | Case discussion, MDT meetings |

### 💉 Active Tab Autofill
The Workbench's **Active Tab Automation** card works on the browser tab you have open:
1. **Autofill Variant / Autofill Gene** — the side panel formats the active variant for that site and sends it to the page; the content script fills the site's search box and fires `input`/`change` events so single-page apps notice the new value.
2. **Find in page** — highlights the variant (protein change, with fallbacks) inside the page's results tables.
3. **ClinVar filter reset** — when the Launchpad opens ClinVar, stale search filters are cleared before the search runs. The page only does this for navigations the extension itself started.

Supported sites: gnomAD, UCSC, SpliceAI, AlphaMissense, NCBI (ClinVar/dbSNP), Mutalyzer, VariantValidator, Franklin (Genoox), OncoKB, VarSome Clinical, VarChat, GeneBe, InterVar (fills the ACMG form fields), Open Targets, MobiDetails, All of Us, ProtVar, and dbNSFP.

---

## Getting Started

### Prerequisites
- Node.js 20.12+ (CI tests Node 20 and 22)
- Google Chrome (or another Chromium browser with the Side Panel API)

### Development Setup

```bash
# 1. Clone and install
git clone https://github.com/Huthaifa-HajAhmad/Variant-Handler.git
cd Variant-Handler
npm install

# 2. Run the side panel UI in dev mode (for rapid UI iteration)
npm run dev
# Open http://localhost:3000 in the browser

# 3. Build the full extension (side panel + content script + background worker)
npm run build

# 4. Load in Chrome
# → Open chrome://extensions
# → Enable "Developer mode" (top-right toggle)
# → Click "Load unpacked" → select the dist/ folder
```

### npm Scripts

| Script | What it does |
|--------|--------------|
| `npm run dev` | Vite dev server for the side panel UI (no Chrome APIs) |
| `npm run build` | Builds the side panel, content script and background worker into `dist/` |
| `npm run lint` | Type-checks the whole project (`tsc --noEmit`, strict mode) |
| `npm test` | Runs the Vitest unit tests once (`npm run test:watch` to re-run on save) |
| `npm run test:e2e` | Runs the Playwright end-to-end tests against the built extension |
| `npm run bench` | Parser and URL-builder micro-benchmarks |
| `npm run clean` | Deletes `dist/` (works on Windows, macOS and Linux) |
| `npm run package` | Builds, then zips `dist/` into `release/variant-handler-v<version>.zip` |

### Releasing

1. Bump the version in `package.json`, `public/manifest.json` and `src/lib/version.ts` (a unit test checks they match), and add a `CHANGELOG.md` entry.
2. Run `npm run package`.
3. Attach the zip to a GitHub Release. Zips are build output: `.gitignore` keeps them out of git, and every published version is on the [Releases page](https://github.com/Huthaifa-HajAhmad/Variant-Handler/releases).

---

## Project Structure

```
variant-handler/
├── public/manifest.json         # Chrome MV3 manifest (permissions, CSP, content scripts)
├── src/
│   ├── background/              # Service worker: side panel behaviour, allow-listed fetch
│   │                            #   proxy, pending-navigation checks, payload trimming
│   ├── content/                 # Content script: autofill, find-in-page highlight,
│   │                            #   ClinVar and InterVar form helpers
│   ├── sidepanel/
│   │   ├── index.tsx            # Root view: wires hooks to the four tabs
│   │   ├── LaunchpadTab.tsx     # Launchpad tab (lazy-loads PlatformLaunchpad)
│   │   ├── SecondaryTabs.tsx    # Worklist and Export tabs (code-split)
│   │   └── hooks/               # Alerts, preferences, platform links, storage sync,
│   │                            #   active-tab messaging, copy feedback
│   ├── components/              # Workbench, Launchpad, Worklist, Export, Settings,
│   │   └── workbench/           #   header, nav bar; Workbench cards
│   ├── hooks/                   # Worklist, history, theme, shortcuts, live enrichment
│   ├── lib/
│   │   ├── parser.ts            # parseVariant() entry point
│   │   ├── parsers/             # Notation-specific parsers and HGVS formatters
│   │   ├── platforms.ts         # INITIAL_PLATFORMS (19 portals) + missing-data checks
│   │   ├── urlBuilders.ts       # Per-platform URL builders + autofill formatting
│   │   ├── enrichment/          # Cache, provider settings, response parsers,
│   │   │   └── pipeline/        #   and the live lookup pipeline (one file per step)
│   │   ├── genebe.ts, variantValidator.ts, protvar.ts, dbnsfp.ts,
│   │   │   allOfUs.ts, ucscGnomad.ts, clinvarDirect.ts   # Provider clients
│   │   ├── geneSymbols.ts       # Transcript → gene symbol table
│   │   ├── storageKeys.ts       # Every storage key + migration from old key names
│   │   └── themes.ts, types.ts, version.ts
│   ├── utils/                   # Exporters, sanitising, host matching, build bounds
│   └── __tests__/               # Vitest unit and component tests
├── e2e/                         # Playwright end-to-end tests + fixture pages
├── scripts/                     # bench.ts, package.ts + zipWriter.ts (release zip)
├── doc/                         # ARCHITECTURE, features, LIMITATIONS, PRD
├── assets/                      # README banner (HTML source + PNG) and screenshot
└── release/                     # Release notes (zips are git-ignored)
```

---

## Architecture

### Parsing Pipeline

Every variant string passes through a 4-stage pipeline inside [`parseVariant()`](./src/lib/parser.ts):

```
Raw input string
      │
      ▼
Stage 1: Genomic regex battery (HGVSg / VCF / coordinate-only)
      │ ─── if match ──► extract chrom, pos, ref, alt
      │
Stage 2: HGVSc regex (transcript:c.change)
      │ ─── if match ──► extract transcript, codingChange [+ protein if hybrid]
      │                  infer chrom from NC_ accession if present
      │
Stage 3: HGVSp regex (protein-only or transcript:protein)
      │ ─── if match ──► extract proteinChange [+ transcript]
      │
Stage 4: Gene-symbol backfill (GENE_TO_DEFAULT_TRANSCRIPT)
          ─── gene-prefixed inputs (PAH:c.1222C>T) get a default transcript
          ─── genomic coordinates for transcript-only inputs are resolved
              at runtime by the live lookup pipeline (VariantValidator,
              GeneBe, dbNSFP, ClinVar), not by a static table
```

The result is a `ParsedVariant` object with full diagnostics log.

### URL Building

[`buildPlatformUrl()`](./src/lib/urlBuilders.ts) translates a `ParsedVariant` into a platform-specific URL. Most platforms have a dedicated builder; the rest fill named placeholders in their `urlTemplate`:

| Placeholder | Value |
|-------------|-------|
| `{{chrom}}` | Chromosome (percent-encoded) |
| `{{pos}}` | Start position |
| `{{endPos}}` | End position (= start + max(ref,alt).length − 1 for indels) |
| `{{ref}}` / `{{alt}}` | Alleles (percent-encoded) |
| `{{dashFormat}}` | `chrom-pos-ref-alt` |
| `{{variant}}` / `{{raw}}` | Formatted / raw input (percent-encoded) |
| `{{c}}` | Full HGVSc string |
| `{{g}}` | Full HGVSg string |
| `{{gene}}`, `{{db}}`, `{{hg}}`, `{{assembly}}`, `{{dataset}}` | Gene symbol and build-specific names (e.g. `hg38`, `GRCh38`, gnomAD dataset) |

[`getMissingDataReason()`](./src/lib/platforms.ts) validates format requirements per platform before building, returning a human-readable message if data is insufficient.

### Extension Messaging

```
Side Panel (index.tsx)
    │  chrome.tabs.sendMessage({ type: 'AUTOFILL_VARIANT', value, genomeBuild })
    │  (also AUTOFILL_GENE and FIND_VARIANT)
    │
    ▼
Content Script (content/index.ts)
    │  chrome.runtime.onMessage.addListener(...)
    │  replies with success/failure; sends AUTOFILL_PROGRESS updates
    │
    ▼
Host Page Input Field
    (native value setter + input/change events for SPA compatibility)
```

### Stored Data

All storage keys live in [`src/lib/storageKeys.ts`](./src/lib/storageKeys.ts) and start with `variant_handler_`. Preferences, the worklist and history use `localStorage`; the last active variant uses `chrome.storage.local`; the live lookup cache uses `chrome.storage.session`, which Chrome clears when the browser closes. Values saved by older versions under `variantstream_*` names are moved automatically on first start. See [`doc/ARCHITECTURE.md`](./doc/ARCHITECTURE.md#stored-data) for the full table.

---

## Keyboard Shortcuts

All panel shortcuts use `Alt` + key and are disabled when a text field has focus.
System-wide shortcuts can also be customized directly in Chrome's extension shortcut settings (`chrome://extensions/shortcuts`).

| Shortcut | Scope | Action |
|:---|:---|:---|
| **`Alt + V`** | Global (any tab) | Open / Toggle the Variant Handler Side Panel |
| **`Alt + F`** / **`Alt + N`** | Sidepanel | Focus Variant Search Input |
| **`Alt + 1`** | Sidepanel | Jump to **Workbench** tab |
| **`Alt + 2`** | Sidepanel | Jump to **Launchpad** tab |
| **`Alt + 3`** | Sidepanel | Jump to **Worklist** tab |
| **`Alt + 4`** | Sidepanel | Jump to **Export** tab |
| **`Alt + S`** | Sidepanel | Toggle Settings modal |
| **`Esc`** | Sidepanel | Close open modals and dialogs |

---

## Security Model

| Concern | Mitigation |
|---------|-----------|
| XSS in HTML exports | All user strings pass through `escapeHtml()` before embedding in XLS/PPT |
| URL injection | `isSafeUrl()` enforces `https:` and rejects embedded credentials; launch URLs must also stay on their platform's own host; all URL params are `encodeURIComponent`-encoded |
| `javascript:` URIs | `isSafeUrl()` rejects non-https schemes; `window.open` uses `noopener,noreferrer` |
| Phishing via alert() | Content script uses non-blocking toast notifications instead of `alert()` |
| Malformed localStorage | `parseBatchItem()` validates each item shape on read |
| Third-party favicon/telemetry leak | Platform buttons use local first-letter colored circles — no external favicon or analytics requests |
| Cross-build coordinate mismatch | Chromosome-length bounds validator warns when a position exceeds the selected build's max; VariantValidator dual-assembly mapping and UCSC hg19 sequence-verified point liftover resolve GRCh37 coordinates |
| Reference allele mismatch | Live enrichment queries UCSC Sequence API to validate ref alleles; warning banners alert users of mismatches or multi-allelic rsID disambiguation |
| Sensitive genomic data at rest | Enrichment cache in `chrome.storage.session` (cleared on browser close); queue/history behind "Clear data on close" toggle + "Clear all stored data" action; API credentials stay strictly in side-panel `localStorage` |
| CSP & Custom dbNSFP Isolation | Manifest sets `script-src 'self'; object-src 'none'; connect-src https:;` (wildcard HTTPS is required by MV3 static CSP to permit user-configured self-hosted dbNSFP HTTPS endpoints). Built-in providers route through the background worker with an explicit 7-host allowlist and credential isolation (`Authorization` stripped for non-GeneBe hosts); custom dbNSFP mode enforces `isValidCustomDbnsfpUrl()` (HTTPS only, no userinfo/query/fragment/private IPs), `redirect: 'error'`, `credentials: 'omit'`, 20s timeouts, and fails closed without falling back to `query.dbnsfp.org`. |

---

## Permissions

The extension requests the minimum required permissions:

| Permission | Reason |
|------------|--------|
| `sidePanel` | Open the side panel via toolbar click |
| `storage` | Restore the last active variant (`chrome.storage.local`) and cache live lookups for the browser session (`chrome.storage.session`) |
| `clipboardRead` / `clipboardWrite` | Paste variants into the panel and copy formatted values |
| Host permissions (22 domains) | Fetch annotations in the background worker and run the autofill script on the 19 supported portals |

All coordinate parsing is performed locally. When Live Lookup is enabled in Settings, requests go directly from your browser session to GeneBe, VariantValidator, EMBL-EBI ProtVar, dbNSFP v5.4c (or your self-hosted dbNSFP instance), All of Us, UCSC Genome Browser, and NCBI ClinVar over HTTPS.

---

## Themes

Three built-in color themes, switchable from the Settings modal or with the sun/moon toggle in the header:

| Theme | Appearance |
|-------|-----------|
| **Slate Dark** (default) | Deep slate background, indigo accents |
| **Slate Light** | Clean white background, indigo accents |
| **Emerald Dark** | Zinc background, emerald accents |

Theme preference is saved to `localStorage` and restored on next open.

---

## Development Notes

### Adding a New Platform

1. Add an entry to `INITIAL_PLATFORMS` in [`src/lib/platforms.ts`](./src/lib/platforms.ts).
2. Set `requiredFormat` to one of: `'dash' | 'hgvs_g' | 'hgvs_c' | 'coordinate' | 'custom'`.
3. If the platform requires custom URL generation logic (e.g., gnomAD or ClinVar), implement a `PlatformUrlBuilder` in [`src/lib/urlBuilders.ts`](./src/lib/urlBuilders.ts) and register it in the `builders` Map. Otherwise, URL generation will fall back to replacing template placeholders specified in `urlTemplate`.
4. Add the domain to `host_permissions` and `content_scripts.matches` in [`public/manifest.json`](./public/manifest.json).
5. Add a domain-specific input selector to `findSearchInput()` in [`src/content/index.ts`](./src/content/index.ts) if the generic heuristic doesn't find the right field.

### Coordinate Resolution (no static hotspot table)

The canonical hotspot database was removed (R1) — the parser is strictly notation-based. Genomic coordinates for transcript-only or rsID inputs are resolved at runtime by the enrichment layer ([`src/lib/enrichment/pipeline/`](./src/lib/enrichment/pipeline/)), combining VariantValidator dual-assembly mapping, GeneBe `/v2/convert` + sequence-verified point liftover, dbNSFP v5.4c, All of Us, UCSC CADD v1.7, ProtVar, and ClinVar E-utilities (`src/lib/clinvarDirect.ts`).

### Adding a Gene Symbol

Add the `accession → symbol` mapping to `TRANSCRIPT_TO_GENE` in [`src/lib/geneSymbols.ts`](./src/lib/geneSymbols.ts).

### Adding a Stored Setting

Add the key to `STORAGE_KEYS` in [`src/lib/storageKeys.ts`](./src/lib/storageKeys.ts) and read it from there; never write a key string inline. Settings the user can clear must also be removed by `clearAllSavedData()` in [`src/sidepanel/hooks/useSidepanelPreferences.ts`](./src/sidepanel/hooks/useSidepanelPreferences.ts).

### README Banner

`assets/github_showcase_banner.png` is a screenshot of [`assets/variant-handler-banner-light.html`](./assets/variant-handler-banner-light.html). Edit the HTML, then capture it again to update the PNG.

---

## Supported Browsers

| Browser | Status |
|---------|--------|
| Google Chrome 114+ | ✅ Full support (Manifest V3 + Side Panel API) |
| Microsoft Edge 114+ | ✅ Compatible (Chromium-based, same APIs) |
| Firefox | ❌ No Side Panel API support in MV3 |
| Safari | ❌ No Side Panel API support |

---

## AI-Assisted Development

This project was developed with AI assistance and is checked by 500+ unit tests, 11 Playwright end-to-end tests, and strict TypeScript. Agents working in this repository should read [`AGENTS.md`](./AGENTS.md) first.

---

## Contributing & Governance

We welcome community contributions! Please review our project documentation to get started:
- 📖 [Contributing Guide](./CONTRIBUTING.md) — Local setup, testing instructions, and pull request guidelines.
- 🤝 [Code of Conduct](./CODE_OF_CONDUCT.md) — Community standards and enforcement guidelines.
- 🔒 [Security Policy](./.github/SECURITY.md) — Responsible vulnerability disclosure procedures.
- 🗺️ [Project Roadmap](./ROADMAP.md) — Near-term feature plans and out-of-scope boundaries.
- 📋 [Technical Scope & Limitations](./doc/LIMITATIONS.md) — Detailed engineering constraints and genomic specifications.

---

## License

This project is licensed under the **MIT License** — see the [`LICENSE`](./LICENSE) file for details.

