# Docs and design artifacts

This directory keeps reference material out of the application source tree.
Nothing here is included in the built app.

- `egress-baseline.txt` — the hosts the vendored plugins can reach, recorded
  from their source. Read by `scripts/egress-audit.mjs` and held by
  `test/egress.test.js`; regenerate with `node scripts/egress-audit.mjs --write`.
- `egress-paths-baseline.txt` — the endpoint paths those plugins name. Read by
  `scripts/egress-paths-audit.mjs` and held by `test/egress-paths.test.js`;
  regenerate with `node scripts/egress-paths-audit.mjs --write`.
- `upstream-issues.md` — issue drafts for the upstream plugin repository, for
  two problems found while reviewing the vendored copies. The root cause of
  each is upstream; Lane can only record a local change to its own copy.
- `VIDEO-DESCRIPTION.md` — the description template for a video walkthrough.

The two baseline files are load-bearing: the audits and their tests fail
without them. The other two are drafts kept for reference.

The images in `desktop/assets/` are the files actually shipped with Lane.
Third-party names, logos, and trademarks remain the property of their owners;
see the project `DISCLAIMER.md` and `THIRD_PARTY_NOTICES.md`.
