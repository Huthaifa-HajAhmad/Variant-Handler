import { describe, it, expect, vi } from 'vitest';
import { resolveAllOfUs } from '../lib/allOfUs';

const SAMPLE_AOU_RESPONSE = {
  items: [
    {
      variantId: '19-14151082-T-A',
      alleleCount: 1,
      alleleNumber: 1068700,
      alleleFrequency: 9.35e-7,
    },
    {
      variantId: '19-14151082-T-C',
      alleleCount: 3,
      alleleNumber: 1068700,
      alleleFrequency: 3.0e-6,
    },
  ],
};

describe('resolveAllOfUs', () => {
  it('returns empty object immediately for invalid coordinates or non-ACGT alleles', async () => {
    const fetchMock = vi.fn().mockResolvedValue({});
    expect(await resolveAllOfUs('', '14151082', 'T', 'C', fetchMock)).toEqual({});
    expect(await resolveAllOfUs('19', '0', 'T', 'C', fetchMock)).toEqual({});
    expect(await resolveAllOfUs('19', '14151082', '-', 'C', fetchMock)).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses POST /v1/genomics/search-variants and matches exact variantId (ignoring partial/wrong alt rows)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(SAMPLE_AOU_RESPONSE);
    const res = await resolveAllOfUs('chr19', '14151082', 't', 'c', fetchMock);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://public.api.researchallofus.org/v1/genomics/search-variants',
      {
        method: 'POST',
        body: {
          query: '19-14151082-T-C',
          pageNumber: 1,
          rowCount: 5,
        },
      },
    );
    expect(res).toEqual({
      allOfUsAf: 3.0e-6,
      allOfUsAc: 3,
      allOfUsAn: 1068700,
    });
  });

  it('normalizes chrM to MT and computes AF from AC/AN when alleleFrequency is omitted', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      items: [
        {
          variantId: 'M-150-T-C',
          alleleCount: 10,
          alleleNumber: 10000,
        },
      ],
    });
    const res = await resolveAllOfUs('chrM', 150, 'T', 'C', fetchMock);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://public.api.researchallofus.org/v1/genomics/search-variants',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({ query: 'MT-150-T-C' }),
      }),
    );
    expect(res).toEqual({
      allOfUsAf: 0.001,
      allOfUsAc: 10,
      allOfUsAn: 10000,
    });
  });

  it('returns empty object cleanly when items is empty and rethrows errors', async () => {
    const emptyMock = vi.fn().mockResolvedValue({ items: [] });
    expect(await resolveAllOfUs('19', '14151082', 'T', 'G', emptyMock)).toEqual({});

    const errMock = vi.fn().mockRejectedValue(new Error('AoU upstream timeout'));
    await expect(resolveAllOfUs('19', '14151082', 'T', 'C', errMock)).rejects.toThrow('AoU upstream timeout');
  });
});
