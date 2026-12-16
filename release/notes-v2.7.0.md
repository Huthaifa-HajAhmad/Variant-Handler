## 🧬 What's New in v2.7.0

### 1. 🧬 MANE Transcript Ladder & Designation Badge
- **Commutative MANE arbitration** — ranks transcript groups along **MANE Select > MANE Plus Clinical > Canonical / RefSeq Select > Alternative** (`NM_ > ENST > NR_` tie-break) regardless of provider completion order across **VariantValidator** (`/mane`), **GeneBe**, and **dbNSFP** (`Plus_Clinical` and `preferredTranscript` `ENST` alignment).
- **Exact version pinning & anti-chimera guards** — keeps explicit `.version` pins strict (`NM_007294.3` vs `.4`), prevents backfilled gene defaults from shadowing MANE transcripts, validates `expectedCodingChange` on `GENE:c.` queries, raises background consequence slicing to `250`, and displays a `#coding-transcript-badge` pill on the **Coding Sequence** card.

### 2. 📡 Dedicated Query Status Card
- **Clear live status & build visibility** — moved live lookup status into a dedicated **Query Status** card above **Parsed Coordinates**, reporting `Resolved`, `Partial`, `Warning`, `Ambiguous`, `Unavailable`, `No match`, `Failed`, `Querying`, and `Idle` states with active assembly (`GRCh38` / `GRCh37`), borderless provider chain, degraded provider notices, and an accessible Refresh control.

### 3. 🔬 ClinGen SVI Calibrated In Silico Predictors
- **Always-expanded clinical score spine** — redesigned **In Silico Predictors** with single-spine right-aligned `tabular-nums` alignment, **Pejaver et al. (2022)** calibrated thresholds for **REVEL** and **CADD v1.7**, model-aware **BayesDel** (`noAF` vs `addAF`) thresholds, fail-safe `Uncertain` handling for unrecognized predictions, atomic score/prediction provenance, `Loading…` / `Unavailable` / `No data` row states, and a full `GeneBe ACMG` tooltip.

### 4. ✨ Workbench Alignment, Theme Contrast & Modal Accessibility
- **Dark-variant & modal hardening** — added Tailwind v4 `@custom-variant dark` (`:root:not(.light)`), top-aligned **ClinVar Status** with `role="img"` review stars, added a copyable **Gene Symbol** button without false `Live` badges on typed genes, and hardened `PlatformUnavailableModal` focus placement and capture-phase `Escape` dismissal across live enrichment updates.
- **Verification** — **478 unit tests pass across 30 files**, `tsc --noEmit` exits cleanly, `npm run build` succeeds, and all **11 Playwright E2E tests** pass.

---

### Installation
1. Download `variant-handler-v2.7.0.zip` from this release.
2. Unzip the file to a folder on your computer.
3. In Chrome or Edge, go to `chrome://extensions` (or `edge://extensions`).
4. Toggle **Developer mode** in the top-right corner.
5. Click **Load unpacked** and select the extracted folder.
