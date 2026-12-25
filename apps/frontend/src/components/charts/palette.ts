/**
 * Categorical series colours (validated with the dataviz validator for both themes: lightness band,
 * chroma, CVD and normal-vision separation, contrast). Assign in fixed order by entity, never cycled:
 * the 6th+ series must fold into small multiples. Status colours (gain/loss/warn) are never series colours.
 */
export const SERIES_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
] as const;
export const MAX_SERIES = SERIES_COLORS.length;
