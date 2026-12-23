#!/usr/bin/env bash
# One-off patch for the LXC's /usr/local/bin/update-all.sh: refresh the
# vendored paywall rules after Oksskolten, restarting the service when they
# change. Idempotent: running it twice changes nothing the second time.
set -euo pipefail

TARGET="${1:-/usr/local/bin/update-all.sh}"

if grep -q 'update-paywall-rules' "$TARGET"; then
  echo "already patched"
  exit 0
fi

grep -q '^  STASHED=0$' "$TARGET" || { echo "anchor 'STASHED=0' not found in $TARGET"; exit 1; }
grep -q '^# 5\. yt-dlp' "$TARGET" || { echo "anchor '# 5. yt-dlp' not found in $TARGET"; exit 1; }

cp "$TARGET" "$TARGET.bak.$(date +%s)"

# Drop stale local rule edits before any stash/pull, so they never conflict.
sed -i 's|^  STASHED=0$|  git checkout -- third_party/paywall-rules 2>/dev/null \|\| true\n  STASHED=0|' "$TARGET"

# Fetch the newest rules after a successful pull; restart only on change.
sed -i '/^# 5\. yt-dlp/i\
# 4b. Regles paywall (localement, toujours au dernier cru)\
echo ""\
echo "--- Regles paywall ---"\
cd /opt/oksskolten\
RULES_OUT=$(./scripts/update-paywall-rules.sh 2>\&1 || true)\
if echo "$RULES_OUT" | grep -q "^RULES_UPDATED"; then\
  log "Regles paywall : $(echo "$RULES_OUT" | grep "^RULES_UPDATED")"\
  systemctl restart oksskolten\
  log "oksskolten redemarre (nouvelles regles)"\
elif echo "$RULES_OUT" | grep -q "^RULES_UP_TO_DATE"; then\
  log "Regles paywall : $(echo "$RULES_OUT" | grep "^RULES_UP_TO_DATE")"\
else\
  warn "Regles paywall : statut inconnu"\
  echo "$RULES_OUT"\
fi\
' "$TARGET"

bash -n "$TARGET" || { echo "syntax check failed, restore from the .bak copy"; exit 1; }
echo "patched: $TARGET (backup kept next to it)"
