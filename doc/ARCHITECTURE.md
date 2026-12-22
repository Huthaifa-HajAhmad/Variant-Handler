# Architecture & Design Reference

> **Status:** Current as of `v2.8.0`.

This document explains the system design of Variant Handler — why things are structured the way they are, and the key patterns used to keep the codebase safe and maintainable.

> **Scope:** Variant Handler targets **rare-disease (germline) genomics** as its primary use case. It handles **SNVs** and **small indels** (sequence-level `del`/`ins`/`dup`/`delins`/`inv` with explicit positions). It does **not** support **CNVs/copy-number**, translocations, RNA-level notation, somatic **calling**, or VAF-based analysis (tumor purity, TMB/MSI) — and there is no COSMIC/cIViC integration. The latest release does support oncology **lookups**: Franklin and OncoKB launch buttons, trailing `(VAF 32%)` annotation parsing for display, and `GENE amplification/deletion` shorthand. Oncology genes in the bundled symbol table (BRCA1/2, TP53, BRAF, KRAS, EGFR, PTEN, Lynch genes) support hereditary cancer-predisposition panels and OncoKB lookups. See the top-level README's "Scope & Intended Use" and [`LIMITATIONS.md`](./LIMITATIONS.md) for the full matrix.

---

## 1. Extension Topology

Variant Handler is a **Chrome Manifest V3** extension. MV3 has three separate execution contexts. They cannot call each other's functions, so they exchange **messages** (`chrome.tabs.sendMessage` / `chrome.runtime.sendMessage`):

```
┌───────────────────────────────────────────────────────────────┐
│  Chrome Browser Process                                       │
│                                                               │
│  ┌─────────────────────┐     ┌────────────────────────────┐  │
│  │  Side Panel          │     │  Background Service Worker │  │
│  │  (React 19 App)      │     │  (background/index.ts)     │  │
│  │                      │     │                            │  │
│  │  Renders in:         │◄────│  Listens for:              │  │
│  │  chrome-extension:// │     │  chrome.action.onClicked   │  │
│  │  /index.html         │     │  Opens sidePanel on click  │  │
│  └──────────┬───────────┘     └────────────────────────────┘  │
│             │  chrome.tabs.sendMessage                        │
│             │  AUTOFILL_VARIANT / AUTOFILL_GENE / FIND_VARIANT │
│             │  (replies + AUTOFILL_PROGRESS come back)        │
│             │                                                 │
│  ┌────────────────────────────▼──────────────────────────┐   │
│  │  Content Script (content/index.ts)                     │   │
│  │                                                        │   │
│  │  Injected into: gnomAD, UCSC, SpliceAI, NCBI,         │   │
│  │                 Mutalyzer, VariantValidator             │   │
│  │                                                        │   │
│  │  • Finds the site's primary search <input>             │   │
│  │  • Injects an "Autofill Variant" button                │   │
│  │  • On message: reformats the value and fills the input │   │
│  └────────────────────────────────────────────────────────┘   │
└───────────────────────────────────────────────────────────────┘
```

**Key constraint:** The side panel and content script cannot call each other's functions directly. All communication is asynchronous messaging: the side panel sends the formatted value and genome build with each request, so the content script never reads storage.

### Stored data

Every storage key is declared in `src/lib/storageKeys.ts` and starts with `variant_handler_`.

| Where | Keys | Purpose |
|-------|------|---------|
| `localStorage` | worklist, history, history cap, theme, last dark theme, genome build, live-enrichment toggle, clear-on-close toggle, provider config, What's New seen flag | Side panel preferences and lists |
| `chrome.storage.local` | `variant_handler_active_input` | Restores the last variant when the panel reopens |
| `chrome.storage.session` | `variant_handler_enrichment_cache_v11` | Enrichment results; cleared when the browser closes |

Releases before v2.8.0 used the `variantstream_` prefix. On start-up, `migrateLegacyLocalStorage()` and `migrateLegacyChromeStorage()` move old values to the new names (a value already saved under the new name wins) and delete keys nothing reads any more. "Clear data on close" runs on the window `pagehide` event, because React clean-up code does not run when the panel is closed.

---

## 2. Side Panel State Architecture

The side panel is a standard React 19 SPA mounted at `src/sidepanel/index.tsx`. It is the single state orchestrator — all data flows down from here.

### State Map

```
sidepanel/index.tsx
│
├── useTheme()                  ← localStorage: theme ID
├── useBatchQueue()             ← localStorage: worklist array
├── useHistory()                ← localStorage: history array + cap
├── useSidepanelPreferences()   ← localStorage: genome build, live enrichment,
│                                  clear-on-close, What's New badge
├── useAlert()                  ← notice banner text + timed fade-out
├── useVariantEnrichment()      ← live lookups (pipeline in src/lib/enrichment/pipeline/)
├── useSidepanelStateSync()     ← chrome.storage: restore/save active input,
│                                  clear-on-close via pagehide
├── useActiveTabIntegration()   ← messages to the content script
├── usePlatformLinks()          ← platform URLs + launch handler
├── useKeyboardShortcuts()      ← window keydown (registered once via ref)
│
├── activeInput (useState)      ← controlled by VariantWorkbench input
├── parsed (useMemo)            ← parseVariant(activeInput)
│
└── Tabs: VariantWorkbench · LaunchpadTab · WorklistTab · ToolsTab (+ SettingsModal)
```

### Performance-Critical Paths

| Hot Path | Cost | Mitigation |
|----------|------|-----------|
| `parseVariant(activeInput)` | O(regexes × input length) | `useMemo([activeInput])` + 512-entry LRU (`parseVariantCache`) with cloned outputs |
| `buildPlatformUrl` × 19 | O(19 × template/builder ops) | `useMemo([parsed, genomeBuild, enrichment])` — ~15 µs total recompute |
| `parsedHistoryItems` (map over history) | O(n × parseVariant cost) | `useMemo([history])` backed by cached `parseVariant` |
| `parseVariant` itself | 5 anchored regexes + single gene regex | Compiled once at module load; 1,000-char cap + whitespace pre-collapse |
| `useVariantEnrichment` cold lookup | Multi-provider HTTPS requests | Providers run concurrently after coordinate resolution, one shared in-flight lookup per query, per-host 429 backoff, progressive per-cell streaming, background `ABORT_VARIANT_ENRICHMENT` cancellation, and trimmed IPC payloads (`projectEnrichmentPayload`) |
| Content script `FIND_VARIANT` | Large portal table DOM scan | Single-pass `TreeWalker(NodeFilter.SHOW_TEXT)` in `src/content/highlight.ts` (`findMatchingVariantElement`) with compact `<td>` fallback |

### Live Enrichment Concurrency & Authority Rules (`src/lib/enrichment/pipeline/`)

`useVariantEnrichment` is a thin React hook: it serves cached results, shares one in-flight lookup between hook instances (`useSharedLookups`), and calls `runEnrichmentPipeline`. The pipeline resolves coordinates first (`resolveCoordinates.ts`), then starts the provider tasks (`annotationTasks.ts`, `frequencyTasks.ts`, `clinvarTask.ts`), merges results (`mergers.ts`) and retries rate-limited calls (`fetchClient.ts`).

1. **Coordinates first, then everything at once:** Step 0 turns rsID, transcript (`c.`) and gene inputs into genomic coordinates (VariantValidator dual-assembly mapping, GeneBe `/v2/convert`, dbNSFP, with sequence-checked liftover for GRCh37). The provider tasks then start together: UCSC reference check, GeneBe, VariantValidator, ProtVar, UCSC gnomAD v4.1 + CADD v1.7, All of Us, dbNSFP and ClinVar E-utilities. ClinVar starts its first query at once, without waiting for Step 0.
2. **Order-independent merging:** Results never overwrite higher-authority data, whatever order they arrive in. ClinVar direct beats ClinVar-via-GeneBe for significance and review status. Transcripts follow the MANE ladder (`MANE Select > MANE Plus Clinical > Canonical / RefSeq Select > Alternative`, see `transcriptLadder.ts`), and the `{transcript, c., p.}` trio comes from one source (`VariantValidator > GeneBe > ProtVar`). ClinVar genomic queries are scoped to the selected build and checked against the returned location.
3. **Per-Provider Status & Cache Integrity:** Each provider tracks `pending | ok | skipped | error`. Failed providers render explicit `"Unavailable"` / `"Unavailable — refresh to retry"` notices instead of `"Not found"` (preventing false ACMG PM2 rarity assumptions) and withhold `enrichmentComplete` caching.
4. **Progressive Streaming & Cancellation:** `LiveEnrichmentDetailsCard` and `InSilicoPredictorsCard` render resolved fields as soon as the first provider arrives while showing accessible per-cell loading pulses. Aborting an in-flight lookup (or 429-retry stragglers) forwards `ABORT_VARIANT_ENRICHMENT` with a collision-free UUID `requestId`; the background worker also enforces a 20 s upstream timeout and aborts remaining fetches when the last sidepanel port disconnects.

---

## 3. The Parsing Engine (`src/lib/parser.ts`)

### 3.1 Four-Stage Pipeline

```
parseVariant(input: string): ParsedVariant
│
├── Stage 1: Genomic coordinate battery (4 regexes, in order)
│   ├── HGVSg:        chr7:g.140753336A>T
│   ├── VCF dash/col: 7-140753336-A-T
│   ├── Simple coord: chr12:25245350C>T
│   └── Coord-only:   chr17:43044295
│   → Populates: chromosome, position, ref, alt
│
├── Stage 2: HGVSc regex
│   → Pattern: /(ENST|NM_|NR_|NC_|XM_|XR_|NP_|LRG_)\d+(?:\.\d+)?:c\.[...]/i
│   → Populates: transcript, codingChange [, proteinChange if hybrid]
│   → NC_ accession: infers chromosome from digits 7-9 of accession
│   → NC_012920: special guard → chromosome = 'MT'
│
├── Stage 3: HGVSp regex (only if not yet valid)
│   → Permissive: /p\.\s*(\(?[A-Za-z0-9_*?]+...)/i
│   → Populates: proteinChange [, transcript if qualified]
│
└── Stage 4: Gene-symbol backfill (GENE_TO_DEFAULT_TRANSCRIPT)
    → Gene-prefixed inputs (PAH:c.1222C>T) get a default transcript
    → R1: the static canonical hotspot DB was removed; genomic coordinates for
       transcript-only inputs are resolved at runtime by the live lookup
       pipeline (VariantValidator, GeneBe, dbNSFP, ClinVar), not by a lookup table
```

### 3.2 Chromosome Regex Design

The chromosome capture group is ordered **longest-alternative-first** to prevent the regex engine from short-circuiting on a single digit when a two-digit chromosome was intended:

```
(2[0-2]|1[0-9]|[1-9]|X|Y|MT|M)(?=[-:\s])
```

- `2[0-2]` matches chromosomes 20, 21, 22
- `1[0-9]` matches chromosomes 10–19
- `[1-9]` matches chromosomes 1–9
- `(?=[-:\s])` lookahead ensures we don't partially match `12` as `1`

### 3.3 Version-Normalised Transcript Lookup

```typescript
// Strip the .version suffix before comparing:
// "NM_000277.5" → "NM_000277" → matches key "NM_000277"
function stripVersion(accession: string): string {
  return accession.replace(/\.\d+$/, '');
}
```

This version-stripping pattern was originally used to match canonical-DB transcript keys. The canonical DB has been removed (R1); `stripVersion` is no longer used for that purpose. The concept remains relevant for the enrichment layer, which queries ClinVar/Ensembl with the accession as-pasted (ClinVar esearch handles version-stripped accessions because it phrase-matches the quoted form).

### 3.4 URL Construction

`buildPlatformUrl()` delegates to platform-specific builders using a Registry/Strategy pattern (implemented in `src/lib/urlBuilders.ts`). Custom builders are registered for gnomAD, UCSC, SpliceAI, AlphaMissense, ClinVar, dbSNP, Mutalyzer, and VariantValidator, while other platforms default to a template-based builder. All user-derived values are `encodeURIComponent`-encoded to prevent URL injection.

The end position for UCSC (and any other platform using the `{{endPos}}` placeholder) is computed by `computeEndPos()`:
```typescript
endPos = pos + max(ref.length, alt.length) - 1
```
This correctly extends the UCSC view to cover the full affected region for deletions and insertions.

---

## 4. Security Architecture

Security decisions are centralised in `src/utils/sanitize.ts`. This makes the security surface auditable in a single file.

### 4.1 XSS Prevention Strategy

```
User string
    │
    ▼
escapeHtml()  ← applied to ALL user-derived strings before HTML embedding
    │          & → &amp;  < → &lt;  > → &gt;  " → &quot;  ' → &#039;
    ▼
HTML Blob (XLS / PPT export)
```

React's JSX handles all UI rendering — it escapes by default. `escapeHtml` is only needed for the explicitly generated HTML blobs in `src/utils/exporters/`.

### 4.2 Malformed-Storage Guard

A tampered or corrupted `localStorage` entry could supply an unexpected object shape. The `parseBatchItem()` guard validates each item on read and drops irrecoverably malformed entries:

```typescript
function parseBatchItem(value: unknown): BatchItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id) return null;
  if (typeof obj.input !== 'string' || !obj.input) return null;
  return {
    id:    obj.id,
    input: obj.input,
    gene:  typeof obj.gene === 'string' ? obj.gene : 'GENE',
    enrichmentSnapshot, // kept only if its shape is valid and snapshotAt is a real date
  };
}
```

> **Note:** A previous `sanitiseSignificance()` runtime guard and its `Pathogenic/VUS/Benign/Unclassified` triage feature were removed (the `BatchItem` type no longer carries a `significance` field). React's JSX escapes all rendered strings, so no CSS-class-injection surface remains for queued items.

### 4.3 URL Safety

```typescript
export function isSafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:'; // http: explicitly rejected
  } catch {
    return false;
  }
}
```

Protects against `javascript:` URIs, `data:` URIs, and protocol-downgrade attacks.

### 4.4 localStorage Trust Model

```
chrome.storage.local.get()
    │
    ▼
JSON.parse()
    │
    ▼
Array.isArray() guard
    │
    ▼
parseBatchItem() per element  ← validates: id (string), input (string),
    │                             coerces: gene (string default), enrichmentSnapshot
    ▼
React state
```

Malformed items are silently dropped rather than propagated into state.

### 4.5 Content Script Trust Boundary

The content script operates inside the host page's JavaScript context. Key rules:
- **Never use `alert()`** in a content script — it appears to come from the host site, creating a phishing vector. Use the `showNotification()` helper instead.
- **MutationObserver is debounced** — prevents the extension from degrading performance of the host site's rendering.
- **Observer self-disconnects** once injection succeeds — no continuing overhead.

---

## 5. React Patterns

### 5.1 Keyboard Shortcut Registration — Stable Ref Pattern

Naively putting `handlers` in the `useEffect` dependency array would re-register the `keydown` listener every time any handler dependency changed (which includes every character typed in the variant input). This is avoided using the **stable ref pattern**:

```typescript
// Ref always holds latest handlers — updated synchronously after each render
const handlersRef = useRef<ShortcutHandlers>(handlers);
useLayoutEffect(() => { handlersRef.current = handlers; });

// addEventListener called exactly ONCE (empty dep array)
useEffect(() => {
  const handle = (e: KeyboardEvent) => { ...; handlersRef.current.onDoThing(); };
  window.addEventListener('keydown', handle);
  return () => window.removeEventListener('keydown', handle);
}, []);
```

### 5.2 useBatchQueue — Upsert Pattern

All queue writes go through `upsertItem(input, fields)`. The side panel uses it to save the live lookup snapshot onto the matching queue item:

- If an item with matching `input` exists → merge the new fields
- If not → create a new item with safe defaults

All writes happen inside the `setBatchQueue` updater function (not after) — this ensures `localStorage` is always consistent with React state even under concurrent mode.

---

## 6. Build System

| Tool | Role |
|------|------|
| **Vite** | Bundles the React side panel (`index.html` → `assets/`) |
| **esbuild** | Separately bundles `content/index.ts` and `background/index.ts` as plain ESM modules |
| **TypeScript** | `tsc --noEmit` for type checking (no separate transpile step — Vite handles this) |
| **Vitest** | Test runner |
| **Tailwind CSS v4** | Utility-first styling via the `@tailwindcss/vite` plugin |

### Build Output (`dist/`)

```
dist/
├── index.html           (side panel entry point)
├── manifest.json        (copied from public/ by Vite)
├── assets/
│   ├── main.js          (React side panel bundle)
│   ├── content.js       (content script, plain ESM)
│   ├── background.js    (service worker, plain ESM)
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── [CSS assets]
```

`dist/` is the directory to load as an unpacked extension in Chrome.

---

## 7. Testing Strategy

Unit and component tests live in `src/__tests__/` and run with Vitest; end-to-end tests live in `e2e/` and run with Playwright.

### Test Categories

| Category | Count | Coverage |
|----------|-------|----------|
| Genomic coordinate formats | 12 | HGVSg, VCF, coordinate-only, chr X/Y/M/MT, two-digit ordering |
| Coding transcript formats | 8 | NM_, ENST, NR_, intronic, UTR, hybrid, pipe-character regression |
| Protein change formats | 6 | Standard, stop-gain, frameshift, predicted, single-letter |
| Canonical DB (removed R1) | — | Deleted; coverage moved to notation-only parsing + ClinVar-direct/enrichment tests |
| Edge cases | 3 | Empty input, random text, whitespace trimming |
| `computeEndPos` | 4 | SNV, deletion, insertion, invalid input |
| `getMissingDataReason` | 4 | hgvs_c rejection of genomic input, gnomAD missing alleles, UCSC coord-only acceptance |
| `buildPlatformUrl` | 8 | gnomAD, UCSC indel range, VariantValidator null for genomic input, encoding |

### Running Tests & Benchmarks

```bash
npm test              # Single run (defaults to Node; DOM suites opt into jsdom per-file)
npm run test:watch    # Watch mode
npm run test:ui       # Vitest browser UI
npm run lint          # Type-check (must produce 0 errors)
npm run bench         # Deterministic runtime & critical-path micro-benchmark
```

---

## 8. Known Limitations & Future Work

| Item | Notes |
|------|-------|
| GRCh37 support | Implemented: build selector + VariantValidator dual-assembly mapping and sequence-checked GeneBe liftover + ClinVar both-build coords + bounds validator (R5). |
| HGVS normalisation | Provider-normalised `hgvsg` (VariantValidator / GeneBe) when Live Enrichment ON; trim-only when OFF. See LIMITATIONS §2.1. |
| Live variant lookup | Implemented: see the pipeline rules above. The static canonical DB was removed (R1). |
| GDPR / export mode | The `diagnostics` array in `ParsedVariant` includes the raw input verbatim. Exported files therefore contain a full audit trail of the user's input. For sensitive clinical data, a "sanitised export mode" that strips diagnostics should be added. |
| Optional portals | PanelApp and DECIPHER presets were removed in v2.8.0 because no UI used them. Add them to `INITIAL_PLATFORMS` when a portal toggle exists. |
