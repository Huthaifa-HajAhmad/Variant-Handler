/**
 * Projects oversized upstream JSON payloads down to the minimal fields
 * consumed by the sidepanel before sending them across Chrome extension IPC.
 *
 * Note: For `api.ncbi.nlm.nih.gov/variation/v0/refsnp/`, only
 * `primary_snapshot_data.allele_annotations[].frequency[]` (`dbGaP_PopFreq`)
 * is retained; top-level `refsnp_id` and merge history (`merged_snapshot_data` /
 * `dbsnp1_merges`) are stripped. Extend this projection if rsID-merge handling is
 * added later.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function projectEnrichmentPayload(hostname: string, pathname: string, data: any): any {
  if (
    hostname === 'api.ncbi.nlm.nih.gov' &&
    pathname.startsWith('/variation/v0/refsnp/')
  ) {
    if (!Array.isArray(data?.primary_snapshot_data?.allele_annotations)) {
      return {
        primary_snapshot_data: {
          allele_annotations: [],
        },
        ...(typeof data?.error === 'string' && data.error ? { error: data.error } : {}),
      };
    }

    const projectedAnnotations = data.primary_snapshot_data.allele_annotations
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((ann: any) => {
        const freqs = Array.isArray(ann?.frequency) ? ann.frequency : [];
        const dbgapFreqs = freqs
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .filter((f: any) => f?.study_name === 'dbGaP_PopFreq')
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((f: any) => ({
            study_name: f.study_name,
            allele_count: f.allele_count,
            total_count: f.total_count,
            observation: f.observation
              ? { inserted_sequence: f.observation.inserted_sequence }
              : undefined,
          }));
        return { frequency: dbgapFreqs };
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((ann: any) => ann.frequency.length > 0);

    return {
      primary_snapshot_data: {
        allele_annotations: projectedAnnotations,
      },
    };
  }

  return data;
}
