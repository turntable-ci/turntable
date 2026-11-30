#!/bin/sh
# Re-vendors the berth catalog snapshot and logos (#866). Usage: scripts/berth-snapshot.sh <berth checkout>
# The checkout must be at the pinned sha below. Nothing is fetched. See scripts/README.md.
set -eu
BERTH_SHA=031097128c842e12ef43b800490af6ad254324db
dir=$(cd "$1" && pwd)
root=$(cd "$(dirname "$0")/.." && pwd)
[ "$(git -C "$dir" rev-parse HEAD)" = "$BERTH_SHA" ] || { echo "berth must be at $BERTH_SHA" >&2; exit 1; }
rm -rf "$root/packages/ui/assets/berth"
(cd "$dir" && bun packages/berth/scripts/snapshot.ts --out "$root/packages/core/src" --providers daytona,docker \
  --logo-dir "$root/packages/ui/assets/berth" \
  --index "$root/packages/ui/src/features/instance/berth-logos.generated.ts")
mv "$root/packages/core/src/catalog.json" "$root/packages/core/src/berth-catalog.json"
