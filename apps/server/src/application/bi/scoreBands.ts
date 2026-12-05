/**
 * Composite-score bands.
 *
 * The single source of the 4-band scheme applied to both composite
 * scores (TQI and PQI, each 0-100). The band is computed server-side
 * and carried on every report row, so the frontend never re-derives
 * the thresholds — it only maps a band to a color. That keeps the
 * cut points in exactly one place: drift here can't desync the CSV's
 * "Good" from the table badge's color.
 */

export type ScoreBand = 'excellent' | 'good' | 'fair' | 'poor'

/** Inclusive lower bound of each band. 85+/70+/50+/below. */
export const SCORE_BAND_MIN: Record<ScoreBand, number> = {
  excellent: 85,
  good: 70,
  fair: 50,
  poor: 0,
}

/** Human label for the CSV export and any prose surface. */
export const SCORE_BAND_LABEL: Record<ScoreBand, string> = {
  excellent: 'Excellent',
  good: 'Good',
  fair: 'Fair',
  poor: 'Poor',
}

/** Classify a composite score (0-100) into its band. Values are
 * clamped implicitly — anything ≥85 is excellent, anything <50 poor. */
export function scoreBand(composite: number): ScoreBand {
  if (composite >= SCORE_BAND_MIN.excellent) return 'excellent'
  if (composite >= SCORE_BAND_MIN.good) return 'good'
  if (composite >= SCORE_BAND_MIN.fair) return 'fair'
  return 'poor'
}
