#!/usr/bin/env bash
# Run against the release binary inside the oldest supported Linux userspace.
set -euo pipefail
export LC_ALL=C
binary=${1:?expected a TUI binary path}
version=${2:?expected a CLI version}
baseline=GLIBC_2.28

# Inspect version needs, not just strong dynamic symbols: the loader warns
# about newer WEAK versions even when the program exits successfully.
versions=$(readelf --wide --version-info "$binary" | sed -nE 's/.*Name: (GLIBC_[^ ]+) .*/\1/p')
if [[ -z "$versions" ]]; then
  echo 'No glibc version requirements found in the release binary' >&2
  exit 1
fi
highest=$(printf '%s\n' "$versions" "$baseline" | sort -V | tail -n 1)
if [[ "$highest" != "$baseline" ]]; then
  echo "Release binary requires $highest; maximum allowed is $baseline" >&2
  exit 1
fi

# Check stderr as well: a weak-version loader warning still exits zero.
if ! output=$("$binary" --version 2>&1) || [[ "$output" != "unagent $version" ]]; then
  printf 'Unexpected --version result: %s\n' "$output" >&2
  exit 1
fi
