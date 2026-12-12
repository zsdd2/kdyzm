# Shared source synchronization

`scripts/sync-shared.mjs` transfers only reviewed public/shared inputs from the canonical PickCode working tree to a separate release checkout. It never assumes a NAS path, a user profile, or that the two repositories are the same checkout.

The canonical inputs are deliberately narrow:

- `server/src/logistics-rules.js` to both backend and exported-App copies;
- the complete `cookie-extension/` directory;
- the App export selected by the release checkout's existing `app-source/pickcode/SOURCE-MANIFEST.json` policy;
- the small sync/release-doc toolchain files listed in the script.

Run once per canonical working tree to record the desired release checkout locally (inside `.git`, never in a tracked configuration file):

```sh
npm run setup:shared -- --target C:/path/to/release-checkout
```

Then a normal source update is one command:

```sh
npm run sync:shared
```

`SHARED_SYNC_TARGET` or `npm run sync:shared -- --target …` can be used instead of local setup. Normal sync regenerates every approved App export and its frozen `SOURCE-MANIFEST.json` hashes. For a one-time release-branch protection before that baseline is accepted, use `npm run sync:shared -- --shared-only`; it updates only the backend rule, extension, and shared tooling, leaving the App snapshot untouched. The command copies bytes only to declared destinations and never removes untracked/unmanaged files. It rejects path escapes, symlinks, missing declared sources, overlapping source/target roots, and malformed export policy.

Each successful sync writes `shared-sources.manifest.json` to source and release. In `--shared-only` mode the source retains its complete desired export manifest while the release records only the shared subset plus its independent frozen App snapshot. The root `.gitattributes` forces text to LF. The sync manifest also LF-normalizes known text before SHA-256 comparison, including Android, stylesheet and Uni source formats; binary assets remain byte-exact. `npm run check:shared` from the canonical tree rebuilds the approved export set and detects files added, changed, or omitted since the last sync. In a standalone release/CI checkout, the same command checks the committed snapshot (including unexpected files in managed directories) without requiring the private canonical source. Supplying both `--source` and `--target` compares the union of the full source plan and the release's actual shared/App paths, then fails with every divergent relative path; this is an explicit cross-tree release decision, not silently accepted drift.

The export policy remains the one existing `SOURCE-MANIFEST.json`; do not maintain a second app allowlist. Changing that policy is a reviewed release-policy change and requires a new sync so its selected files are reflected in `shared-sources.manifest.json`.
