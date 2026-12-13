# Dependency security

Reviewed on 2026-12-13. Run `pnpm audit` as well as `pnpm audit --prod`:
development tooling has its own attack surface. Scan each of the three
Rust lockfiles separately with `cargo audit --file <lockfile>`.

## Current status

- **JavaScript (`pnpm audit` and `pnpm audit --prod`):** 0 known
  vulnerabilities. The previously blocked Storybook `elliptic 6.6.1`
  advisory (`GHSA-848j-6mx2-7j84`), along with the webpack5 `css-what` and
  `glob 7.2.3` paths, were eliminated by migrating Storybook to
  `@storybook/nextjs-vite 11.0.5` (which removes `node-polyfill-webpack-plugin`
  and `html-webpack-plugin`). Upgrading `ultracite` to `7.12.4` dropped the
  legacy `eslint` / `cross-spawn` / `minimatch` / `glob 13` chain and bumped
  `zod`, and `pnpm-workspace.yaml` pins `terser@5` to `>=5.51.3` for
  `GHSA-6jpm-p5cq-9q44`.
- **Rust (`cargo audit` across `core/Cargo.lock`, `src-tauri/Cargo.lock`,
  `scripts/verify-updater/Cargo.lock`):** 0 vulnerabilities.
  - The previously blocked `glib 0.18.5` advisory
    ([RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
    / `GHSA-wrw7-89jp-8q8g`, Dependabot alert 1) is resolved on stable
    Tauri `2.13.1`, which brings `wry 0.58.2`, `webkit2gtk 3.1.0`,
    `gtk 0.19.0`, and `glib 0.22.11`.
  - `tokio` (`1.54.2`, `RUSTSEC-2026-0386`) and `rustix` (`1.1.6`,
    `RUSTSEC-2026-0486`) unsound advisories and yanked crate warnings are
    resolved across `core/Cargo.lock` and `src-tauri/Cargo.lock`.
  - Three informational `unmaintained` warnings remain in
    `src-tauri/Cargo.lock`: `zbus_names 4.3.3` (`RUSTSEC-2026-0371`),
    `zvariant 5.13.0` (`RUSTSEC-2026-0370`), and `zvariant_derive 5.13.0`
    (`RUSTSEC-2026-0372`), pulled in via Linux-only
    `tauri-plugin-notification` → `zbus`. No macOS desktop release or
    Docker image links them (`core/Cargo.lock` and
    `scripts/verify-updater/Cargo.lock` report 0 warnings), and `cargo audit`
    exits 0.

## Reviewed CodeQL alerts

- **Alerts 38–42:** Reviewed as false positives: their fixed nonces exist
  only in `desktop_auth.rs`'s `#[cfg(test)]` module. Production
  `issue_bootstrap_nonce` fills 32 bytes using `ring::rand::SystemRandom`.
  The dismissals retain that evidence; deterministic expiry and redemption
  tests remain intact.
- **Alert 44 (`js/bad-tag-filter` at `tests/app/policy-html-scan.test.ts:333`):**
  Reviewed as a false positive: it flags a literal `"-->"` token inside the
  fuzz-test `TOKENS` corpus used to compare the linear-time HTML scanners
  against the removed legacy regexes, not a production HTML filter.
