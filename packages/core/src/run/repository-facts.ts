// `github.event.repository`: the repository object every run's event carries, as on GitHub, so a
// guard such as `github.ref == format('refs/heads/{0}', github.event.repository.default_branch)`
// agrees with GitHub.
//
// Every value comes from the project's own binding or ingest settings: the repo slug, the
// default branch fixed when the settings were made, the forge repo id and the visibility the
// last installation sync recorded. Nothing is read from a request, a webhook or the repository.
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export interface RepositoryFacts {
  /** `owner/name`. */
  repo: string;
  /** The project's fixed default branch (ingest settings), never read from a request. */
  defaultBranch?: string | null | undefined;
  /** The forge's numeric repo id from the binding, when known. */
  forgeRepoId?: string | null | undefined;
  /** Whether the forge reported the repo as public at the last sync. Unknown counts as private. */
  repoPublic?: boolean | null | undefined;
}

/** The `repository` object for one repo; fields that are not known are left out, never guessed. */
export function repositoryObject(f: RepositoryFacts): Record<string, unknown> {
  const [owner = "", name = ""] = f.repo.split("/");
  const id =
    f.forgeRepoId && /^[0-9]{1,15}$/.test(f.forgeRepoId) ? Number(f.forgeRepoId) : undefined;
  return {
    full_name: f.repo,
    name,
    owner: { login: owner },
    ...(f.defaultBranch ? { default_branch: f.defaultBranch } : {}),
    private: f.repoPublic !== true,
    html_url: `https://github.com/${f.repo}`,
    ...(id === undefined ? {} : { id }),
  };
}

/**
 * The stored `repository` of a run's event, copied field by field from an allowlist (so a stored
 * event can never smuggle anything else into the payload act reads). Undefined when it has none.
 */
export function storedRepository(v: unknown): Record<string, unknown> | undefined {
  if (!isObj(v)) return undefined;
  const full = str(v.full_name);
  if (!full) return undefined;
  const name = str(v.name);
  const login = isObj(v.owner) ? str(v.owner.login) : undefined;
  const def = str(v.default_branch);
  const url = str(v.html_url);
  return {
    full_name: full,
    ...(name ? { name } : {}),
    ...(login ? { owner: { login } } : {}),
    ...(def ? { default_branch: def } : {}),
    ...(typeof v.private === "boolean" ? { private: v.private } : {}),
    ...(url ? { html_url: url } : {}),
    ...(typeof v.id === "number" && Number.isSafeInteger(v.id) ? { id: v.id } : {}),
  };
}
