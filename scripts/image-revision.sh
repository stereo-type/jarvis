#!/bin/sh
# Only HEAD and its refs are mounted during the image build.
set -eu
head=$(cat .git/HEAD 2>/dev/null || true)
case "$head" in
  'ref: refs/heads/'*)
    ref=${head#ref: }
    if [ -f ".git/$ref" ]; then
      head=$(cat ".git/$ref")
    elif [ -f .git/packed-refs ]; then
      head=$(awk -v ref="$ref" '$2 == ref { print $1; exit }' .git/packed-refs)
    fi
    ;;
esac
if printf '%s\n' "$head" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$'; then
  printf '%s\n' "$head"
else
  printf 'unknown\n'
fi
