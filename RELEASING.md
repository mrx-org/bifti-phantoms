# Releasing the packages

Each implementation is versioned on its own, independently of the format. Each one
has its own tag prefix, so the tags never collide with each other or with the
format's `v*` tags:

| Package | Published to | Tag | Triggered by |
|---------|--------------|-----|--------------|
| Python `bifti` | [PyPI](https://pypi.org/project/bifti/) | `python-v<version>` | pushing the tag |
| Rust `bifti` | [crates.io](https://crates.io/crates/bifti) | `rust-v<version>` | pushing the tag |
| TypeScript `@mrx-org/bifti` | [npm](https://www.npmjs.com/package/@mrx-org/bifti) | `typescript-v<version>` | pushing the tag |
| Julia `BiftiPhantoms` | [General registry](https://juliahub.com/ui/Packages/General/BiftiPhantoms) | `BiftiPhantoms-v<version>` | a `@JuliaRegistrator` comment; see [its README](julia/BiftiPhantoms/README.md#releasing) |
| MATLAB / Octave | not published; version in [`Contents.m`](matlab/+bifti/Contents.m), changes in [`CHANGELOG.md`](matlab/CHANGELOG.md) | - | - |

## Python, Rust and TypeScript

1. Bump `version` in [`python/bifti/pyproject.toml`](python/bifti/pyproject.toml),
   [`rust/bifti/Cargo.toml`](rust/bifti/Cargo.toml) or
   [`typescript/package.json`](typescript/package.json) (semver; while `0.x`, a minor
   bump marks a breaking change) and add its section to the package's `CHANGELOG.md`
   ([Python](python/bifti/CHANGELOG.md), [Rust](rust/bifti/CHANGELOG.md),
   [TypeScript](typescript/CHANGELOG.md)). For Python, run `uv lock` so `uv.lock` picks
   up the new version. Merge to `main` with the Test workflow green.
2. Tag that commit on `main` and push the tag:
   ```sh
   git tag python-v1.0.1   # or rust-v0.1.1, typescript-v0.1.1
   git push origin python-v1.0.1
   ```
3. The [Python](.github/workflows/release-python.yml),
   [Rust](.github/workflows/release-rust.yml) or
   [TypeScript](.github/workflows/release-typescript.yml) release workflow checks the
   tag against the version in the manifest, runs the tests, publishes the package and
   creates the matching GitHub release. If the tag and the version do not match, nothing
   is published: delete the tag (`git push --delete origin <tag>`), fix it and tag again.
   A TypeScript prerelease (`typescript-v0.2.0-rc.1`) is published under the npm
   dist-tag `next`, so `npm install` keeps getting the latest stable version.

A published version can never be uploaded again, on any registry. A broken
release is fixed by publishing a new version and yanking (npm: deprecating) the broken one.

## One-time setup

All three registries use Trusted Publishing: the workflow proves its identity to the
registry with a short-lived GitHub OIDC token, so the repository stores no API
tokens. This needs, once:

**GitHub:** under *Settings → Environments*, create the environments `pypi`,
`crates-io` and `npm`. Optionally restrict them to tags matching `python-v*` /
`rust-v*` / `typescript-v*`, or add required reviewers so every release needs a manual
approval.

**PyPI:** a project can be set up before its first upload. Log in to PyPI, open
*Your projects → Publishing → Add a new pending publisher* and enter:

| Field | Value |
|-------|-------|
| PyPI project name | `bifti` |
| Owner | `mrx-org` |
| Repository name | `bifti-phantoms` |
| Workflow name | `release-python.yml` |
| Environment name | `pypi` |

The first `python-v*` tag then creates the project.

**crates.io:** a trusted publisher can only be added to a crate that already
exists, so publish the first version by hand, from a clean checkout of the tagged
commit:

```sh
cd rust/bifti
cargo login          # paste an API token from https://crates.io/settings/tokens
cargo publish
```

Then, on the crate's page under *Settings → Trusted Publishing*, add a GitHub
publisher with owner `mrx-org`, repository `bifti-phantoms`, workflow
`release-rust.yml` and environment `crates-io`. Every later `rust-v*` tag then
publishes through CI. (If you also push the first version's tag, its `publish` job
fails because that version already exists; that failure is expected and harmless.) The crate settings can also
enforce Trusted Publishing only, rejecting uploads with API tokens.

**npm:** the package is scoped to the npm organization `mrx-org`, so create it first
(free for public packages): on npmjs.com, *Add Organization*, name `mrx-org`. Like
crates.io, npm can only trust a publisher for a package that exists, so publish the
first version by hand, from a clean checkout of the tagged commit:

```sh
cd typescript
pnpm install --frozen-lockfile && pnpm check && pnpm test && pnpm build
npm login            # an account that is a member of the mrx-org organization
npm publish          # publishConfig makes it public
```

Then, on the package's page under *Settings → Trusted Publisher*, choose *GitHub
Actions* and enter owner `mrx-org`, repository `bifti-phantoms`, workflow
`release-typescript.yml` and environment `npm`. Every later `typescript-v*` tag then
publishes through CI. (If you also push the first version's tag, its `publish` job
fails because that version already exists; that failure is expected and harmless.)
Under *Settings → Publishing access*, *Require two-factor authentication and disallow
tokens* then rejects every upload that does not come from the workflow.

Add the other maintainers as owners on every registry
(`cargo owner --add github:mrx-org:<team>` for a GitHub team on crates.io; members of
the `mrx-org` npm organization for npm), so the packages do not depend on one account.
