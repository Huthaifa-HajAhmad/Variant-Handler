## 🧬 What's New in v2.6.0

### 1. ⚡ Next-Gen Enrichment Engine (GeneBe, VariantValidator, ProtVar, All of Us & dbNSFP v5.4c)
- **Faster, up-to-date clinical & genomic sources** — replaced Ensembl VEP, MyVariant.info, and NCBI ALFA with **GeneBe** (`/v1/variant`, `/v2/convert`, `/v2/liftover`), **VariantValidator** dual-assembly `mane_select`, **EMBL-EBI ProtVar**, **All of Us CDR v8** (`public.api.researchallofus.org`), **dbNSFP v5.4c**, and **UCSC CADD v1.7** bigWig tracks alongside **UCSC gnomAD v4.1** and **ClinVar E-utilities Direct**.

### 2. 🔑 Per-User dbNSFP & Personal API Quotas
- **Eliminate shared-IP bottlenecks** — GRCh38 SNVs query Cloudflare CDN-cached `query.dbnsfp.org/data/variant/...` permalinks straight from your browser session, with selectable **Auto (CDN)**, **Quota Saver**, **Custom self-hosted HTTPS server + Bearer key**, or **Off** modes in Settings.
- **Personal GeneBe & NCBI keys** — configure and live-verify your GeneBe email + API key (`/v1/whoami`) and optional NCBI API key (`10 req/s`) locally without exposing secrets to extension page storage.

### 3. 🚀 19 Clinical Portals & Autofill Support
- **Three new Launchpad & Autofill integrations** — added **All of Us Data Browser**, **EMBL-EBI ProtVar**, and **dbNSFP v5.4c** with GRCh38/SNV deep-link gating and active-tab content-script autofill selectors.

### 4. 🛡️ Clinical Precision & Security Hardening
- **Authoritative GRCh37 liftover & multi-allelic disambiguation** — resolves hg19 coordinates from VariantValidator dual-assembly payloads first (with point-liftover + minus-strand complement + UCSC `hg19` reference validation fallback), surfaces ambiguity warnings for multi-allelic rsIDs (`rs113488022`), aligns dbNSFP multi-isoform columns to `MANE`/`Ensembl_canonical`, labels `v4.1 Genome`/`Exome` and All of Us CDR v8 vs. 250K provenance accurately, and isolates per-host `429` backoffs.
- **Verification** — **467 unit tests pass across 29 files**, `tsc --noEmit` exits cleanly, `npm run build` succeeds, and all **11 Playwright E2E tests** pass.

---

### Installation
1. Download `variant-handler-v2.6.0.zip` from this release.
2. Unzip the file to a folder on your computer.
3. In Chrome or Edge, go to `chrome://extensions` (or `edge://extensions`).
4. Toggle **Developer mode** in the top-right corner.
5. Click **Load unpacked** and select the extracted folder.
