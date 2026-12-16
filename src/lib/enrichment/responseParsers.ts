/**
 * Variant Handler — ClinVar Review Star Helper
 */

export function getReviewStars(review?: string): number {
  if (!review) return 0;
  const r = review.toLowerCase();
  // Check "no assertion" / "no criteria" before "criteria provided" because
  // strings such as "no assertion criteria provided" contain both substrings.
  if (r.includes('no assertion') || r.includes('no criteria') || r.includes('no classification')) return 0;
  if (r.includes('practice guideline')) return 4;
  if (r.includes('expert panel')) return 3;
  if (r.includes('criteria provided') && (r.includes('conflicting') || r.includes('single submitter'))) return 1;
  if (r.includes('criteria provided')) return 2;
  return 0;
}
