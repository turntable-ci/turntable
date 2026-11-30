/**
 * `TURNTABLE_PG_TEST_PART`: `<part>/<parts>`, for example `2/3`. The Postgres suite is split into
 * `parts` jobs, each running every `parts`-th chunk. Unset or empty means the whole suite (1/1).
 */
export function parsePgPart(raw: string | undefined): { part: number; parts: number } {
  if (raw === undefined || raw.trim() === "") return { part: 1, parts: 1 };
  const m = /^([1-9])\/([1-9])$/.exec(raw.trim());
  const part = m ? Number(m[1]) : 0;
  const parts = m ? Number(m[2]) : 0;
  if (!m || part > parts) {
    throw new Error(
      `TURNTABLE_PG_TEST_PART must be <part>/<parts> with 1 <= part <= parts <= 9, got "${raw}"`,
    );
  }
  return { part, parts };
}

/** The items of part `part` of `parts`: every `parts`-th one, so each item is in exactly one part. */
export function selectPart<T>(items: readonly T[], part: number, parts: number): T[] {
  return items.filter((_, i) => i % parts === part - 1);
}
