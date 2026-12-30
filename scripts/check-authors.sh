#!/bin/sh
# Fails when a commit after the cutoff has an AI as its author, committer or co-author. The maintainer is the
# author, and help is named with "Assisted-by: Claude". Commits up to the cutoff are older than this rule.
# Usage: scripts/check-authors.sh [cutoff]
set -eu
cutoff=${1:-1d7e52dac39c83011afb721c0e52655b9b86b0f2}
# A history that cannot be read is not a clean history.
if ! git merge-base --is-ancestor "$cutoff" HEAD; then
  echo "Cannot check the authors: $cutoff is not in the history. Fetch all of it (fetch-depth: 0)."
  exit 2
fi
# By address, by the name of the bot or by a product name. People are called Claude too, so that name alone only counts
# without an address.
ai='@([a-z0-9-]+\.)*anthropic\.com(>|[[:space:]]|$)|[<+]claude(\[bot\]|-code)?@users\.noreply\.github\.com'
ai="$ai|^claude[[:space:]]*\[bot\]|^claude[[:space:]-]+((code|ai|agent|opus|sonnet|haiku|fable)([^a-z]|\$)|[0-9])|^claude[[:space:]]*(<>)?[[:space:]]*\$"
bad=''
for commit in $(git rev-list "$cutoff..HEAD"); do
  people=$(git log -1 --format='%an <%ae>%n%cn <%ce>' "$commit")
  coauthors=$(git log -1 --format='%B' "$commit" | grep -i '^[[:space:]]*co-authored-by:' || true)
  names=$(printf '%s\n' "$coauthors" | sed 's/^[^:]*:[[:space:]]*//')
  if printf '%s\n%s\n' "$people" "$names" | LC_ALL=C grep -qiE "$ai"; then
    bad="$bad $(git log -1 --format='%h' "$commit")"
  fi
done
if [ -n "$bad" ]; then
  echo "Commits with an AI as author, committer or co-author:$bad"
  echo "Set user.name and user.email to the maintainer, use \"Assisted-by: Claude\", then amend the commit."
  exit 1
fi
