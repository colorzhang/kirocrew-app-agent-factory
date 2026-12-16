// The adversarial spec review (docs/DASHBOARD.md §1.2, §3.8): what the launch band, the spec page and the ticker share.
import type { RunConfig, SpecReviewFinding } from '../api/types';
import type { TFn } from '../i18n';

export type ReviewSeverity = SpecReviewFinding['severity'];
/** Worst first — the order findings are counted and listed in. */
export const REVIEW_SEVERITIES: readonly ReviewSeverity[] = ['blocker', 'major', 'minor'];

/** The run's review mode; runs created before the review existed have no field and behave as `gate`. */
export function specReviewMode(config: Pick<RunConfig, 'spec_review'> | null | undefined): RunConfig['spec_review'] {
  return config?.spec_review ?? 'gate';
}

export function reviewCounts(findings: readonly Pick<SpecReviewFinding, 'severity'>[]): Record<ReviewSeverity, number> {
  const out: Record<ReviewSeverity, number> = { blocker: 0, major: 0, minor: 0 };
  for (const f of findings) if (f.severity in out) out[f.severity] += 1;
  return out;
}

/** "1 blocker · 5 major" — only the severities that occur; "no findings" when there are none. */
export function reviewCountsText(t: TFn, findings: readonly Pick<SpecReviewFinding, 'severity'>[]): string {
  const counts = reviewCounts(findings);
  const parts = REVIEW_SEVERITIES.filter((sev) => counts[sev] > 0).map((sev) => t(`common.specReview.count.${sev}`, { n: counts[sev] }));
  return parts.length ? parts.join(' · ') : t('common.specReview.count.none');
}
