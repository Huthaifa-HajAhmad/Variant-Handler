# Variant Handler — Known Limitations & Technical Scope

> A candid technical inventory of what the extension cannot currently do, why, and the engineering effort needed to address each gap. Intended for users, contributors, and stakeholders evaluating the tool for clinical or research workflows.

> **Scope note:** Variant Handler targets **rare-disease (germline) genomics** as its primary use case. It does **not** perform somatic calling or VAF-based analysis (no tumor purity/TMB/MSI; no COSMIC/cIViC integration — see Section 3) and does **not** support structural copy-number variants (see §1.1). The latest release also supports oncology lookups (Franklin/OncoKB launch buttons, trailing VAF-annotation parsing, `GENE amplification/deletion` shorthand). See the "Scope & Intended Use" section of the top-level [README](../README.md) for the supported variant-class matrix.

---

## 1. Variant Parsing

### 1.1 Structural & Copy-Number Variants — Not Supported
The parser handles **SNVs and small indels** (`del`/`ins`/`dup`/`delins`/`inv` expressed in HGVS sequence notation with explicit positions). Genomic coordinates for transcript-only inputs are resolved at runtime by the live lookup pipeline (VariantValidator, GeneBe, dbNSFP, ClinVar). It cannot parse:
- Copy-number variants (CNVs): `del(17)(p13.1)`, `MLPA-confirmed del exon 7-10`, large-scale gains/losses
- Translocations: `t(9;22)(q34;q11)`
- Cytogenetic-notation inversions/duplications (`inv(3)(q21q26.2)`, cytogenetic `dup`)
- VCF `INFO` field format or multi-allelic records (`REF=A, ALT=T,C`)

Note: sequence-level `inv` (e.g. `chr7:g.140753336_140753337inv`) **is** recognised by the parser, and resolved via the UCSC Sequence API (during live enrichment) to standard VCF-conforming alleles (original sequence vs. reverse complement) to enable gnomAD and SpliceAI launches.

**Why:** CNVs/translocations require a grammar significantly beyond regex — essentially a full HGVS parser, an ISCN cytogenetic parser, or a VCF reader. There is also no CNV-aware platform integration (no gnomAD CNV, ClinGen dosage sensitivity, or DECIPHER structural viewer).

### 1.2 RNA-Level Notation — Not Supported
HGVSr notation (`r.76a>u`) is not recognised. The parser will return `isValid: false` for any RNA-level variant descriptor.

### 1.3 Complex HGVS Expressions — Not Supported
- Allele notation: `[c.123A>T;c.456G>C]`
- Chimeric/fusion transcripts
- Uncertain positions: `c.(100_200)A>T`
- Mosaic variants with bracketed percentages

### 1.4 Non-Human Organisms — Not Supported
All chromosome inference, canonical DB, and platform URLs assume **Homo sapiens GRCh38/37**. Mouse (`mm10`), zebrafish (`danRer11`), and other model organisms are not handled.

### 1.5 No Colloquial-Shorthand Resolution (R1)
The parser is strictly notation-based. It does **not** resolve colloquial disease aliases like `delta-F508` — those require a hardcoded lookup table (the former canonical hotspot database, now removed) which was inconsistent with the parsing mission and caused a coordinate-verification bug. Gene-prefixed inputs (`PAH:c.1222C>T`) still backfill the default transcript via `GENE_TO_DEFAULT_TRANSCRIPT` (notation-based), but genomic coordinates now come from the live lookup pipeline, not a static table.

---

## 2. HGVS Normalisation

### 2.1 Normalised Coordinates Depend on Live Enrichment
Two regimes:

- **Live Enrichment ON:** for transcript (`c.`), rsID and gene inputs, the genomic coordinate (`hgvsg`) comes from **VariantValidator** (dual-assembly mapping) or **GeneBe** `/v2/convert`. These services normalise the variant against the reference genome, and their `hgvsg` replaces the parser's coordinates. Genomic inputs (HGVSg, VCF) keep the coordinates you typed; the UCSC reference check (§2.2) confirms the reference allele.

- **Live Enrichment OFF:** `normaliseAlleles()` performs only VCF-style prefix/suffix **trimming**. Without the reference genome (which a browser extension can't bundle at hundreds of MB), alleles are not guaranteed left-aligned. `chr7:g.117559591TT>-` and `chr7:g.117559590CTT>C` may produce different query keys even when they describe the same event. For normalised coordinates, enable Live Enrichment.

### 2.1a Copied and OncoKB HGVS Is Not 3′-Shifted Offline
When the extension writes HGVS itself (the Workbench copy value when no enrichment result is available, and OncoKB links), `toHgvsGenomic()` turns VCF-style alleles into valid HGVS: `del`, `ins`, `dup` and `delins` with the right position ranges. It does **not** apply the HGVS 3′ rule, which moves a deletion or duplication inside a repeat to its right-most position, because that needs the reference sequence around the variant. A deletion in a repeat can therefore be written at a different (still correct) position than the one ClinVar uses. With Live Enrichment ON, the copy value uses the enrichment result instead.

### 2.2 Reference Allele Validation Requires Live Enrichment
- **Live Enrichment ON:** The extension now dynamically queries the UCSC Sequence API to validate that the user-supplied reference allele (`ref`) matches the reference genome at the given position (for both SNVs and structural variants). If a mismatch is detected, a warning banner is displayed in the Workbench.
- **Live Enrichment OFF:** Reference alleles are not validated against the genome assembly. Incorrect ref alleles may produce plausible-looking but wrong URLs silently.

---

## 3. Live Enrichment

### 3.1 Sources & Failure Modes
Each lookup first resolves coordinates, then queries these sources together and merges the results (see `doc/ARCHITECTURE.md`):
1. **VariantValidator** — RefSeq transcript validation, MANE Select mapping, and coordinates on both GRCh38 and GRCh37.
2. **GeneBe** — transcript mapping, gnomAD v4.1 genome/exome frequencies, REVEL, AlphaMissense, BayesDel, SpliceAI, ACMG criteria, and point liftover. Anonymous use is rate-limited; personal GeneBe credentials in Settings raise the limit.
3. **ProtVar** — UniProt isoform and amino-acid context.
4. **UCSC Genome Browser API** — reference allele check, gnomAD v4.1 exome/genome frequencies (GRCh38 SNVs only), and CADD v1.7.
5. **All of Us** — CDR v8 frequencies on GRCh38; dbNSFP's 250K frequencies on GRCh37.
6. **dbNSFP v5.4c** — predictor scores and coordinate fallback; can be set to Auto, Quota Saver, a custom server, or Off.
7. **ClinVar E-utilities** — current significance, review status, VCV ID and rsID. NCBI allows 3 requests per second without a key (10 with one).

Every source can fail on its own. A failed source shows **"Unavailable"** rather than "Not found", so an outage is never mistaken for a rare variant, and results with failed sources are not cached as complete. Rate-limited (HTTP 429) calls back off per host and retry.

### 3.2 Batch Queue — No Bulk Enrichment
Enrichment fires only for the **currently active variant**. Variants sitting in the batch queue are not pre-enriched in the background. Switching between queue items triggers individual lookups (300 ms debounce, so fast clicking does not start a lookup per click). (R3 mitigates export staleness by snapshotting enrichment onto each queue item when it was active.)

### 3.3 gnomAD Allele Frequency — Totals Only
gnomAD v4.1 exome and genome frequencies come from GeneBe and from UCSC's gnomAD tracks. The UCSC path skips indels on purpose: its tracks use padded VCF alleles that cannot be matched reliably without the reference sequence. The extension does **not** show:
- Population-stratified frequencies (AFR, EUR, ASJ, etc.)
- Hemizygous counts for chrX/chrY variants
- Filtering allele frequency (FAF) or popmax

### 3.4 ClinVar Currency
ClinVar significance/review come **directly** from NCBI E-utilities, which reflects live ClinVar. GeneBe's ClinVar copy is used only when the direct query finds nothing, and is labelled "ClinVar via GeneBe". Always verify significance against [NCBI ClinVar](https://www.ncbi.nlm.nih.gov/clinvar/) directly for clinical decisions, as ClinVar itself is a living database.

### 3.5 Cache Refresh
Enrichment results are cached for **24 hours**. The cache now lives in **`chrome.storage.session`** (R4) — in-memory, cleared when the browser closes — rather than `localStorage`. A "Force refresh live annotations" button (the circular arrow in the Variant Details header) bypasses the cache for the active variant. Settings → Data Retention & Privacy offers a "Clear all stored data" action that also clears the cache.

> **Somatic calling is out of scope** — see the README "Scope & Intended Use" section. ClinVar and the frequency sources are germline-oriented; there is no COSMIC or cIViC integration. The latest release makes OncoKB and Franklin available as **launch targets** (therapeutic-actionability lookups), a trailing `(VAF 32%)` annotation is parsed for display only, and `GENE amplification/deletion` resolves to a copy-number keyword — none of which performs somatic calling or VAF-based interpretation. (The former §3.6 "Somatic Variants — Poor Coverage" is superseded by the scope statement.)

---

## 4. Genome Build Handling

### 4.1 Build Mismatch Detection & Warning
`detectGenomeBuild()` performs case-insensitive substring matching for `GRCh38`/`GRCh37`/`hg38`/`hg19` which is heuristic. However, the extension now actively validates and detects build mismatches during live lookup:
- **Alternative Build Sequence Cross-check:** When reference allele validation queries the UCSC Sequence API, if a reference base mismatch is detected on the selected build, the extension queries the alternative genome build at the same position. If the base matches on the alternative build, the Workbench displays a targeted warning suggesting a build switch.
- **Bounds Validator:** When enrichment is OFF, the chromosome-length bounds validator warns the user in the Launchpad if a position exceeds the selected build's chromosome maximum.


### 4.2 Liftover — Available During Enrichment Only
GRCh38→GRCh37 coordinate conversion **does** run during enrichment: VariantValidator's dual-assembly mapping first, then GeneBe point liftover checked against the UCSC hg19 sequence (`src/lib/enrichment/pipeline/liftover.ts`). So when Live Enrichment is ON and the user has GRCh37 selected, a GRCh38 input is lifted over before platform URLs are built. **The gap is offline:** when enrichment is OFF (or fails), there is no liftover, and a GRCh37 coordinate with the wrong selector (or vice-versa) will point to the wrong position. The R5 bounds validator catches the most common case (a position beyond the selected build's chromosome max) but cannot catch same-range wrong-build errors.

### 4.3 Platform URLs Not Validated Post-Construction
The extension builds platform URLs and opens them — it does not verify that the destination page actually found the variant. A wrong build produces a working URL that returns no results, which may be mistaken for a "not found in database" result.

---



## 5. Browser & Platform

### 5.1 Chromium-Only
The extension uses **Manifest V3** and the Chrome Side Panel API (`chrome.sidePanel`). It is **not compatible with**:
- Firefox (uses MV2 and does not implement the Side Panel API)
- Safari (Web Extensions — different API surface)
- Any mobile browser

### 5.2 No Offline Mode for Enrichment
Without network access, enrichment falls back to cached results only. If no cached result exists for a given variant, the Live Annotation panel will show an error or remain empty. The local parser and URL builder work fully offline.

---

## 6. History & Queue

### 6.1 History Capacity — Configurable (R6)
`useHistory.ts` stores the most recent searches, capped at a **configurable** limit (default **100**, selectable in Settings → Data Retention & Privacy: 20 / 50 / 100 / 200 / 500). Older entries are evicted silently. Each entry is ~50–100 bytes, so 500 entries ≈ 50 KB — well under the localStorage quota; the cap is a UX/clutter choice, not a storage constraint. There is no "load more" or full persistent history.

### 6.2 No File Import
There is no way to import a list of variants from a VCF, TSV, or Excel file into the batch queue. Variants must be entered one at a time via the input field.

### 6.3 No Drag-to-Reorder Queue
Queue items cannot be reordered after being added. The order is fixed by insertion time.

### 6.4 No Undo for Deletions
Removing a variant from the queue or history is immediate and irreversible within the session.

### 6.5 Input Length Hard-Capped at 500 Characters
The `maxLength={500}` attribute on the input field rejects longer strings, which may truncate some extended HGVS notations (e.g., long multi-exon indel descriptions).

---

## 7. Export

### 7.1 No VCF Export
The three export formats (TSV, Excel, PPTX) are report-oriented. There is no export to standards-compliant VCF 4.2/4.3 format, which limits interoperability with variant calling pipelines and LIMS systems.

### 7.2 No PDF Export
Clinical reports are often required in PDF. The PPTX export provides slide-based output, but there is no direct PDF generation.

### 7.3 Enrichment Snapshot Included in Exports (R3)
TSV and Excel exports now include an **enrichment snapshot** per queue item: dbSNP rsID, gnomAD AF, ClinVar significance, ClinVar review, and a snapshot timestamp. The snapshot is captured when each variant was active (not re-fetched at export time), so the exported enrichment data is a point-in-time view and may lag the upstream source — a staleness caveat is printed in the export header. The PPT slide deck shows the same snapshot on each variant's slide.

---

## 8. Privacy

### 8.1 Variant Data Leaves the Browser — Two Distinct Channels (Q9)
There are two separate ways variant data is transmitted, and they differ in *when* and *how much* leaks:

- **Enrichment (per keystroke, default ON):** with Live Lookup enabled, every valid variant string is transmitted to the seven lookup sources in §3.1 (GeneBe, VariantValidator, EMBL-EBI ProtVar, UCSC, All of Us, dbNSFP or your own dbNSFP server, and NCBI E-utilities). This happens as you type (300 ms debounce) — **before** you ever click a platform. For **unpublished research variants**, **proprietary clinical data**, or variants from **identifiable patients**, disable Live Lookup in Settings before analysis.

- **Platform launches (per click, inherent to the tool's purpose):** navigating to any Launchpad database — ClinVar, gnomAD, UCSC, SpliceAI, VariantValidator, Franklin (Genoox), OncoKB, VarSome Clinical, VarChat, GeneBe, InterVar, dbSNP, Mutalyzer, or AlphaMissense — inherently sends the variant in the URL (e.g. `gnomad.broadinstitute.org/variant/7-117559590-ATCT-A`). This is unavoidable — it is how those databases accept a query — and happens only when you actively click a Launchpad or Autofill button. The extension does not add extra telemetry on top. Parsed VAF annotations stay local (they are displayed, never transmitted).

### 8.2 Data At Rest & Retention (R4)
- **Enrichment cache** (variant strings + annotations) lives in **`chrome.storage.session`** — in-memory, cleared when the browser closes. This is the most sensitive persisted data, so it no longer survives a browser restart.
- **Queue & history** (the user's workflow data) live in `localStorage` and persist across restarts; they are controlled by the "Clear data on close" toggle and "Clear all stored data" action in Settings. Both actions also forget the saved active variant (`chrome.storage.local`) and the enrichment cache. "Clear data on close" runs when the side panel page is hidden or closed (`pagehide`).
- **No encryption at rest.** A user-passphrase encryption scheme was considered and rejected: without a user identity in the extension, a hardcoded key is security theater (recoverable from the bundled code), and a prompted passphrase adds UX friction (lost passphrase = lost queue). The real protections are (a) Chrome extension storage is **origin-scoped** (`chrome-extension://<id>`) — unrelated sites and other extensions cannot read it; (b) the session-scoped cache reduces persisted-sensitive-data exposure; (c) the clear-on-close toggle. The physical-device-access threat remains (anyone with the machine can read localStorage); for that, rely on OS-level disk encryption, not the extension.


---

## Summary Table

| Area | Limitation | Severity |
|---|---|---|
| Scope | Germline-first; no somatic calling / VAF interpretation / TMB or MSI (OncoKB & Franklin lookups and VAF display are supported in the latest release) | High (by use case) |
| Parser | No cytogenetic/structural CNVs, translocations, RNA-level notation, or multi-allelic notation (copy-number shorthand is limited to the curated gene set) | High |
| Normalisation | Provider-normalised coordinates only when Live Enrichment ON; trim-only when OFF | Medium |
| Enrichment | Seven concurrent sources; each can fail independently; GeneBe and NCBI rate limits | Medium |
| Build detection | Heuristic matching; liftover during enrichment; bounds validator when OFF; alternative-build sequence mismatch validator | Medium |
| Browser | Chromium-only (MV3 Side Panel API) | High |
| Queue | No file import; no drag-reorder; history cap configurable (default 100) | Low–Medium |
| Export | No VCF, no PDF; enrichment snapshot included (point-in-time, may lag) | Medium |
| Privacy | Enrichment leaks per-keystroke; launches leak per-click (inherent); session-scoped cache; no at-rest encryption | High (by context) |
