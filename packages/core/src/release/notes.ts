// Release notes (#1109): the body of the GitHub release the lane publishes. It comes from the
// request's `notes`, or (project setting `release_notes_source: changelog`) from the matching
// section of CHANGELOG.md at the tagged commit. The text is untrusted requester or repository
// content: it is only ever sent as a release body, and what is audited is its digest, never the text.
import { createHash } from "node:crypto";
import { safeFetch, type SafeFetch } from "@turntable/net";
import type { Db } from "../db";
import { listRunReleaseRequestsAfter } from "../db/repos";
import { effectiveReleaseNotesSource } from "../ops/setting-guard";
import type { ReleaseNotesSource } from "../settings/definitions";

/** Most characters of notes a request may carry; more is refused, never cut. */
export const MAX_RELEASE_NOTES = 100_000;
const MAX_CHANGELOG_BYTES = 8 * 1024 * 1024;

export type NotesFact = "request" | "changelog" | "none" | "changelog_section_missing";

export interface ReleaseNotes {
  /** The release body, or undefined when there are no notes. */
  body: string | undefined;
  /** What the audit records as `notes`. */
  fact: NotesFact;
}

/** The facts a publish result carries for the notes: the source and the body's sha256, never the text. */
export function notesFacts(n: ReleaseNotes | undefined): Record<string, unknown> {
  if (!n) return {};
  return {
    notes: n.fact,
    ...(n.body !== undefined
      ? { notes_sha256: createHash("sha256").update(n.body).digest("hex") }
      : {}),
  };
}

/**
 * The body of the section of `changelog` for `tag`: the lines after the `## ` heading whose first
 * token is exactly the tag or the tag without its leading `v`, up to the next `## ` heading or the
 * end of the file. Anything after the token (a date) is ignored. `## v1.2.30` or `## v1.2.3-beta.1`
 * is not `v1.2.3`. The heading line itself is not part of the body. Undefined when there is no such
 * section or it is empty.
 */
export function extractChangelogSection(changelog: string, tag: string): string | undefined {
  const wanted = new Set([tag, tag.replace(/^v/, "")]);
  const lines = changelog.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = /^## +(\S+)(?:\s.*)?$/.exec(lines[i]!);
    if (m && wanted.has(m[1]!)) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (lines[i]!.startsWith("## ") || lines[i] === "##") {
      end = i;
      break;
    }
  }
  const body = lines.slice(start, end).join("\n").trim();
  return body === "" ? undefined : body;
}

export interface ResolveNotesInput {
  source: ReleaseNotesSource;
  /** The request's own notes. */
  requestNotes: string | null | undefined;
  repo: string;
  /** The commit the tag points at, as the lane verified it. */
  sha: string;
  tag: string;
  token: string | undefined;
  api?: string;
  fetch?: SafeFetch;
}

/** CHANGELOG.md at `sha`: its text, `missing` (no such file), or `unreadable`. */
async function readChangelog(i: ResolveNotesInput): Promise<string | "missing" | "unreadable"> {
  if (!i.token) return "unreadable";
  const api = (i.api ?? "https://api.github.com").replace(/\/+$/, "");
  const f = i.fetch ?? safeFetch;
  try {
    const res = await f(
      `${api}/repos/${i.repo}/contents/CHANGELOG.md?ref=${encodeURIComponent(i.sha)}`,
      {
        headers: {
          authorization: `Bearer ${i.token}`,
          accept: "application/vnd.github.raw+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "turntable",
        },
        timeoutMs: 30_000,
        maxBytes: MAX_CHANGELOG_BYTES,
      },
    );
    if (res.status === 404) return "missing";
    if (res.status !== 200) return "unreadable";
    return await res.text();
  } catch {
    return "unreadable";
  }
}

/** The notes for a release under the project's source setting. Never throws and never fails a release. */
export async function resolveNotes(i: ResolveNotesInput): Promise<ReleaseNotes> {
  if (i.source === "none") return { body: undefined, fact: "none" };
  if (i.requestNotes && i.requestNotes.trim() !== "") {
    return { body: i.requestNotes, fact: "request" };
  }
  if (i.source !== "changelog") return { body: undefined, fact: "none" };
  const file = await readChangelog(i);
  const section =
    file === "missing" || file === "unreadable" ? undefined : extractChangelogSection(file, i.tag);
  return section === undefined
    ? { body: undefined, fact: "changelog_section_missing" }
    : { body: section, fact: "changelog" };
}

/**
 * The notes of a run's release for the proxy, which makes the draft before the job runs and has no
 * request in hand: the newest non-dry request of the run that carries notes.
 */
export async function resolveRunNotes(
  db: Db,
  scope: { orgId: string; projectId: string },
  runId: string,
  rest: Omit<ResolveNotesInput, "source" | "requestNotes">,
): Promise<ReleaseNotes> {
  const source = await effectiveReleaseNotesSource(undefined, db, scope.orgId, scope.projectId);
  const all = await listRunReleaseRequestsAfter(db, scope, runId, "");
  const withNotes = all.filter((r) => r.notes !== null && r.notes.trim() !== "").at(-1);
  return resolveNotes({ ...rest, source, requestNotes: withNotes?.notes ?? null });
}
