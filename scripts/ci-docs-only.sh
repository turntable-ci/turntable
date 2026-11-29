#!/usr/bin/env bash
# Prints "true" when every path on stdin (one per line, from `git diff --no-renames --name-only`) is
# under docs/ or is a *.md / *.mdx file, otherwise "false". Empty input is "false" (any doubt means
# the full suite runs). Used by the `changes` job in .github/workflows/ci.yml; see ci-docs-only.test.ts.
set -u
seen=0
while IFS= read -r f || [ -n "${f}" ]; do
  [ -n "${f}" ] || continue
  seen=1
  case "${f}" in
    docs/*|*.md|*.mdx) ;;
    *) echo false; exit 0 ;;
  esac
done
if [ "${seen}" = 1 ]; then echo true; else echo false; fi
