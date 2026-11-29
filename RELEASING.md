# Releasing @zevsight/node

Releases run from GitHub Actions, never from a laptop: Actions → **Release**
→ **Run workflow**, choose the bump (patch, minor, major). Or:

```sh
gh workflow run release.yml -f bump=patch
gh workflow run release.yml -f dry-run=true   # gate and pack only
```

The workflow builds, typechecks and tests; bumps the version; publishes to
npm with a provenance statement; then commits the new version and pushes a
`v<version>` tag. npm trusts the workflow directly (Trusted Publishing), so
no npm token exists anywhere and npm never asks for a one-time code.

## One-time setup

### 1. The first version is published by hand

npm only lets you add a trusted publisher to a package that already exists,
so `0.1.0` goes out once from a machine logged in to the npm account that
owns the `@zevsight` scope:

```sh
npm login                      # the account (or org member) that owns @zevsight
npm ci && npm run build && npm test
npm publish --access public    # publishes 0.1.0
git tag v0.1.0 && git push origin v0.1.0
```

If `@zevsight` doesn't exist yet on npm, create the organization first
(npmjs.com → your avatar → Add Organization → `zevsight`, free plan for
public packages).

### 2. Create the `npm` environment

GitHub → this repository → **Settings → Environments → New environment**,
named `npm`. Optionally add yourself as a required reviewer, so every
release waits for your approval before it publishes.

### 3. Add the trusted publisher on npm

npmjs.com → `@zevsight/node` → **Settings → Trusted publishing → GitHub
Actions**:

| Field | Value |
| --- | --- |
| Organization or user | `zevop` |
| Repository | `zevsight-node` |
| Workflow filename | `release.yml` |
| Environment name | `npm` |

After the first release from the workflow succeeds, set the package's
**Publishing access** to "Require two-factor authentication and disallow
tokens". The workflow keeps working, and nobody can publish with a stolen
token.
