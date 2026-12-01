// The tools a sandbox snapshot has (#830), recorded on its first use from a `command -v` pass and
// read by `preview_workflows`. Kept as an instance setting row keyed by the snapshot name, so no
// table is needed. A list is a set of names from the fixed probe list, never a path or a version.
import type { Db } from "..";
import { getStoredSetting, putStoredSetting } from "./settings";

const INSTANCE = { kind: "instance", id: "", orgId: null } as const;
const key = (snapshot: string): string => `snapshot-tools:${snapshot.slice(0, 200)}`;

/** The tools recorded for a snapshot, or undefined when none were recorded yet. */
export async function getSnapshotTools(db: Db, snapshot: string): Promise<string[] | undefined> {
  const row = await getStoredSetting(db, INSTANCE, key(snapshot));
  const v = row?.value;
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
}

/** Records the tools found on a snapshot. */
export async function putSnapshotTools(
  db: Db,
  snapshot: string,
  tools: readonly string[],
  now: number,
): Promise<void> {
  await putStoredSetting(db, INSTANCE, key(snapshot), [...tools].toSorted(), "system", now);
}
