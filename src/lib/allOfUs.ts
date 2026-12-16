/**
 * Variant Handler — All of Us Research Program Public API Client
 *
 * Queries the public All of Us Data Browser API (`public.api.researchallofus.org`)
 * via POST /v1/genomics/search-variants for GRCh38 allele counts, allele numbers,
 * and allele frequencies (CDR v8, >1M alleles).
 *
 * IMPORTANT: GET /v1/genomics/variant-details/{id} returns HTTP 500 for absent
 * variants, whereas POST /v1/genomics/search-variants returns HTTP 200 { items: [] }.
 * We always use the POST endpoint and require an exact variantId match.
 */

import { PerformFetch } from './enrichment/types';

export interface AllOfUsResult {
  allOfUsAf?: number;
  allOfUsAc?: number;
  allOfUsAn?: number;
}

const AOU_SEARCH_URL = 'https://public.api.researchallofus.org/v1/genomics/search-variants';

function normaliseAouChrom(chrom: string): string {
  const clean = chrom.trim().replace(/^chr/i, '').toUpperCase();
  return clean === 'M' ? 'MT' : clean;
}

function normaliseAouVariantId(id: string): string {
  const parts = id.trim().split('-');
  if (parts.length !== 4) return id.trim().toUpperCase();
  return `${normaliseAouChrom(parts[0])}-${parts[1]}-${parts[2].toUpperCase()}-${parts[3].toUpperCase()}`;
}

/**
 * Resolves All of Us allele frequency, count, and allele number for a GRCh38 variant.
 */
export async function resolveAllOfUs(
  chrom: string,
  pos: string | number,
  ref: string,
  alt: string,
  performFetch: PerformFetch,
): Promise<AllOfUsResult> {
  const normChrom = normaliseAouChrom(chrom);
  const posNum = typeof pos === 'number' ? pos : parseInt(String(pos).trim(), 10);
  const cleanRef = ref.trim().toUpperCase();
  const cleanAlt = alt.trim().toUpperCase();

  if (
    !normChrom ||
    !Number.isInteger(posNum) ||
    posNum < 1 ||
    !/^[ACGT]+$/i.test(cleanRef) ||
    !/^[ACGT]+$/i.test(cleanAlt)
  ) {
    return {};
  }

  const targetId = `${normChrom}-${posNum}-${cleanRef}-${cleanAlt}`;
  const expectedKey = normaliseAouVariantId(targetId);

  try {
    const data = await performFetch(AOU_SEARCH_URL, {
      method: 'POST',
      body: {
        query: targetId,
        pageNumber: 1,
        rowCount: 5,
      },
    });

    const items = Array.isArray(data?.items) ? data.items : [];
    const matched = items.find(
      (item: any) =>
        typeof item?.variantId === 'string' && normaliseAouVariantId(item.variantId) === expectedKey,
    );
    if (!matched) return {};

    const ac =
      typeof matched.alleleCount === 'number' && Number.isFinite(matched.alleleCount)
        ? matched.alleleCount
        : undefined;
    const an =
      typeof matched.alleleNumber === 'number' && Number.isFinite(matched.alleleNumber)
        ? matched.alleleNumber
        : undefined;
    const af =
      typeof matched.alleleFrequency === 'number' && Number.isFinite(matched.alleleFrequency)
        ? matched.alleleFrequency
        : ac !== undefined && an !== undefined && an > 0
        ? ac / an
        : undefined;

    return {
      ...(af !== undefined ? { allOfUsAf: af } : {}),
      ...(ac !== undefined ? { allOfUsAc: ac } : {}),
      ...(an !== undefined ? { allOfUsAn: an } : {}),
    };
  } catch (err: any) {
    if (err?.name === 'AbortError' || err?.is429) throw err;
    console.warn('[VariantHandler] All of Us resolution failed:', err);
    throw err;
  }
}
