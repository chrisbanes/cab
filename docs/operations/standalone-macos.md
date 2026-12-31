# Standalone macOS operations

This document covers the hosts browser alerts contact, building the self-contained
`darwin-arm64` release and publishing tagged releases. To install and run `cab-assistant`,
see [the macOS service guide](assistant-service-macos.md). Building a release does not
read or migrate the installed Haze prototype or authorize production deployment or
cutover.

## Browser notifications

For browser alerts, the service makes outbound HTTPS requests only to the browsers' push
services: `fcm.googleapis.com`, `updates.push.services.mozilla.com`,
`web.push.apple.com` and subdomains of `push.apple.com` and `notify.windows.com`. It
accepts no other host, port, IP address or redirect.

## Release build

`scripts/package-release.mjs` builds the self-contained `darwin-arm64` release
([ADR-1011](../adr/1011-packaging-and-distribution.md)). CI uses it for tagged
releases, and it also builds a chosen commit into an immutable local directory for a
personal instance. A local build is for testing and evidence; it is not the Haze
cutover and must not take over projects the prototype owns. Cite the commit with
any evidence it produces.

Run it from a checkout on an Apple silicon Mac with any Node 26 or later:

```sh
node scripts/package-release.mjs build COMMIT
```

The script archives exactly `COMMIT` and downloads the official
`node-v<.nvmrc>-darwin-arm64.tar.gz` from `nodejs.org`. It refuses that Node
unless the tarball's SHA-256 matches the single entry for that file in the release's
`SHASUMS256.txt`. Verification happens before extraction, and there is no way to skip
it. With that Node and the pinned npm, it runs `npm ci`, `npm run build` and
`npm prune --omit=dev`. Like CI, it ignores `~/.npmrc`, so user registry, proxy or auth
settings do not apply. It then removes the Claude Agent SDK's platform packages,
which bundle a `claude` binary that the release does not redistribute, and fails if
any of them or any dev-only package from the lockfile remains.

By default the output goes to `~/.config/cab-dev/builds/<sha>/`. The script
creates private `data/`, `auth/` and `snapshots/` directories beside `builds/`,
refuses symlinks there, and prints the start command. `--out DIR` writes the output
to `DIR` instead and creates no state directories. Work is staged in
`<output>.partial` and renamed on success; the script refuses an existing output or
partial directory, so remove it to rebuild. The output contains:

- `cab-<version>-darwin-arm64.tar.gz`, the release;
- `cab-<version>-darwin-arm64/`, the same release unpacked;
- `manifest.json`, a copy of the release manifest;
- `SHA256SUMS` for the tarball and manifest, checked with `shasum -a 256 -c SHA256SUMS`.

A release directory contains `bin/cab-assistant`, `node/bin/node` and its licence,
`dist/assistant/server`, `dist/assistant/public`, the production `node_modules`,
`package.json`, `package-lock.json`, `LICENSE` and `manifest.json`. It needs `codex` on
`PATH` like a checkout build. It does not include `claude`: a release without one on the
service `PATH` fails Claude runs and never falls back to another runtime; installing
`claude` on that `PATH` enables them.

`manifest.json` records the schema `cab.release/v1`, name, version, platform,
commit, the Node version with the official tarball's SHA-256, and a tree digest.
The `cab-tree-sha256/v1` digest walks the release directory, excluding the
root `manifest.json`, and sorts relative POSIX paths by byte order. Each regular
file contributes `file <mode> <sha256> <path>\n`, where `<mode>` is `0755` when any
execute bit is set and `0644` otherwise. Each symlink contributes
`link <target> <path>\n`. Any other entry type is an error. The digest is the
SHA-256 of the concatenated lines.

To check a release, run:

```sh
node scripts/package-release.mjs verify PATH/TO/cab-<version>-darwin-arm64.tar.gz
```

`verify` checks `SHA256SUMS` when it sits beside the tarball, unpacks into a fresh
temporary directory whose path contains a space, recomputes the tree digest, and repeats
the package checks. It then uses a temporary `HOME` and a `PATH` of only the system
directories, with no `node`. In that environment it runs `bin/cab-assistant --version`,
initializes operator auth, starts the service against a fresh data directory, and expects
the operator UI and one of its assets within 120 seconds, before stopping that service. It
does not exercise a real Codex login.

### Tagged releases

`.github/workflows/release.yml` publishes a release when a `v*` tag is pushed. It runs
the CI `check` job, refuses a tag other than `v` plus the `package.json` version,
builds and verifies the release on a macOS arm64 runner, and attaches the tarball,
`SHA256SUMS` and `manifest.json` to a GitHub Release for that tag. Rerunning a failed
release job finishes a draft release that the failed run left behind; it refuses to
replace a published release. Manual runs and pull requests that change the packaging
files build and verify the same tarball and upload it only as a workflow artifact. No
release has been published yet.

The same workflow packs the npm package once on the macOS runner
(`package-release.mjs pack-npm --out DIR`: a clean `npm ci` and build of the commit, one
`npm pack`, and `npm-package.json` with the name, version, `integrity`, `shasum`, file
name and commit), installs that `.tgz` into a temporary prefix and `HOME`, and serves
the operator UI from it (`verify-npm`). Pull requests and manual runs stop there and
upload the `.tgz` and record as an artifact. For a pushed `v*` tag, after CI and the
package job, the `npm` job runs in the `npm` GitHub environment with `id-token: write`,
re-checks the record against the downloaded `.tgz` (`check-npm`) and publishes exactly
that file with `npm publish FILE --access public`, using npm trusted publishing (OIDC)
with provenance and no stored token. A rerun publishes nothing when `npm view` shows the
same `integrity` and fails on a version that holds other content. The GitHub Release job
then attaches `npm-package.json`.

The npmjs.com side is configured by the maintainer, not by the workflow: a trusted
publisher for `@chrisbanes/cab` (repository `chrisbanes/cab`, workflow `release.yml`,
environment `npm`), optionally with required reviewers on the `npm` environment. If npm
needs the package to exist before a trusted publisher can be added, the first version is a
one-time maintainer bootstrap. No version has been published, and a tag push is the
publication. Rerun a failed publish with "Re-run failed jobs": a full rerun packs again,
and the publish check passes only if the registry's integrity matches the new bytes.
