// The split deploy's checks (#352): the main service holds none of the release lane's variables
// or keys and connects as the main database role; the release service holds them, on its own
// volume, and connects as the release role. `turntable doctor` runs the main side; `turntable
// doctor --roles release` runs the release side. Nothing here prints a value.
import { sql } from "drizzle-orm";
import { join } from "node:path";
import { DIALECT } from "../db/dialect";
import { pgMigrateFromEnv } from "../db/pg";
import { laneSupervised } from "../release/supervisor";
import { releaseEnvPresent } from "../roles";
import type { DoctorCheck, DoctorInputs } from "./types";

const area = "release";
export const mk = (
  status: DoctorCheck["status"],
  id: string,
  summary: string,
  fix?: string,
  detail?: string,
): DoctorCheck => ({
  id,
  area,
  status,
  summary,
  ...(fix ? { fix } : {}),
  ...(detail ? { detail } : {}),
});

export const set = (v: string | undefined): string | undefined => v?.trim() || undefined;

/** The names of the files in a directory that look like sealed signing keys. */
export function keyFiles(i: DoctorInputs, dir: string): string[] {
  return (i.fs.list?.(dir) ?? []).filter((n) => !n.startsWith("."));
}

/** The connected database role's standing: is it the owner or a superuser? Postgres only. */
export async function roleStanding(
  i: DoctorInputs,
): Promise<{ user: string; superuser: boolean; owns: number } | undefined> {
  if (DIALECT !== "pg" || !i.db) return undefined;
  try {
    const [r] = await i.db.all(sql`
      select current_user as u,
             coalesce((select rolsuper from pg_roles where rolname = current_user), false) as su,
             (select count(*) from pg_tables where schemaname = current_schema() and tableowner = current_user) as owns`);
    if (!r) return undefined;
    return { user: String(r.u), superuser: r.su === true || r.su === "t", owns: Number(r.owns) };
  } catch {
    return undefined;
  }
}

export function roleCheck(
  who: "main" | "release",
  s: Awaited<ReturnType<typeof roleStanding>>,
): DoctorCheck[] {
  if (!s) return [];
  if (s.superuser || s.owns > 0) {
    return [
      mk(
        "warn",
        `${who}_db_role`,
        `this service connects to the database as ${s.superuser ? "a superuser" : "the owner of its tables"}, so the split does not limit what it can reach`,
        `Connect as ${who === "main" ? "turntable_main" : "turntable_release"} (turntable db roles), and migrate with the owner's URL: turntable db migrate. See docs/hosted.mdx.`,
      ),
    ];
  }
  return [
    mk("pass", `${who}_db_role`, `this service connects as the limited database role ${s.user}`),
  ];
}

/** The main service: no release variables, no signing material, a limited database role. */
export async function checkMainSplit(i: DoctorInputs): Promise<DoctorCheck[]> {
  if (i.releaseLane || laneSupervised(i.env)) {
    return [
      mk(
        "warn",
        "release_split",
        "the release lane runs inside this service (supervised child), not on a separate service: its key and this service's database credential share one deployment",
        "Run the lane as its own service (serve --roles release) and remove TURNTABLE_LANE_SUPERVISED. See docs/hosted.mdx.",
      ),
    ];
  }
  const out: DoctorCheck[] = [];
  const vars = releaseEnvPresent(i.env);
  const keys = keyFiles(i, join(i.dataDir, "keys"));
  if (vars.length > 0) {
    out.push(
      mk(
        "fail",
        "release_split",
        `this service holds release-lane variables (${vars.join(", ")}): they belong on the release service alone`,
        "Remove every release-lane variable (the TURNTABLE_RELEASE prefix) from this service. A main process ignores them, but a leaked environment still holds them.",
      ),
    );
  }
  if (keys.length > 0) {
    out.push(
      mk(
        "fail",
        "release_split_keys",
        `this service's data directory holds ${keys.length} signing key file(s)`,
        "Signing keys belong on the release service's own volume. Generate new ones there; do not copy these.",
      ),
    );
  }
  if (out.length === 0) {
    out.push(
      mk(
        "pass",
        "release_split",
        "this service holds no release-lane variable and no signing key: the release lane runs elsewhere",
      ),
    );
  }
  // Only an instance set up for the split (its main role never migrates) is held to a limited role.
  if (pgMigrateFromEnv(i.env)) return out;
  return [...out, ...roleCheck("main", await roleStanding(i))];
}
