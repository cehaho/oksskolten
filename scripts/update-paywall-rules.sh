#!/usr/bin/env bash
# Sync the vendored paywall rule sources (third_party/paywall-rules).
#
# The upstream project (see NOTICE.md for attribution) ships its build only
# as a zip in the bpc_uploads git repo:
#   https://gitflic.ru/project/magnolia1234/bpc_uploads
# This script clones that repo shallowly, unpacks the master-channel Firefox
# zip and replaces the vendored copy verbatim, then rewrites META.json with
# the new version and archive checksum.
#
# Standalone on purpose: callable from a stack update script, needs only
# git, unzip, sha256sum and jq. No node/npm.
#
# Usage:
#   update-paywall-rules.sh            # sync when upstream changed (no-op otherwise)
#   update-paywall-rules.sh --check    # only report; exit 1 when an update is available
#
# Output line for callers:
#   RULES_UP_TO_DATE <version> | RULES_UPDATED <old> <new>
#
# After RULES_UPDATED: run the project tests, review `git diff third_party`, commit.
set -euo pipefail

REPO='https://gitflic.ru/project/magnolia1234/bpc_uploads.git'
ARCHIVE='bypass-paywalls-firefox-clean-master.zip'
INNER='bypass-paywalls-firefox-clean-master'

# Files the zip ships that we vendor; the rest (images, options UI, README.html)
# is extension-only.
VENDORED=(
  LICENSE README.md background.js changelog.txt
  contentScript.js contentScript_once.js contentScript_once_var.js
  cs_local custom lib manifest.json sites.js sites_updated.json updates.json
)

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="$root/third_party/paywall-rules"
meta="$dest/META.json"

for dep in git unzip sha256sum jq; do
  command -v "$dep" >/dev/null || { echo "update-paywall-rules: missing dependency: $dep" >&2; exit 2; }
done
[ -f "$meta" ] || { echo "update-paywall-rules: $meta not found (vendored copy missing?)" >&2; exit 2; }

old_version="$(jq -r .version "$meta")"
old_sha="$(jq -r .archiveSha256 "$meta")"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --depth 1 "$REPO" "$work/repo"
commit="$(git -C "$work/repo" rev-parse HEAD)"
sha="$(sha256sum "$work/repo/$ARCHIVE" | cut -d' ' -f1)"

if [ "$sha" = "$old_sha" ]; then
  echo "RULES_UP_TO_DATE $old_version"
  exit 0
fi

new_version="$(unzip -p "$work/repo/$ARCHIVE" "$INNER/manifest.json" | jq -r .version)"

if [ "${1:-}" = "--check" ]; then
  echo "RULES_UPDATE_AVAILABLE $old_version -> $new_version"
  exit 1
fi

unzip -q "$work/repo/$ARCHIVE" -d "$work/unpack"
src="$work/unpack/$INNER"
for entry in "${VENDORED[@]}"; do
  rm -rf "${dest:?}/${entry#./}"
  cp -r "$src/$entry" "$dest/$entry"
done

tmp_meta="$work/META.json"
jq --arg version "$new_version" --arg commit "$commit" --arg sha "$sha" \
   --arg date "$(date -u +%Y-%m-%d)" \
   '.version = $version | .archiveCommit = $commit | .archiveSha256 = $sha | .fetchedAt = $date' \
   "$meta" > "$tmp_meta"
mv "$tmp_meta" "$meta"

echo "RULES_UPDATED $old_version $new_version"
