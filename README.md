# MemberJunction CI (`MemberJunction/mj-ci`)

Shared reusable GitHub Actions workflows, composite actions, Renovate presets, and security/static CI guards for the MemberJunction Open App (`bizapps-*`) estate.

> **Supply-chain tier:** This repository is Tier-0 infrastructure. `main` requires >=2 approving `CODEOWNERS` reviews, linear history, and passing self-tests. Release tags (`v*`) are immutable.

## Quick Catalog

### Composite Actions (`actions/`)

| Action | Purpose |
|---|---|
| `actions/open-app-setup` | Unified `next` / `published` install, content-addressed pnpm store key, `mj-dist` + upstream Layer 0-4 `<repo>-dist` hydration with strict `dist-manifest.json` provenance matching, and optional read-only `SIBLING_READ_APP_*` cloning for non-public siblings. |
| `actions/turbo-cache-setup` | Runs `check-turbo-cache-env.mjs` preflight, restores read-only `turbo-v1-<os>-` and `turbo-test-v1-<os>-` GHA seeds, and configures safe remote-cache env wiring. Never invoked by `pull_request_target` workflows. |
| `actions/publish-open-app` | Clean publish build (**no remote cache**, **no hydrated `dist/`**), npm OIDC trusted publishing, dist-tag verification, tag push, release back-merge PR, and `next` changeset cleanup. Runs inside the caller's own `.github/workflows/publish.yml` job. |

### Reusable Workflows (`.github/workflows/`)

| Workflow | Purpose |
|---|---|
| `reusable-build-test.yml` | Builds and tests an Open App with `open-app-setup` + `turbo-cache-setup`, `environment:` support on trusted runs, single-clause `pull_request` Turbo guard, and optional `<repo>-dist` + `dist-manifest.json` artifact publishing. |
| `reusable-changes.yml` | Migration naming, EntityField Sequence guard, `spDeleteUnneededEntityFields` guard, migration changeset check, migration immutability, script references, T-SQL syntax parse, and optional FK index check. |
| `reusable-caret-pins.yml` | Advisory caret-pin dependency range check (`check-caret-pins.mjs`). |
| `reusable-repo-checks.yml` | Dependency model, `outOfOrder: true` guard, release seed checks, and static `MJ_DEV_AUTH_ENABLED` deployable-config guard. |
| `reusable-backport.yml` | Cherry-picks merged PRs from `next` to `lts/X.Y` branches. Strictly isolated: **no** release App private key, **no** Turbo write secrets, **no** `turbo-cache-setup`, **no** cache saves, **no** PR-head checkout. |
| `reusable-release-lines-gates.yml` | `lines: record`, `lines: backport or edge-only`, `lines: on next first`, `lines: migrations`, and `lines: mj pin`. |
| `reusable-release-readiness.yml` | `rr: changesets`, `rr: minor bump`, `rr: metadata shipped`, `rr: pg counterparts`, `rr: release base current`, `rr: migration immutability`, and `rr: packages on npm`. |
| `reusable-version.yml` | Maintains Changesets "Version Packages" PRs inside the exact-branch `release-ops` environment. |
| `reusable-pg-migrations.yml` | Ratchet-friendly PostgreSQL migration parity & fresh-PG-apply workflow. |
| `reusable-playwright-smoke.yml` | Zero-boilerplate metadata-driven UI smoke using loopback-only `MJ_DEV_AUTH_ENABLED=true` + `EXPLORER_AUTH_TYPE=local`, asserting zero `pageerror`, zero `console.error`, zero GraphQL/HTTP >=400, and axe-core WCAG 2.1 AA scan. *(Requires caller/harness server-boot wiring for MJAPI + Explorer before Phase 1 enablement; fails loudly if unreachable.)* |

### Security & Governance Scripts (`scripts/`)

| Script | Purpose |
|---|---|
| `scripts/check-inner-action-pins.mjs` | Fails if any reusable workflow references `MemberJunction/mj-ci/actions/*` via `./`, tag, or branch instead of a 40-char hex commit SHA. |
| `scripts/check-turbo-cache-coverage.mjs` | Enforces single-clause `pull_request` guards and bans `pull_request_target` workflows from naming any Turbo write secret (`TURBO_TOKEN`, `TURBO_REMOTE_CACHE_SIGNATURE_KEY`, `BIZAPPS_TURBO_TOKEN`, `BIZAPPS_TURBO_SIGNATURE_KEY`). |
| `scripts/check-app-key-isolation.mjs` | Fails if `APP_PRIVATE_KEY` appears in any PR-reachable, backport, or `open-app-setup` file. |
| `scripts/sync-repo-environments.mjs` | Idempotent `gh api` tool provisioning `ci-cache-write`, `release-ops`, and `npm-publish` environments with **exact branches** (`next`, `main`, `lts/6.1`, `lts/6.2` — rejects `lts/**` wildcards). Supports `--dry-run`. |
| `scripts/check-turbo-cache-env.mjs` | Preflight validating Turbo token / team / signing-key coherence. |
| `scripts/store-key.mjs` | Content-addressed pnpm store key generator (mirrors `MemberJunction/MJ`). |

## Usage & SHA Pinning

Always pin callers to a **full 40-character commit SHA** with a version comment:

```yaml
jobs:
  build:
    uses: MemberJunction/mj-ci/.github/workflows/reusable-build-test.yml@<40-char-sha> # v1.0.1
    secrets:
      BIZAPPS_TURBO_TOKEN: ${{ github.event_name != 'pull_request' && secrets.BIZAPPS_TURBO_TOKEN || '' }}
      BIZAPPS_TURBO_SIGNATURE_KEY: ${{ github.event_name != 'pull_request' && secrets.BIZAPPS_TURBO_SIGNATURE_KEY || '' }}
```

> **Important (`environment:` vs `workflow_call` secrets):** GitHub Actions evaluates a caller's `secrets:` mapping *before* the reusable job enters its `environment:`.
> - For **`reusable-build-test.yml`**, store `BIZAPPS_TURBO_TOKEN` and `BIZAPPS_TURBO_SIGNATURE_KEY` as **repository/org-level secrets** and pass them with the exact single-clause `pull_request` guard above (`environment: ci-cache-write` still restricts trusted non-PR runs to exact branches).
> - For **`reusable-version.yml`** (trusted non-PR only — never PR-reachable), store `APP_PRIVATE_KEY` inside the exact-branch `release-ops` environment and call it with `secrets: inherit`.

For npm publishing, keep the `publish` job directly inside the caller's `.github/workflows/publish.yml` with `permissions: { id-token: write, contents: write }` and invoke the composite action so npm OIDC trusted-publisher entries continue to match the caller workflow filename:

```yaml
steps:
  - uses: MemberJunction/mj-ci/actions/publish-open-app@<40-char-sha> # v1.0.1
    with:
      dist-tag: ${{ needs.resolve.outputs.dist_tag }}
      back-merge-branch: ${{ needs.resolve.outputs.back_merge }}
      line: ${{ needs.resolve.outputs.line }}
```

Never use `secrets: inherit` on any `pull_request`- or `pull_request_target`-reachable workflow.

## How to Bump a Release

1. Update composite actions/scripts first (if changed) and commit them to a PR branch so they have an immutable 40-char SHA.
2. Update inner action SHAs in `.github/workflows/reusable-*.yml` to that SHA.
3. Run `npm test` locally and confirm `.github/workflows/ci.yml` passes on the PR.
4. Merge to `main` with >=2 `CODEOWNERS` approvals.
5. Tag `vX.Y.Z` on the verified commit SHA (tags are immutable).
6. Roll out to pilot repos first (`bizapps-common` -> `bizapps-tasks` -> `bizapps-accounting`) and soak before bumping the rest of the estate.
   - **Never auto-merge** bumps touching publish or release workflows/actions.
   - **Breaking change rule:** renaming any job inside a reusable workflow changes `<caller> / <called>` required status checks and requires a **major** bump (`v2.0.0`).

## Security Model

- **Turbo cache isolation:** BizApps uses a dedicated `BIZAPPS_TURBO_TEAM`, `BIZAPPS_TURBO_TOKEN`, and `BIZAPPS_TURBO_SIGNATURE_KEY` isolated from `MemberJunction/MJ`.
- **Exact-branch GitHub Environments:** `ci-cache-write`, `release-ops`, and `npm-publish` allow only exact branch names (`next`, `main`, `lts/6.1`, `lts/6.2`, `lts/6.3`, updated on line cut). No `lts/**` wildcards.
- **Credential separation:**
  - `APP_PRIVATE_KEY` is confined strictly to trusted non-PR release workflows inside `release-ops`.
  - `reusable-backport.yml` never receives `APP_PRIVATE_KEY` or Turbo write secrets.
  - Non-public sibling cloning uses a separate read-only GitHub App (`SIBLING_READ_APP_ID` / `SIBLING_READ_APP_PRIVATE_KEY`, `contents: read` + `actions: read`).
- **Clean publish builds:** `actions/publish-open-app` clears all `TURBO_*` variables and never restores remote caches or hydrated `dist/`.

## License

Copyright MemberJunction.
