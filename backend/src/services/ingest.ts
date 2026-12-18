/**
 * Small pure helpers for catalogue ingestion, kept out of `scripts/` so they can be
 * unit-tested (the scripts run their `main()` at import time).
 */

/**
 * The release year from a TMDB `release_date` ("2026-03-14"), or null.
 *
 * `fetch-movies` used to omit the year entirely, so films it inserted had a NULL
 * `release_year` and vanished from every year filter, era shelf and "latest"
 * list. Bounds match the search schema (1880-2100) so a typo upstream cannot
 * store a year the API would then reject.
 */
export function releaseYear(date: string | null | undefined): number | null {
  const match = /^(\d{4})-\d{2}-\d{2}$/.exec((date ?? "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 1880 && year <= 2100 ? year : null;
}

/**
 * Normalise TMDB's `original_language` ("EN", " en ", "xx", "") to the lowercase
 * ISO 639-1 code the rest of the app filters on, or null when absent.
 */
export function languageCode(code: string | null | undefined): string | null {
  const value = (code ?? "").trim().toLowerCase();
  return /^[a-z]{2,3}$/.test(value) ? value : null;
}
