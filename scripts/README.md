# Scripts

## berth-snapshot.sh

Vendors the berth catalog snapshot (`packages/core/src/berth-catalog.json`), the daytona and docker logos (`packages/ui/assets/berth/`) and the logo index (`packages/ui/src/features/instance/berth-logos.generated.ts`). It wraps berth's own `packages/berth/scripts/snapshot.ts`.

Pinned berth sha: `031097128c842e12ef43b800490af6ad254324db` (a descendant of nc9/berth PR #36, the snapshot command, and PR #37, the docker entry and SVG logos).

```sh
git clone https://github.com/nc9/berth /tmp/berth
git -C /tmp/berth checkout 031097128c842e12ef43b800490af6ad254324db
(cd /tmp/berth && bun install --frozen-lockfile)
scripts/berth-snapshot.sh /tmp/berth
```

Re-running at the pinned sha gives no diff. To bump, change `BERTH_SHA` in the script and re-run.
