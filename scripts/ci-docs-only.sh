#!/usr/bin/env bash
# Prints "true" when every path on stdin (one per line, from `git diff --no-renames --name-only`) is
# a docs file that no check or test reads, otherwise "false". A docs file is a *.md / *.mdx file, or
# an image under docs/. The exclusions (generated docs, docs a test reads, packages/, skills/,
# .github/, .longshore/ and so on) live in scripts/ci-docs-excluded.txt, shared with
# scripts/ci-classify.ts. Empty input is "false" (any doubt means the full suite runs). Used by the
# `changes` job in .github/workflows/ci.yml; see ci-docs-only.test.ts.
set -u
list="$(dirname "${BASH_SOURCE[0]}")/ci-docs-excluded.txt"
[ -r "${list}" ] || { echo false; exit 0; }
excluded=()
while IFS= read -r l || [ -n "${l}" ]; do
  case "${l}" in ''|'#'*) continue ;; esac
  excluded+=("${l}")
done < "${list}"
seen=0
while IFS= read -r f || [ -n "${f}" ]; do
  [ -n "${f}" ] || continue
  seen=1
  for e in "${excluded[@]}"; do
    case "${e}" in
      */) case "${f}" in "${e}"*) echo false; exit 0 ;; esac ;;
      *) [ "${f}" = "${e}" ] && { echo false; exit 0; } ;;
    esac
  done
  case "${f}" in
    *.md|*.mdx) ;;
    docs/*.png|docs/*/*.png|docs/*.jpg|docs/*/*.jpg|docs/*.svg|docs/*/*.svg|docs/*.gif|docs/*/*.gif|docs/*.webp|docs/*/*.webp) ;;
    *) echo false; exit 0 ;;
  esac
done
if [ "${seen}" = 1 ]; then echo true; else echo false; fi
