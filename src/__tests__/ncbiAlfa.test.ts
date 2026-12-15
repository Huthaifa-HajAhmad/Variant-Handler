import { describe, it, expect, vi } from 'vitest';
import { resolveNcbiAlfa } from '../lib/ncbiAlfa';
import { projectEnrichmentPayload } from '../background/payloadProjection';

const SAMPLE_REFSNP_RESPONSE = {
  primary_snapshot_data: {
    allele_annotations: [
      {
        frequency: [
          {
            study_name: 'dbGaP_PopFreq',
            observation: {
              seq_id: 'NC_000001.11',
              position: 11796320,
              deleted_sequence: 'G',
              inserted_sequence: 'A'
            },
            allele_count: 100,
            total_count: 500
          }
        ]
      }
    ]
  }
};

describe('resolveNcbiAlfa', () => {
  it('returns empty result when rsId or altAllele is missing', async () => {
    const fetchMock = vi.fn().mockResolvedValue({});
    const res1 = await resolveNcbiAlfa('', 'A', fetchMock);
    expect(res1).toEqual({});

    const res2 = await resolveNcbiAlfa('rs123', '', fetchMock);
    expect(res2).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('queries NCBI API and parses ALFA allele frequency for matched alt allele', async () => {
    const fetchMock = vi.fn().mockResolvedValue(SAMPLE_REFSNP_RESPONSE);
    const res = await resolveNcbiAlfa('rs1801133', 'A', fetchMock);
    expect(res.alfaAf).toBe(0.2); // 100 / 500
    expect(fetchMock).toHaveBeenCalledWith('https://api.ncbi.nlm.nih.gov/variation/v0/refsnp/1801133');
  });

  it('ignores unmatched alt allele and returns empty result', async () => {
    const fetchMock = vi.fn().mockResolvedValue(SAMPLE_REFSNP_RESPONSE);
    const res = await resolveNcbiAlfa('rs1801133', 'T', fetchMock);
    expect(res.alfaAf).toBeUndefined();
  });

  it('handles NCBI request errors gracefully', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('NCBI down'));
    const res = await resolveNcbiAlfa('rs1801133', 'A', fetchMock);
    expect(res).toEqual({});
  });

  it('rethrows 429 rate limit errors so the caller can backoff', async () => {
    const err429: any = new Error('Too many requests');
    err429.is429 = true;
    err429.retryAfter = 10;
    const fetchMock = vi.fn().mockRejectedValue(err429);
    await expect(resolveNcbiAlfa('rs1801133', 'A', fetchMock)).rejects.toThrow('Too many requests');
  });

  it('projects oversized NCBI refsnp payloads down to dbGaP_PopFreq fields while preserving resolveNcbiAlfa compatibility', async () => {
    const bloatedPayload = {
      refsnp_id: '113488022',
      huge_unused_blob: 'x'.repeat(50000),
      primary_snapshot_data: {
        placements_with_allele: new Array(100).fill({ seq_id: 'NC_000007.14' }),
        allele_annotations: [
          {
            clinical: [{ disease_names: ['Melanoma'] }],
            frequency: [
              { study_name: '1000Genomes', allele_count: 1, total_count: 5000, observation: { inserted_sequence: 'T' } },
              { study_name: 'dbGaP_PopFreq', allele_count: 12, total_count: 240000, observation: { inserted_sequence: 'T', deleted_sequence: 'A', seq_id: 'NC_000007.14' } },
            ],
          },
          {
            frequency: [{ study_name: 'GnomAD', allele_count: 3, total_count: 100000, observation: { inserted_sequence: 'T' } }],
          },
        ],
      },
    };

    const projected = projectEnrichmentPayload('api.ncbi.nlm.nih.gov', '/variation/v0/refsnp/113488022', bloatedPayload);
    expect(JSON.stringify(projected).length).toBeLessThan(300);

    const parsed = await resolveNcbiAlfa('rs113488022', 'T', async () => projected);
    expect(parsed.alfaAf).toBeCloseTo(12 / 240000);
  });
});
