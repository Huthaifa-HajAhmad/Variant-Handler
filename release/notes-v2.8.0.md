## 🧬 What's New in v2.8.0

### 1. 🔒 Clear Data on Close Now Works
- **Reliable clean-up** — "Clear data on close" used to depend on React clean-up code, which never runs when the panel closes. It now runs on `pagehide`, removes the worklist, history, last variant and lookup cache, and with the setting on the last variant is never written to disk. Leftovers from a close Chrome cut short are deleted on the next open.
- **"Clear all stored data"** now also forgets the last active variant.

### 2. 🧬 Valid HGVS for Copies and OncoKB
- Copied genomic values and OncoKB links use proper `del`, `ins`, `dup` and `delins` notation for multi-base changes instead of the internal `chr:g.posREF>ALT` key. The offline 3′-shifting limitation is documented in `doc/LIMITATIONS.md`.

### 3. 📤 Cleaner, Safer Exports
- Excel cells are marked as text, so values such as `=HYPERLINK(...)` are shown, never run as formulas.
- The always-empty notes column is gone from TSV and Excel; each slide now shows the saved lookup snapshot (rsID, gnomAD AF, ClinVar significance and review).
- Corrupt saved snapshot times are dropped on load instead of breaking the TSV export.

### 4. ⚡ Fewer Duplicate Lookups & Smoother Updates
- VariantValidator and dbNSFP are no longer queried twice per variant; Refresh no longer leaves a lookup running in the background.
- Storage keys renamed from `variantstream_*` to `variant_handler_*`; saved settings, worklist and history move automatically, and old write-only copies (including old saved API keys) are deleted.
- A build named in the input applies for the session only and is re-checked on every new input.

### 5. 🏗️ Under the Hood
- Large files split: the live lookup hook (2,161 lines) into a step-by-step pipeline, the side panel root into focused hooks and tabs, and the exporters into one file per format.
- Strict TypeScript with React types; cross-platform `clean` and `package` scripts; dead code and the unused `autoprefixer` dependency removed; README and docs updated.
- **Verification** — **515 unit tests pass across 36 files**, `tsc --noEmit` is clean in strict mode, `npm run build` succeeds, and all **11 Playwright E2E tests** pass.

---

### Installation
1. Download `variant-handler-v2.8.0.zip` from this release.
2. Unzip the file to a folder on your computer.
3. In Chrome or Edge, go to `chrome://extensions` (or `edge://extensions`).
4. Toggle **Developer mode** in the top-right corner.
5. Click **Load unpacked** and select the extracted folder.
