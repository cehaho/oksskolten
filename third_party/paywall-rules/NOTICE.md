# Bypass Paywalls Clean (vendored)

Unmodified copy of [Bypass Paywalls Clean for Firefox](https://gitflic.ru/project/magnolia1234/bypass-paywalls-firefox-clean)
(magnolia1234), MIT licensed — see `LICENSE`. Oksskolten runs the extension's own
site rules server-side (jsdom) to bypass paywalls when fetching full article
text for feeds and clips, so extraction works on sites that gate their content.

## Updating

The sources are vendored **verbatim** from the master-channel zip published in
the [`bpc_uploads`](https://gitflic.ru/project/magnolia1234/bpc_uploads)
repository. Never edit them by hand — a hand edit is silently lost on the next
sync.

```sh
scripts/update-paywall-rules.sh            # sync when upstream changed (no-op otherwise)
scripts/update-paywall-rules.sh --check    # only report; exit 1 when an update is available
npm test                         # the paywall tests pin the behaviour BPC rules must keep
git diff third_party/paywall-rules
git commit -am "Update vendored Bypass Paywalls Clean rules"
```

The script is standalone — no node/npm needed, only `git`, `unzip`, `sha256sum`,
`jq` — so a stack update script can call it directly and branch on its output
line (`RULES_UP_TO_DATE <v>` / `RULES_UPDATED <old> <new>`) to restart the service
only after `RULES_UPDATED` (plus tests and commit).

`META.json` records the upstream version, the archive commit and its sha256.

## Files we do not use

- `background.js` — read for reference (cookie / URL-rewrite rules), not executed.
- `lib/purify.min.js`, `options/`, images — extension-only.
- `sites_updated.json` / `updates.json` — upstream's own runtime rule updates;
  superseded by this sync process.
