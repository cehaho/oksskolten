# Applying paywall rules to full-text extraction

Oksskolten fetches every article's page and runs it through Readability. On
paywalled sites the page only holds a teaser, so extraction stores a stub.
Oksskolten ships a vendored, MIT-licensed pack of paywall rules (originally
written for a browser extension; see
[`third_party/paywall-rules/NOTICE.md`](../../third_party/paywall-rules/NOTICE.md)
for attribution) and applies them between fetch and extraction.

Both paths benefit, because both fetch through `fetchFullText`:

- RSS articles whose feed carries only a summary (Le Figaro, Courier
  International, Medium, Bloomberg, …)
- Clipped URLs on paywalled hosts

## How it works

```
fetchHtml(url) ──► applyPaywallRules(url, html) ──► Readability pipeline
                        │
                        ├─ host gate (vendored sites.js domain list)
                        ├─ piscina worker (server/fetcher/paywall/paywallWorker.ts)
                        │    ├─ background.js in a Node vm → rule tables,
                        │    │   bg2csData, cs_local language, getNestedKeys
                        │    └─ jsdom: purify.min.js + contentScript.js +
                        │        cs_local/contentScript_<lang>.js, evaluated
                        │        as the browser extension injects them, then a
                        │        bg2cs message with the site's rule parameters
                        └─ rules' API calls (getExtFetch / getExtSrc) are
                            answered with real SSRF-guarded fetches
```

Rules that rewrite the page in place (remove overlays, unhide the body) and
rules that pull the full text from the site's own JSON APIs both work. Rules
relying on live browser behaviour may extract less than in-browser; when
nothing works, the original HTML flows on unchanged (fail-open, and
`PAYWALL_RULES_ENABLED=0` disables the whole feature).

## Updating the rules

The sources under `third_party/paywall-rules/` are vendored verbatim; never
edit them by hand. Sync with:

```sh
scripts/update-paywall-rules.sh          # standalone: git, unzip, sha256sum, jq only
scripts/update-paywall-rules.sh --check  # report only, exit 1 when an update exists
```

It prints `RULES_UP_TO_DATE <ver>` or `RULES_UPDATED <old> <new>` for stack
automation, records version + sha256 in `META.json`, and expects you to run
`npm test` and commit the diff. See
[`third_party/paywall-rules/NOTICE.md`](../../third_party/paywall-rules/NOTICE.md).
