import "server-only";

type Page<T> = { data: T[] | null; count: number | null; error: unknown };

// Each page has its own snapshot. Matching the initial count catches truncation, but
// membership can change behind the cursor without changing the final number of rows.
export async function readCompleteIdPages<T extends { id: number }>(
  read: (after: number, count: "exact" | undefined) => PromiseLike<Page<T>>,
): Promise<T[]> {
  const rows: T[] = [];
  let after = 0;
  let expected: number | null = null;
  do {
    const { data, count, error } = await read(after, expected === null ? "exact" : undefined);
    if (error) throw error;
    expected ??= count;
    if (expected === null || !Array.isArray(data)) throw new Error("Missing list completeness metadata");
    for (const row of data) {
      if (!Number.isSafeInteger(row.id) || row.id <= after) throw new Error("Invalid list order");
      rows.push(row);
      after = row.id;
    }
    if (rows.length > expected || (data.length === 0 && rows.length !== expected)) {
      throw new Error("List changed during pagination");
    }
  } while (rows.length < expected);
  return rows;
}
