#!/usr/bin/env bash
# Refuses files that may not be published in this repository: secrets, keys,
# databases, private product source and design assets. CI runs it on every
# pull request (the source-scope job); run it yourself before you push:
#
#   bash scripts/check-source-scope.sh [<commit>]      (default HEAD)
#
# It reads the file list of every commit reachable from <commit>, because
# everything in the history is published, not only the latest version. A file
# that was added and deleted again is still refused. For each one it names the
# commits that added it. CONTRIBUTING.md lists the file types and the fix.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
TIP="$(git rev-parse --verify --quiet "${1:-HEAD}^{commit}")" || { echo "source-scope: ${1:-HEAD} is not a commit" >&2; exit 2; }
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  echo "source-scope: this clone is shallow; run git fetch --unshallow first, so the whole history is checked" >&2
  exit 2
fi

# Only these four reviewed documentation images may accompany public source.
ALLOWED='^docs/media/screenshots/(01-sign-in|02-overview|03-pocket-controls|04-activity-and-limits)\.jpg$'
REFUSED='^(apps/|docs/design/|bug-knowledge/|docs/AUDIT-|docs/build-plan\.md$|\.githooks/)|(^|/)(\.(claude|codex|cursor|continue|gemini)(/|$)|\.env($|\.)|(agents|claude|codex|code|gemini|copilot-instructions|memory|skill)\.md$)|\.(png|jpe?g|webp|gif|svg|mp4|woff2?|ttf|otf|css|html|zkey|ptau|keypair\.json|key|pem|p12|pfx|enc|sqlite(-[a-z]+)?|db(-[a-z]+)?)$'

# Raw names (-z), so an accent or a space in a name cannot hide its extension
# behind Git's quoting. A line break in a name becomes "?".
commits="$(git rev-list "$TIP")"
paths="$(for commit in $commits; do git ls-tree -r -z --name-only "$commit" | tr '\n\0' '?\n'; done | LC_ALL=C sort -u)"
refused="$(grep -Ev "$ALLOWED" <<< "$paths" | grep -Ei "$REFUSED" || true)"
if [ -z "$refused" ]; then
  echo "source-scope: $(wc -l <<< "$commits" | tr -d ' ') commits checked, nothing refused"
  exit 0
fi

{
  echo "source-scope: these files may not be in this repository, in any commit:"
  while IFS= read -r path; do
    echo
    if git cat-file -e "$TIP:$path" 2>/dev/null; then echo "  file    $path"; else echo "  file    $path (deleted later, but still in the history)"; fi
    git log "$TIP" --full-history -m --no-renames --diff-filter=A --format='  added   %h %s' -- ":(top,literal)$path" | awk '!seen[$0]++'
  done <<< "$refused"
  echo
  echo "Deleting a file in a new commit is not enough: the old commit still publishes it."
  echo "Take it out of the commit that added it, then force-push your branch. If it held a"
  echo "secret, treat the secret as leaked and replace it. The steps and the list of file"
  echo "types are in CONTRIBUTING.md, under \"Files CI refuses\"."
} >&2
exit 1
