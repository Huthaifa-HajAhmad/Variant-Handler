## 🧬 What's New in v2.5.1

### 1. 🧬 Minus-Strand Ensembl VEP Fix
- **True forward-strand genomic alleles** — Variant Handler now requests `vcf_string=1` from Ensembl `/vep/homo_sapiens/hgvs/` and reverse-complements `strand === -1` alleles (`reverseComplementDna`), fixing minus-strand transcripts (such as `ADGRL1`, `BRAF`, `BRCA1`) that previously mapped inverted transcript-strand bases (`A > G` instead of `T > C`), hid MyVariant `dbnsfp` predictors, and sent wrong alleles to genome browsers.

### 2. 🎯 Direct ClinVar `/variation/` & RefSeq `NC_` Routing
- **Bypasses ClinVar's `/clinvar/search/` `[VARNAME]` & hyphen-splitting bugs** — ClinVar's 3-box `/clinvar/search/?variant=` form tokenizes hyphenated gnomAD strings (`19-14151082-T-C`) into random All-Fields hits (`218,772` results while dropping the position) and tags full HGVS / rsID / VCV queries with `[VARNAME]` (0 hits).
- **Deterministic ClinVar routing** — Live lookups now capture ClinVar `clinvarVariationId` and `vcvAccession` so both Launchpad and active-tab `Autofill Variant` jump straight to `/clinvar/variation/<UID>/` (or `/clinvar/?term=NC_...:g....` / `NM_:c....` using 25-chromosome assembly-exact RefSeq tables), while offline 3-box form fills separate `gene` and short `c.`/`p.` changes cleanly.
- **Offline parenthesized gene capture** — Transcript notations such as `NM_014921.5(ADGRL1):c.4201A>G` now extract `ADGRL1` synchronously offline without waiting for live VEP/ClinVar responses.

### 3. 📊 Honest gnomAD vs. ALFA Status Reporting
- **Decoupled error states & caching** — Transient NCBI ALFA `502` errors no longer flip `gnomAD (AC/AN)` to `Unavailable — refresh to retry` when `MyVariant` and `UCSC gnomAD v4` succeeded cleanly, nor block caching of core annotations.
- **Verification** — **462 unit tests pass across 28 files**, `tsc --noEmit` exits cleanly, `npm run build` succeeds, and all **11 Playwright E2E tests** pass.

---

### Installation
1. Download `variant-handler-v2.5.1.zip` from this release.
2. Unzip the file to a folder on your computer.
3. In Chrome or Edge, go to `chrome://extensions` (or `edge://extensions`).
4. Toggle **Developer mode** in the top-right corner.
5. Click **Load unpacked** and select the extracted folder.
