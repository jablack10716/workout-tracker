/**
 * Extracts the specific missing column name from PostgREST (PGRST204) or Postgres (42703) errors.
 */
export function getMissingColumnName(err: any): string | null {
  const text = `${err?.message || ''} ${err?.details || ''} ${err?.hint || ''}`;
  const pgrst = text.match(/could not find the '([^']+)' column/i);
  if (pgrst?.[1]) return pgrst[1].toLowerCase();
  const pg = text.match(/column "?([a-z0-9_]+)"? (?:of relation "[^"]+" )?does not exist/i);
  if (pg?.[1]) return pg[1].toLowerCase();
  return null;
}

/**
 * Returns true only when the error specifically reports one of `colNames` as missing,
 * avoiding false positives on generic `'schema cache'` errors for unrelated columns.
 */
export function isMissingColumnError(err: any, colNames: string[]): boolean {
  if (!err || colNames.length === 0) return false;
  const missing = getMissingColumnName(err);
  if (missing) {
    return colNames.some((col) => col.toLowerCase() === missing);
  }
  const haystack = `${err?.message || ''} ${err?.details || ''} ${err?.hint || ''}`.toLowerCase();
  return colNames.some((col) => haystack.includes(col.toLowerCase()));
}
