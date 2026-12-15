# AGENTS.md

This file provides guidance to AI coding agents (Claude Code, Codex, and similar tools) when working with code in this repository. It is the single canonical agent guide — `CLAUDE.md` is just an `@AGENTS.md` import so Claude Code picks it up; edit this file, not that one.

## Release preparation

See [docs/RELEASING.md](docs/RELEASING.md). Use `pnpm release:prepare <version>`
on a reviewed PR branch; keep package.json, Cargo.toml and Cargo.lock aligned.
The release workflow consumes an existing tag on main and leaves desktop
assets in a draft. Each macOS build job packs the updater archive from the
bundle it verified, signs it there and records its SHA-256 in
`build-evidence.json` (`scripts/stage-updater-archive.mjs`); assembly and the
draft check refuse a draft asset with any other digest. Never sign an asset
downloaded from the draft. macOS requires 13.5+; v0.1.2 uses the frozen legacy feed,
while later releases use latest-v2.json. v0.2.0 was prepared but never
released: v0.1.2 is the last release, and the next is v0.3.0, the first on
the Rust backend. The draft's body is the CHANGELOG.md section above its
`[//]: # (release-notes-end)` line, under GitHub's 125,000 characters. Do
not auto-publish releases or bypass the macos-signing reviewer gate. `pnpm test:release` requires first building the
small locked verifier in scripts/verify-updater. The bump needs no parity
re-recording: extractors write package.json's version as `<APP_VERSION>`
and the Rust replays substitute it back (`extract-bundles-cases.mjs`,
`extract-leftovers-cases.mjs`). `pnpm test:release` fails if any file under
`core/tests/fixtures/` or `core/src/server/*.json` records the version as
written.

## Commands

```bash
pnpm install           # requires Node 24+ and <27 (see `engines` in package.json) and pnpm 11 (see `packageManager`)
pnpm dev               # http://localhost:3000
pnpm build             # production build
pnpm start             # serve the production build
pnpm lint              # Ultracite (Biome) — lint + format check
pnpm lint:fix          # Ultracite auto-fix (safe rules only)
pnpm typecheck         # TypeScript without emitting files
pnpm test              # focused node:test suite
pnpm test:e2e          # Playwright browser suite
pnpm lint:i18n         # check locales/*.json key parity against en.json
```

TypeScript 7 uses a native compiler and no longer exposes the JavaScript
compiler API. `next.config.js` enables `experimental.useTypeScriptCli` so
Next.js builds use the installed compiler CLI. Keep this enabled and keep build-time type
checking on. Source-analysis tools should use a separate parser, as the
translation scanner does, instead of importing the `typescript` API.

A `justfile` wraps these plus the workflows that are otherwise multi-step
or easy to get wrong — `just tauri-dev`, `just docker`, `just visual`,
`just test-all`. Run `just --list` for the set; `just` is optional, every
recipe is a thin shell over the same pnpm scripts. Note `just lint` runs
lint + typecheck + `lint:i18n` (what CI's `quality` job runs), which is
one command more than `pnpm lint`.

The repo enforces the pnpm version in `package.json`'s `packageManager` field
and ships a `pnpm-lock.yaml` / `pnpm-workspace.yaml`.
Every workflow that installs dependencies runs
`pnpm install --frozen-lockfile`. Using `npm` locally will mostly work
against the pnpm lockfile but is unsupported and risks drift.

Docker (production): first configure `AUDITOR_ADMIN_TOKEN` in `.env` (see [secure deployment](docs/SECURE_DEPLOYMENT.md)), then `docker compose up --build -d`. Docker requires authentication for private pages and APIs even when host port publishing is loopback-only. By default the SQLite DB lives in a Docker-managed **named volume** (`privacytracker-data`), so data survives rebuilds and the container's non-root `audit` user (uid 100 / gid 101) can write it on any host with no setup. Back it up with `docker compose cp web:/app/data ./data-backup`. This is a change from the old `./data` bind mount, which broke on a fresh Linux host: Docker auto-creates the bind source as `root:root`, uid 100 can't create `privacy.db`, and `lib/db.ts` throws `SQLITE_CANTOPEN` (macOS Docker Desktop hid this by uid-mapping bind mounts). If you'd rather keep the DB on the host at `./data/privacy.db`, layer on `docker-compose.bind-mount.yml` after the one-time `mkdir -p data && sudo chown 100:101 data`: `docker compose -f docker-compose.yml -f docker-compose.bind-mount.yml up --build -d`. The `compose-smoke` CI job exercises both paths (and asserts `/fonts/InterVariable.woff2` + `/brand-icon.png` actually serve — the runtime image must copy `public/`). Since the Docker cutover (Phase 6, batch 6b) the image runs the Rust server, `pt-core serve --host 0.0.0.0 --site /app/site`, on Alpine: about 56 MB, with no Node, no `node_modules` and `tzdata` so a `TZ` zone name still works. The Dockerfile's `BACKEND` build argument picks the runtime stage, and `node` builds the `next start` image, kept as the rollback until v0.3.0 has shipped (`PRIVACYTRACKER_BACKEND=node` in `.env` for compose; `backend: node` in `release.yml` for published images). Both open the same volume as the same user, pinned to 100:101 in the Rust stage, and answer the same busybox `wget` healthcheck, which is why the three compose files did not change. `container-smoke` builds and boots both, checks that the Rust image carries no Node, ships its five notices under `/app/third-party/` and serves the OCR assets from `site/public/ocr/`, and logs in over TLS through the Caddy example expecting a `Secure` cookie. The core is built with `cargo auditable`, which embeds its dependency list so Trivy and the SBOM still see the Rust crates. `core/THIRD-PARTY-RUST.md` is the image's crate list, regenerated by `pnpm notices:rust` with the desktop one, and CI diffs both. Only releases reach the public image: `docker-publish.yml` called from `release.yml` on a `v*` tag publishes `ghcr.io/privacykey/privacytracker` with the version tag, plus `<major>.<minor>` and `latest` for a final release (a prerelease gets its version tag only), while a push to main publishes `edge` and `sha-<commit>` to the private `ghcr.io/privacykey/privacytracker-edge`, where `pr-preview.yml` pushes `pr-<n>` too. `scripts/docker-image.mjs` makes that choice (pinned by `tests/release/docker-image.test.mjs`). GHCR visibility is per package, not per tag, so never point main or previews at the public package.

The test suite is intentionally small and focused (`pnpm test`). Container healthchecks hit `GET /api/ready` (DB reachable + data directory writable). `GET /api/health` stays as the simpler liveness probe for uptime checks.

Separate Python companion script in `scripts/ios-app-import/` (stdlib-only, Python 3.9+): `python3 scripts/ios-app-import/export_ios_apps.py --mode backup|device`. It is *not* wired into the Node app — it produces a `.txt`/`.csv` that the user feeds back into the web onboarding flow.

## Dependency updates (Renovate, not Dependabot)

Dependency bumps are driven by **Renovate**, not Dependabot — `.github/dependabot.yml` was removed because its pnpm support left `pnpm-lock.yaml` stale (needing a manual regen) and it fanned each ecosystem out into separate, mutually-conflicting PRs. Renovate regenerates the lockfile natively and, per `renovate.json`, bundles every **non-major** update across all four ecosystems (npm, cargo, docker, github-actions) into a **single** PR on a stable branch. A `customManagers` regex additionally treats the Dockerfile's `ARG PNPM_VERSION` as the npm `pnpm` package, so the Docker pnpm pin rides in that same PR instead of drifting from `packageManager` (which is what happened in PR #125). **Major** upgrades are held on the Dependency Dashboard issue (`dependencyDashboardApproval`) for one-at-a-time review — tick one there to let Renovate raise its PR. Do NOT reintroduce a `dependabot.yml`; that would duplicate Renovate's PRs.

Activation is via the hosted **Mend Renovate GitHub App**, which reads `renovate.json` (it extends the shared org preset [`github>privacykey/renovate-config`](https://github.com/privacykey/renovate-config), where the schedule, grouping, and major-approval rules now live); the app's PRs trigger CI automatically. The old self-hosted `.github/workflows/renovate.yml` workflow was removed when the app path was adopted — do not reintroduce it.

CI's `rust-check` job ends with `cargo audit` over the three Rust lockfiles
(`core/`, `src-tauri/`, `scripts/verify-updater/`). A published RustSec
advisory for a pinned crate fails the job; unmaintained, unsound and
yanked warnings do not. Each lockfile resolves on its own, and the desktop
shell compiles the core under `src-tauri/Cargo.lock`, so a fix in one lock
does not reach the others. The advisory database is fetched fresh, so a
new advisory can turn the check red on an unrelated PR. Fix it with
`cargo update -p <crate> --precise <fixed> --manifest-path <dir>/Cargo.toml`,
keep the lock diff to that crate and what it requires, and run
`pnpm notices:rust`.
`cargo-audit` is pinned by `CARGO_AUDIT_VERSION` in `ci.yml`, which Renovate
tracks.

## Repo settings drift check

`scripts/audit-github-settings.mjs` (`pnpm audit:repo-settings`) is a
**read-only** check that the repo's GitHub settings still match intent —
branch protection on `main`, required checks (`quality`, `rust-check`, `container-smoke`, `e2e-rust`),
macOS signing reviewers/tag restrictions, secret scanning, Dependabot alerts, CodeQL. `.github/workflows/repo-settings-audit.yml`
runs it weekly and writes the report to the job summary.

Two things to know before trusting a green run: the cron leg is **advisory**
(it always exits 0 — use the `workflow_dispatch` run with `strict: true` for
a hard pass/fail), and without a `REPO_AUDIT_TOKEN` secret the branch-protection
half is *unreadable* rather than *passing*, because `GITHUB_TOKEN` lacks
repo-admin scope for that endpoint. A fine-grained PAT with
`administration:read` fixes it; same rationale as `RENOVATE_TOKEN`.

`pnpm screenshots` (`scripts/capture-screenshots.mjs`) captures a
consistent set of UI screenshots into `docs/screenshots/` — the apps
grid, an app detail page, the dashboard's risk sections, the privacy map,
and a phone-width shot. Output is **gitignored**: the images are for
docs, issues, and release notes, not the repo. It needs a production
build served on :3001 with a **disposable** data dir, because it calls
`/api/reset` and seeds the canned demo fixture (never real data). The
script disables the coachmark tour before capturing; without that the
dashboard shot is a dimmed spotlight overlay. Two capture quirks are
commented in the script: `scrollIntoViewIfNeeded()` no-ops when the
target is already partly visible (hence the dashboard's explicit scroll
offset past the first-run checklist), and the phone shot is taken at the
top of the page because mid-scroll the sort pills bleed through the
translucent nav.

Contributor-facing docs (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`,
`SUPPORT.md`, `CHANGELOG.md`, `.github/PULL_REQUEST_TEMPLATE.md`,
`.github/CODEOWNERS`) are the human counterpart to this file. Keep
CONTRIBUTING's command table in sync with the Commands section above, and
add a `CHANGELOG.md` entry under `## [Unreleased]` for anything a user
would notice.

## Architecture

This is a Next.js 16 App Router app (TypeScript, React 19) backed by a single local SQLite file. All scraping, parsing, diffing, and AI calls happen server-side inside API routes that import helpers from `lib/`. End-to-end workflow diagrams (system map, import/delete/sync/wayback flows, gate chain) with known weak points marked live in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Data flow (the core loop)

1. **Search** (`lib/scraper.ts` → `searchAppsByName`) hits the iTunes Search API to turn user-typed app names into candidate App Store URLs.
2. **Scrape** (`lib/scraper.ts` → `fetchAndParseApp`) downloads the App Store HTML and extracts the `<script id="serialized-server-data">` JSON blob. Apple wraps the payload as `{ data: [...], userTokenHash }` — always unwrap via `Array.isArray(raw) ? raw : raw.data`.
3. **Parse** walks `data[0].data.shelfMapping.privacyTypes.items` first, then falls back to `privacyHeader.seeAllAction.pageData.shelves` (which may still use the legacy `purposes → categories` nesting and must be flattened), then finally generic `pageData.shelves`.
4. **Persist** writes to SQLite as a flat tree: `apps → privacy_types → privacy_categories`. The old `privacy_purposes` table is kept only for migration safety — *do not populate it*.
5. **Snapshot + diff** (`lib/changelog.ts`) rebuilds a `PrivacyTypeSnapshot[]` from the DB *after* the write, diffs it against the previous snapshot, stores both the JSON snapshot and the human-readable change list in `privacy_snapshots`, and bumps `apps.changeCount` when changes exist.
6. **Notify**: when the diff found changes, the same commit inserts the bell row that the bell UI (`/api/notifications`) polls, and once the commit has landed `fireWebhookIfConfigured` (`lib/notifications.ts`) posts the immediate webhook if one is set to "Each change". Quiet hours defer the bell row (`not_before`), never the post. The daily and weekly webhook summaries read the same rows from the 30-minute tick. Not every bell row is a privacy change: `lib/notifications.ts` also writes system notices and the App Store version update (`createVersionUpdateNotification`), which `versionUpdateNotificationsEnabled` gates on the stored `notification_prefs` blob's `versionUpdates`, **off by default** (`DEFAULT_NOTIFICATION_PREFS`; mirrored by `core/src/server/content_meta.json` and `notification_type_enabled` in `user_content.rs`, which `core/src/scrape/notify.rs` asks before the dedupe read). Off means no row, not a hidden one: the version still lands on the app row, its snapshot and the Activity log. Every kind and every switch belongs to one of three groups, `privacy`, `app_updates` or `activity` (`notificationKindGroup`, `NOTIFICATION_TYPE_GROUP`), which the bell's filter, the Stats Recent Changes filter, the Mute panel and the grouped Settings list all read, and `NOTIFICATION_PRESETS` are whole-set shortcuts over the switches (`recommended` is `DEFAULT_NOTIFICATION_PREFS`); an app update must never be grouped with privacy changes. The bell labels every row with `describeNotificationKind` (`lib/notification-prefs.ts`, client-safe), renders an app update from its version fields rather than as "1 change detected", mutes a type in place through the same `PUT /api/notification-prefs` Settings uses, and `POST /api/notifications {action: 'clear'}` deletes every row (`clearAllNotifications`; `library_writes.rs`), digest sources included. The desktop toast (`src-tauri/src/notifications.rs`) reads a non-diff row's description instead of counting it as a privacy change. The device menu's last row links to Settings → Devices.
7. **Summarize policy** (`lib/privacy-policy.ts`) optionally follows the developer privacy-policy link, hashes the text, and — if the hash changed and an AI provider is configured — regenerates a structured `summary_json` keyed by the lenses in `POLICY_TOPIC_GUIDES` (collection_scope, ads_marketing, third_party_sharing, etc.). Long documents are split into ~12k-char chunks for small/local models (`providerLikelyNeedsChunking`). What one policy can cost is bounded on both backends: a fetch keeps at most `MAX_POLICY_SOURCE_CHARS` (300,000) of the extracted text and logs `fetch:truncated` when it cut; one summary makes at most `MAX_SUMMARY_CHUNKS` (120) chunk calls, and a longer stored text fails as `analysis_error` (`chunk-budget` in the run log) before the first call; `PolicySyncOptions.signal` stops a summarise between provider calls and aborts the call in flight, the regenerate route aborts it when the browser disconnects or cancels the stream, and the chunk notes already stored are reused by the next run. `privacy_policy_versions` keeps the newest 20 rows and 8 MiB of text per app (`prunePolicyVersions` in `lib/policy-versions.ts`; the row just written always stays). Save Page Now is asked only when no capture from the last 45 days is known, whether found by the availability lookup or already linked to the version, and the version keeps its newest known capture linked. Mirrors: `core/src/policy/source.rs`, `core/src/server/policy_summary.rs`, `core/src/server/policy_store.rs`; on the Rust server a cancelled stream finishes the call in flight and stops before the next. Every fetch leaves a `privacy_snapshots` row on the History timeline (`appendPolicyChangeEntry`), but only a `changed` event may carry `changes_detected = 1` and raise a bell notification (via `createNotification`, which also feeds the webhooks), and only while `flag.notifications.types.policy_updates` is on (default off). `first`, `same` and `error` events are timeline-only, and an unusable body never replaces the stored hash or text.

Re-syncs call the same `fetchAndParseApp(url, resync=true)` path, which is what produces change notifications.

### Feature flags (round 3 — v0.1.0)

Every user-facing surface is gated by the focus system: audience (`self` /
`loved_one` / `guardian`) × goals (`monitor`, `cleanup`, `minimal`,
plus an `accessibility` modifier). Defaults flow through a layered
resolver — hard default → audience rule → goal rule → accessibility
modifier → runtime-environment (Tauri) → dependency check → user
override (final word).

**Onboarding captures focus directly (multi-select).** The `/welcome` +
settings editor is `FocusPurposeForm` (rendered via `WelcomeSplash` and
`FocusEditForm`). It is multi-select, not a single "purpose":
- **Goal tiles** map 1:1 to goal booleans — *Monitor my apps* → `monitor`,
  *Clean up my phone* → `cleanup`. The *Help a friend* tile is NOT a goal;
  it sets `audience = loved_one` and stays in lockstep with the audience
  control. `monitor`/`cleanup` re-key the old `understand`/`declutter`
  bundles unchanged (`GOAL_RULES.monitor` == the old understand 8 flags,
  `GOAL_RULES.cleanup` == the old declutter 16).
- **"Who's this for?"** is a visible 3-up segmented control (Me / Someone
  else / A child = `self` / `loved_one` / `guardian`); *A child* (guardian)
  is reachable only here and reveals the child-age band picker.
- **"Keep it simple"** is the `minimal` presentation modifier. It retains
  Monitor/Cleanup goals, their tools, notifications and task opt-ins. It reduces
  dashboard density and diagnostic detail. Comparison, shortlist and guided
  cleanup default off and are enabled by Cleanup or Helping someone (guardian
  also enables guided review); explicit feature overrides still win.
- **No silent default:** selecting no tiles is a VALID empty baseline that
  resolves to the hard-default surface — `/api/focus` and `activeGoalsFrom`
  no longer force `monitor` on. (Pinned by `tests/app/focus-workflow.test.ts`
  and `tests/app/feature-flags.test.ts`.)
- **`FeatureToggleRow`** (`app/components/FeatureToggleRow.tsx`) is a curated
  row of ~6 WIRED per-feature toggles under the tiles. It reads resolved
  values from `GET /api/feature-flags` and writes USER OVERRIDES via
  `POST`/`DELETE /api/feature-flags/overrides` — overrides win last in the
  resolver, so a toggle here beats whatever the goals set (round-trip pinned
  by `tests/app/feature-flag-overrides-route.test.ts`). In **onboarding**
  it renders inside a collapsed `<details class="focus-purpose-advanced">`
  ("Advanced: fine-tune individual features"); in **settings** it stays
  expanded. The disclosure exists because six always-open toggles pushed
  the primary CTA off a phone screen — keep it collapsed by default.
- **Post-onboarding guide: exactly one.** The `TaskList` checklist is the
  primary guide and is always on; `flag.onboarding.coachmark_tour` now
  defaults **off** (it used to be `on`, so a new user landed on a dimmed
  dashboard with a tour whose first step pointed at the checklist behind
  it). It stays user-overridable — don't re-enable the default without
  removing the checklist.
- **AI summaries default to `disabled`.** The wizard's provider state
  starts at `"disabled"` and a stored `"disabled"` is honoured on load
  (there used to be a remap back to `"openai"`, which made the opt-out
  unrepresentable). "Save & generate" is disabled until the provider's
  fields validate — `aiSettingsComplete` in `lib/use-onboard-wizard.ts` is
  the single source of truth, shared with the "Test connection" button
  (consumed by `onboard/Step5AiSummaries.tsx`).
- First-run acceptance across the five audiences (monitor / cleanup /
  loved_one / guardian+age-band / no-goals) plus the disclosure and
  sticky-CTA contracts is pinned by `tests/e2e/onboarding-personas.spec.ts`.

The read-only `describePurpose` (`lib/onboarding-purpose.ts`) is the one-way
bridge that collapses a stored focus back to a single tile label
(`monitor` / `cleanup` / `help` / `guardian` / `custom`) for display surfaces
(`YourFocusCard`, the `HomeView` FocusStrip, `FocusPreviewBanner`).
`resolvePurposeSelection` turns the form's multi-select state into the
persisted focus + follow-up task opt-ins.

**Four-module split** (don't break this — Next 16 enforces it):

- `lib/feature-flag-rules.ts` — server-safe types + sparse rule tables (`HARD_DEFAULTS`, `AUDIENCE_RULES`, `GOAL_RULES`, `ACCESSIBILITY_RULES`, `FLAG_DEPENDENCIES`, `TOUR_STEPS`). Pure data + helpers.
- `lib/feature-flags.ts` — server-safe resolver (`resolveFlag`, `setResolverContext`, override mutators, cache accessors). NO React imports.
- `lib/feature-flags-server.ts` — `'server-only'`: `getResolverContextFromDb`, `resolveFlagFromDb`. Pulls focus state + overrides via `lib/feature-flag-storage.ts`.
- `lib/feature-flag-storage.ts` — SQLite reads/writes via `better-sqlite3`. Exports the 7-function CRUD plus quarantine helpers.

**Client components never touch the resolver.** They read resolved values
from `GET /api/feature-flags` through `lib/use-flag-bundle.ts` — one
shared, cached fetch per page load however many components ask. There
used to be a fifth module, `lib/feature-flags-hooks.ts`, exporting
`useFlag` / `useFocus` over `useSyncExternalStore`; it was deleted
because **nothing primes the resolver context in the browser**, so it
answered every call with `HARD_DEFAULTS[key]` and silently ignored both
focus rules and user overrides. Pick the hook by what a wrong first
paint costs:

- `useFlagBundle` / `useFlagValues` / `useResolvedFlag` — `null` until
  the fetch lands, then fail **closed**. For gates where showing the
  surface wrongly is the bug (`DataLabelHint`, `InfoTooltip`,
  `SocialShareModal`, `RequireFlagGate`): hold render rather than paint
  and retract.
- `useFlagValuesWithDefaults` — seeds `HARD_DEFAULTS`, never `null`,
  keeps them if the fetch fails. For the many inline section gates
  (`{flagOn && <section/>}`) whose default is `on` and whose rules only
  subtract. The operative reason is the failure path, not the first
  paint: `AppChrome` already holds the whole tree until the bundle
  settles, but it renders anyway when the bundle can't be READ (its own
  chrome flags fail open) — so a fail-closed read there would hand the
  user a Settings page with every card missing. It also keeps late
  mounts steady, since the bundle cache has a 30 s TTL and
  `clearFlagBundleCache()` drops it outright.

While `AppChrome` holds the tree it is not blank: it paints a neutral
shell (`app/components/LoadingShell.tsx`): the skip link, a nav skeleton
with the brand link and grey bars on routes that render a nav, and an
`aria-busy` page skeleton. Page loaders use the same skeletons for their
own holds. Keep both free of anything a flag or a read decides; a
skeleton that shows a flag-gated link reintroduces the paint-and-retract
the hold exists to prevent. `DeviceScopeProvider` sits above the hold so
the scope read runs alongside the flag read (`tests/e2e/loading-shell.spec.ts`).

**The nav reads its own flags and app count; pages pass neither.** `Nav`
reads `useFlagSnapshot()` (the last fetched bundle, synchronously, failing
open) and `useNavAppCount()` (`lib/use-nav-app-count.ts`, a module-level
store keyed by device scope). Both outlive the page, so a client
navigation paints the same links and badge as the page before. The
badge is the grid's "N apps tracked" (`trackedAppCount` in
`lib/device-scope.ts`); the grid writes it through `primeNavAppCount`,
and anything that adds or removes apps calls `invalidateNavAppCount()`.
The `appCount` and `flags` props exist for Storybook only: per-page
props are how the badge used to read 201 on Home and 206 on Apps, blink
on every navigation, and how the dashboard alone hid flag-gated links.
For the same reason a loader holding its page renders the real `<Nav />`
over its page skeleton, not `NavSkeleton`; only `AppChrome`'s first-load
hold, before any bundle exists, uses the skeleton. Pinned by the badge
test in `tests/e2e/device-scope.spec.ts`.

`useFlagValues*` return RAW values — required for tri-state flags such
as `flag.detail.annotations_sidebar` and `flag.devopts.advanced_accordion`
(`on | off | collapsed`), where a boolean read collapses `collapsed`
onto `off`.

**Flag keys** are typed (`FlagKey` union); typos fail at `tsc`. Adding a flag means: (1) add the key to the union in `feature-flag-rules.ts`, (2) add a `HARD_DEFAULTS` entry, (3) add rules in the relevant tables only if behaviour differs from the default.

**Dependencies** (`FLAG_DEPENDENCIES`) turn a flag `off` while its parent is hidden; the flag's own override still wins, as it applies after. Hidden follows how clients read the parent, and `parentHidesDependents` (`lib/feature-flag-rules.ts`) is the one place that decides it: a tri-state parent (hard default `collapsed`, `isTriStateFlag`) hides its dependents only at `off`, because `collapsed` is on screen; a two-state parent hides them at anything but `on`, because Dev Options can set any flag to `collapsed` and clients read a two-state flag at `collapsed` as off. The resolver and `FocusFlagMatrix` call it, and `parent_hides_dependents` in `core/src/server/flags.rs` mirrors it. The tri-state parents are `flag.detail.a11y.panel` (→ `preference_highlights`) and `flag.detail.policy.run_log_strip` (→ `run_log_details`). `tests/app/feature-flags.test.ts` lists them, so a new tri-state parent fails it until someone checks what its dependents should do while it is `collapsed`. The rule used to be `!== "on"` for every parent, which left both dependents `off` under every focus that kept the parent at its default: the accessibility preferences saved in Settings were never highlighted, and the run log's full trace needed an override.

**Migration** (`lib/migrations/v1_feature_flags.ts`, `MIGRATION_VERSION = 2`) runs eagerly in `instrumentation.ts` (6 ordered steps: schema check → user_intent → notification_prefs → callout rename → quarantine → focus_goal_rename). The last step moves any stored `flag.focus.goal.understand`/`.declutter` keys onto `.monitor`/`.cleanup` for installs from before the re-key. Idempotent end-to-end (pinned by `tests/app/feature-flag-migration.test.ts`). There is no retry loop and no migration error UI: a failing step throws `MigrationError` before `feature_flag_migration_version` is written, `instrumentation.ts` logs the error and boots on, and the next boot simply runs the migration again. The steps before the failure keep their writes, and each attempt adds its `migration` activity rows. So a step drops a stored value it cannot use rather than throwing on it (a `notification_prefs` blob that is not a JSON object, a `user_intent` that is not an own key of `INTENT_MAP`): a throw would fail the same step at every boot, and the steps after it would never run.

**Annotations** (`annotations` table) and **audit-bundle export** (`lib/audit-bundle.ts`) sit on top of the flag system. Private notes (`visibility = 'private'`) are unconditionally excluded from exports at the SQL level — there is no force-include path.

**Kill-switch:** `flag.devopts.feature_flag_system.enabled = off` collapses every flag to its hard default. Use this if a release misbehaves; flipping it back on re-engages the rule engine without a code rollback.

Inventory + rule design: see [Feature flags](https://docs.privacytracker.privacykey.org/develop/feature-flags).

### Editable home-dashboard layout

The home dashboard at `/dashboard` reads two independent axes when deciding what to render:

1. **Capability gate** — `flag.dashboard.<id>` resolved through the focus chain. "Is this card available for your audience / goal?" Flipping it off hides the card unconditionally.
2. **Preference layer** — a `DashboardLayout` blob (`lib/dashboard-layout.ts`) stored in `app_settings` under `dashboard.layout`. Drives card order and per-card hidden state for the user. "Given the cards available to me, which order, and which hidden?"

A card paints iff `flag === 'on'` AND `!layout.hidden.includes(id)` AND (for callouts) its data predicate holds. The two axes are deliberately separate: hiding "Activity" in the editor and switching focus from `self/curious` to `loved_one/family` keeps the personal hidden choice but lets the family callouts come back on through the focus.

Focus saves reorder cards around the selected job via `layoutForFocus`, within
the focus transaction, only when audience or goal/modifier values change.
`DashboardLayout.keepFixed` is optional and defaults off; when true it preserves
order. Presets preserve this setting, and turning it off takes effect on the next
focus change. Hidden choices and capability gates remain independent.

The overview card (`FocusOverview`) does not render that preview whole.
`splitOverviewRows` in `lib/focus-overview-rows.ts` (client-safe, pinned by
`tests/app/focus-overview-rows.test.ts`) keeps every decision in progress
visible, caps the untouched starter rows at three, and puts apps whose only
state is "has unreviewed changes" behind an expand control inside the card.
It starts collapsed when the "Changes to review" section renders on the page,
because that section lists the same apps with more detail, and expanded when it
does not. The split is client-only: the server preview and its Rust mirror are
unchanged, so the expanded list is still bounded by the preview, and the card
says how many changed apps it could not carry.

**The simple view folds, it does not switch off.** With the `minimal`
modifier on, `HomeView` renders `splitSimpleViewOrder(layout.order, true).main`
and puts the cards in `SIMPLE_VIEW_FOLDED_CARDS` (`risk_section`,
`profile_mismatch_section`, `stale_section`; `lib/dashboard-layout.ts`) below a
"Show more detail" control at the bottom of the page (`#simple-view-more`),
closed on every visit. Their flags stay on and the user's hidden choices still
apply, so this is a third, presentation-only layer on top of the two axes
above, and it needs no rule or Rust change. Keep it that way: turning those
flags off for `minimal` would leave a simple-view user no way to see the lists
short of changing their focus. The control shows only when a folded card has
something to render, the edit shell never folds, and a jump to a folded section
(`staleHref`) lands on the control. Pinned by
`tests/app/simple-view-fold.test.ts` and
`tests/e2e/focus-dashboard-decisions.spec.ts`. The layout preset keyed
`minimal` is labelled "Simple" and lists only what the simple view leads with
(`review_cta`, `hero`, `review_section`); the key stays `minimal` because the
preset API and `dashboard_layout_applied` activity rows carry it. The check-up
follows the same rule as the fold's capability axis: `view_privacy_map` is
included only while `flag.page.privacy_map` is on (`privacyMapEnabled` in the
task context, mirrored in `core/src/server/user_tasks.rs`), because the guardian
rules switch that page off and the step used to open a 404.

`GET /api/triage?overview=1&since=<epoch-ms>` adds a bounded app preview with
whole-scope counts. Since-last-visit counts mean distinct apps with a live change
after the supplied timestamp (Wayback imports excluded). `lib/dashboard-visit.ts`
keeps a comparison baseline per device view for the tab session, in sessionStorage
with an in-memory fallback; navigation and reloads retain it. Only successful
dashboard reads update localStorage for the next tab's visit, using the request's
start time so changes arriving during the read remain new. An overview read
failure is 500, not an empty fleet. Review state lives in
`review.accept.<appId>` / `review.defer.<appId>` in
`app_settings`, mirrored by `core/src/server/focus_review.rs`. Explicit Keep
(`acceptCurrent: true` on a safe verdict) records the collection hierarchy and
profile at that moment. New collection types, categories or data items, or a
different profile, reopen the concern; removals alone do not. Rationale edits and
imported recommendations do not accept concerns. `POST /api/verdicts` with
`deferDays: 1|7|30` persists a reminder without replacing the user's verdict.
`GET ...?decision=1` exposes reminder/acceptance state; `DELETE ...?deferredOnly=1`
cancels only the reminder. The overview returns `decision: 'due'` when a reminder
has reached its deadline, with Review now / Reschedule links; future reminders
remain `later`. The reschedule link focuses the detail reminder controls after
their saved state loads. Dashboard mismatch reads use `?unresolved=1` to omit
accepted concerns and future reminders; raw profile badges still report facts.

`lib/dashboard-layout.ts` mirrors `lib/privacy-profile.ts` exactly — preset key list, `_META` records, `_PRESETS` records, plus `matchDashboardPreset(layout)` / `reconcileLayout(stored)` / `describeLayoutTransition(prev, next)`. Five presets ship out of the box (`default`, `minimal`, `caretaker`, `watchdog`, `at_a_glance`). `reconcileLayout` strips unknown ids, dedupes, drops callouts from `hidden[]` (callouts are reorder-only), and slots any newly-added canonical card next to its previous neighbour with hidden=false — so users on older saved layouts pick up new cards automatically rather than silently missing them. Server-only helpers live in `lib/dashboard-layout-server.ts`; `saveDashboardLayoutWithLog` records a `dashboard_layout_applied` activity row whenever a save crosses a named-preset boundary (custom-to-custom edits don't fire to keep the activity log readable).

Render path: `app/components/HomeLoader.tsx` (the client shell behind `app/dashboard/page.tsx`) fetches the layout from `GET /api/dashboard/layout` and passes it to `HomeView`, which iterates `layout.order` and looks up each id in a `CARD_RENDERERS` map. Each renderer returns null when its predicate fails — so reordering a callout above a section that doesn't exist for this user is a no-op. API surface lives at `app/api/dashboard/layout/{route.ts, preset/route.ts}` (GET/PUT/DELETE + POST preset). The editor surface is gated by `flag.dashboard.layout_editor.visible` (default `on`); flipping it off hides the "Customise dashboard…" footer link AND 404s the settings route, but the dashboard still consumes whatever the user saved.

**Two editor surfaces, one shared state hook.** Both surfaces consume `useDashboardLayoutSaver(initialLayout)` from `lib/use-dashboard-layout-saver.ts` — debounced PUT, preset POST with confirm-on-overwrite, DELETE reset, stale-response handling, and ARIA live-region message generation all live there. UI is per-surface:

- **Edit-in-place mode on `/dashboard?edit=layout`** (primary). HomeView accepts an `editMode` prop and wraps every card in a `SortableEditCard` overlay — drag handle + label + Hide/Show button on a sticky bar above the real card content. The card content itself is rendered with `pointer-events: none` so links/buttons don't fire while rearranging. Hidden first-class cards AND callouts whose data predicate is false render as compact "ghost rows" so they stay reorderable + restorable. A sticky toolbar at the top exposes preset pills, Reset, "Open simple editor" (link to the settings page), and Done (drops `?edit=layout` and `router.refresh()`s). `@dnd-kit/core` + `/sortable` provide keyboard support (Space to pick up, arrows to move, Space to drop) with announcements piped through the saver's `liveMessage` into an `sr-only` polite region.
- **List view at `/dashboard/settings/layout`** (fallback / structured editor). `DashboardLayoutEditor` renders a sortable list of rows, each with a small wireframe SVG (`app/components/DashboardCardThumbnail.tsx`) so the row's label maps back to the visual shape of the actual card. Same preset pills + reset + drag-to-reorder, just on a dedicated page without the dashboard surrounding it. Useful for keyboard / screen-reader / unfamiliar users.

Both saves go through the same API → same `dashboard_layout_applied` activity log → same `reconcileLayout` normalisation on read. Adding a new card means updating `CANONICAL_ORDER` + `FIRST_CLASS_CARDS`/`CALLOUT_CARDS` + the `CARD_RENDERERS` map in HomeView + a sketch in `DashboardCardThumbnail.tsx` + the `dashboard.layout_editor.cards.labels.<id>` / `descriptions.<id>` i18n keys. `reconcileLayout` slots it into existing saved layouts automatically.

### Global device scope ("family mode")

An install can hold apps imported from several phones and tablets (the `devices` table + the `app_devices` junction, `lib/devices.ts`). **Which of those devices the app is currently showing is a global axis**, owned by the nav's `DeviceScopePicker` and read by every surface. It sits alongside the two axes the dashboard layout already uses:

1. **Capability** — `flag.nav.device_scope` decides whether the picker exists. The picker additionally renders nothing when the install has NO devices; it deliberately still renders for a single one, because a one-device install can still choose between that device and the apps tied to none, and because silently hiding a device control reads as the feature being broken to someone who just imported. The picker **self-gates** on this via `useFlagBundle` rather than taking a prop from `Nav`: nearly every page renders `<Nav />` with no flags at all, so a prop would resolve to its `true` default almost everywhere and the flag would look wired while doing nothing.
2. **Preference** — the `DeviceScope` blob (`lib/device-scope.ts`) stored in `app_settings` under `device.scope`, deciding which devices' apps every surface counts.

`lib/device-scope.ts` mirrors `lib/dashboard-layout.ts`: pure types + `reconcileScope` / `appMatchesScope` / `toggleScopeDevice` / `describeScope` / `parseScopeParam`, no React and no SQLite, so client components and route handlers both import it. Server-only helpers are in `lib/device-scope-server.ts`; the API is `GET/PUT/DELETE /api/device-scope`, which returns `{ scope, devices }` together so the picker's checkboxes can never disagree with the scope the server just reconciled.

**Three invariants, each of which a straightforward change would break:**

- **A bare request is never scoped.** `scopeFromRequest()` reads `?devices=` and nothing else — it does NOT fall back to the stored scope. `GET /api/apps` with no params returns the whole fleet whatever the user last clicked, exactly as documented; the client provider passes the param when it wants scoping. Same opt-in posture as `?limit=`. Pinned by `tests/app/device-scope-server.test.ts` ("a STORED scope does not narrow a bare request"). `serialiseScopeParam` returns `null` for the unrestricted scope so the param is *omitted*, not sent empty.
- **Reconcile fails open, and collapses.** A subset whose ids have all been deleted becomes `SCOPE_ALL` (showing too much is one click from fixed; showing nothing looks like data loss), and a subset naming every known device *plus* unattached also collapses to `SCOPE_ALL` so a later import is included rather than silently hidden. `deviceIds` is canonicalised to the known-device order, because `scopeKey` is used as a React key and a fetch-effect dependency and an unstable one causes spurious remounts.
- **The grid is keyed on the data's scope, not the live one.** `AppsGridLoader` stores `scopeKey` *inside* `LoadedState` and passes `key={state.scopeKey}` to `<AppGrid>`. Keying on the live scope remounts the instant the user picks a device — while `state` still holds the previous scope's apps — and because AppGrid seeds all of its state at mount and ignores later props, that stale payload is what it keeps. Symptom when you get this wrong: correct cards, stale denominator ("6 of 10 apps").

**Two ways to apply a scope in SQL, not interchangeable.** `scopeSqlClause(scope, alias)` is a fragment for queries selecting from `apps` (`getAppsPage`, `countApps`, `getAllApps`, `getTriageData`, `getStats`); `scopeAppIdClause(scope, appIdExpr)` is the correlated `EXISTS` form for queries starting elsewhere (`privacy_categories`, `privacy_snapshots`, `notifications`, `accessibility_features`). `getScopedAppIds(scope)` returns a `Set` for callers filtering rows already in memory. In `getAppsPage` the filter goes **inside** the `page_apps` CTE — post-filtering would return short pages and break the grid's offset arithmetic. Both helpers interpolate their alias/expression argument, so those must always be caller-supplied literals; the device ids themselves are bound parameters.

**Deliberately NOT scoped — and the UI says so.** Every export path is whole-install: `/api/export` (CSV/JSON, linked from BOTH the Stats page and Settings → Export Data), `/api/shortlist/export`, `/api/export/audit-bundle`, and the DB backup. An export is a record of the install, and whoever opens the file cannot tell a partial one from a complete one; a file whose contents depend on a nav setting the reader can't see is worse than one that is simply complete. Per-device export, if ever wanted, belongs in the export UI as an explicit choice.

That decision is only defensible if the user is told, so `ScopeExportNote` renders "Exports cover every device, not just {scope}" beside each export control **while a scope is active**, and nothing at all otherwise — it is a reconciliation, not a permanent disclaimer. Without it the Stats page reads "3 Apps Tracked" directly above a download containing ten. If you add an export surface, add the note; `tests/e2e/device-scope.spec.ts` pins both the Stats and the Settings copies, because one surface admitting the mismatch while another stays quiet is worse than neither doing it.

**Bulk actions go the other way: they respect the scope and name it.** "Sync All" renders as "Sync {device}" when a scope is active — the server pages only in-scope apps, so a button claiming "All" would be lying about what it touches. The label comes from `useScopeLabel()`, which names the DEVICE rather than its owner ("Sync Mum's iPad" says what will be synced; "Sync Mum" does not) and is shared with the status chip and the export notes so the three cannot drift. Bulk-select actions need no scope naming: the user picked those apps explicitly and the bar shows the count. Fleet-wide background jobs in Settings (bulk App Store sync, Wayback backfill, policy sync) stay unscoped — they are install maintenance, not a view of the library.

**Empty-install redirects must check the scope.** `AppsGridLoader`, `HomeLoader` and `ReviewQueueLoader` bounce to `/onboard` on a zero-app read; all three require `!scopeParam` first. Scoped to a device that happens to have nothing on it, zero is legitimate, and bouncing would eject a user with a full library out to onboarding for picking a quiet phone.

**And they must tell a failed read from an empty one.** Only a read that SUCCEEDS with zero apps may bounce. A failed one renders a retryable error (`LoaderError`, or `LoaderRetry` in `HomeLoader`), never the redirect: mapping a non-OK response to `null` and then to `total ?? 0` sent a user with ten apps to "Add the apps from your iPhone" on one 500. `RequireAppsGate` follows the same rule, the grid also refuses to bounce when the custom-apps read failed (an install with only custom apps must reach the grid), and the root page sends a failed read to `/dashboard`, not `/welcome`. Pinned by `tests/e2e/loader-failures.spec.ts`.

#### Device ownership (Phase 3)

`devices.owner_label` (free text: "Mum", "Leo") and `devices.owner_audience` (`self` | `loved_one` | `guardian`) record **whose** a device is. Both are nullable and **never inferred** — not from the device name, not from anything. A wrong guess mislabels a real person's phone in the nav and can push an unwanted focus change at them, which is worse than knowing nothing. Set via `PATCH /api/devices/[id]` (`ownerLabel` / `ownerAudience`, each independently clearable with `null`; an omitted key is left alone) and edited in Settings → Devices. `setDeviceOwner` never touches the device NAME: several devices can share one owner, which is the whole reason grouping is worth doing.

Two things read it:

- **The picker groups by owner.** `groupDevicesByOwner` matches labels case-insensitively and trimmed ("Mum" and "mum " are one person), keeps the first spelling as the display label, and puts owner-less devices in a trailing `UNASSIGNED_OWNER` group — returned as a group, not dropped, so an unlabelled device stays selectable. Headings are suppressed entirely when nothing has an owner, so a one-person install never sprouts a "whose?" label.
- **The focus-switch prompt.** `scopeOwnerAudience(scope, devices)` returns an audience ONLY when the scope unambiguously resolves to one owner who has stated one: an unrestricted scope, a mixed selection, any device with no stated owner, or a scope that also includes the unattached bucket all yield null. It drives a **suggestion**, never an automatic change — the audience decides which features the whole app shows, and flipping that because someone clicked a device filter would be a far worse surprise than the mismatch it fixes.

**The audience switch is read-modify-write and must stay that way.** `POST /api/focus` takes the WHOLE focus and coerces absent goal flags to `false`, so posting `{audience}` alone silently clears the user's goals — turning "show me Mum's apps in helper mode" into "reset my setup". `DeviceScopeProvider.setAudience` GETs the current focus and posts it back with only the audience changed.

**The uninstall gate keys on whose device is being acted on.** `checkDeviceOwnershipGate` (lib/device-actions.ts) replaced the flat `audience === 'self'` check, which keyed on the user's global MODE rather than the TARGET and so got the important case backwards — a self-focus user could delete apps off a relative's phone the moment it was plugged in, because nothing asked whose phone it was.

The rule, in order:

1. Resolve the target ECID to a device row (`getDeviceByEcid`, which normalises the `0x` prefix and case — cfgutil's spelling varies, and a missed match would silently downgrade the gate).
2. **Device has a recorded owner audience** → it must MATCH the active focus. Your device in self mode, their device in helping mode, a child's in guardian mode. A mismatch returns `reason: 'device_owner'` carrying the device name, owner label and both audiences, so the wizard can name what it refused instead of citing a rule.
3. **No recorded owner, or the ECID resolves to nothing** → fall back to the pre-ownership rule (`audience === 'self'`). Installs that predate ownership must be neither newly blocked nor newly permitted; `tests/app/uninstall-gate-ownership.test.ts` pins that in both directions, and the older `uninstall-gate.test.ts` passes untouched because its fixtures have no device rows.

**Matching the mode is necessary, not sufficient.** For any device whose owner is not `self`, the gate also requires `devices.permission_acknowledged_at` — the user's explicit, timestamped attestation that they have the owner's permission to view and act on it. Missing, it returns `reason: 'permission_unacknowledged'` (checked after the mode match, so a mismatch is reported first). Without this, "I'm helping someone" would have unlocked deletion on any device merely *labelled* as theirs. The attestation is taken at import — Step 3's "Whose device is this?" fieldset, shown **from the second device onward** (the import will create a device row, i.e. not a re-sync, AND the install already has a real device; the seeded "Unknown device" placeholder doesn't count), pre-selected from the current focus, and blocking the import for a non-self owner until ticked — or later in Settings → Devices. **The first device of an install is not asked and is created with no owner recorded** — deliberately not the focus default, which the user never saw. It stays under the pre-ownership rule until ownership is set in Settings → Devices, which the review page's audience banner now points at. It is stored only for non-self owners, cleared automatically if the owner is set back to `self` or unset (a stale "yes" must not survive a change of owner), and every tick is audit-logged as `devices.permission_acknowledged`. `acknowledgeNoBackup` does not stand in for it: that flag is a statement about risk to data, not about permission.

**This was a deliberate expansion, approved as a product decision** (the delete flow is meant to serve both the user and the person they are helping). Deleting apps off another person's device is now reachable — but only after the user explicitly records that the device is theirs, explicitly attests that they have that person's permission, AND explicitly switches into the matching mode, and still only through the rest of the chain: the device physically connected, unlocked and trusting this Mac, `flag.devopts.cfgutil_uninstall` on, a fresh verified backup, and a native Touch ID prompt per app inside `run_cfgutil_remove_app`. **The gate stops mistakes; Touch ID is what stops a compromised webview.** `acknowledgeNoBackup` relaxes the BACKUP requirement only and must never unlock ownership or the flag — pinned by test.

**Two gates, and both must move together.** The server gate is the authority, but `ReviewRecommendationsView`'s `audienceOk` decides whether the Backup/Act steps render at all; leaving it at `audience === 'self'` would have made the server change inert. It now also passes when the active device scope resolves unambiguously to one owner matching the focus. It deliberately requires the scope to be narrowed first: in helping mode with no device picked, nothing can say whose phone is about to be acted on, and the honest answer to that is to stay closed.

Failure modes all land on the STRICTER legacy rule: an unreadable device row, an unparseable ECID, a missing owner. `safeGetDeviceByEcid` swallows lookup errors for exactly this reason — a throw must degrade to "ownership unknown", never to "allowed".

### Companion pairing (the iOS app)

Settings → Companion (`app/components/settings/CompanionSection.tsx`, flag `flag.settings.admin.companion`, default on) pairs the iOS companion app ([privacykey/privacytracker-ios](https://github.com/privacykey/privacytracker-ios)) with this instance. A pairing is one row in `companion_tokens` and one **read-only token** the phone sends as `X-PrivacyTracker-Companion-Token`. It is not a weaker admin token: it is a separate credential that unlocks GET on a fixed allowlist (`/api/companion/status`, `/api/apps`, `/api/apps/[id]/{detail,changelog,since-install,history-stats}`, `/api/changelog`, `/api/triage`) and nothing else. Tokens are `ptc_` + 64 lowercase hex; only the SHA-256 is stored, and the plaintext exists once, in the reply to `POST /api/companion/pairings`, which the card turns into a QR code (`uqr`, drawn as one SVG path) and forgets. The pairing link is `privacytracker://pair?url=…&token=…&name=…&fp=…&scope=read`; the iOS app's parser is the other half of that contract.

**The name phones show** (`companion_instance_name`, `PUT /api/companion`) is edited in the card's "Pair a phone" step, and "Make a pairing code" saves a changed name before minting, so the code carries it. Unset, it describes the host: in the desktop app the Mac's name, which the shell reads with `scutil --get ComputerName` (`backend::computer_name`) and passes to either backend as `PRIVACYTRACKER_COMPUTER_NAME` (`My Mac` if it can't), and "privacytracker server" anywhere else. The old default, a bare "privacytracker", reads as unset whether stored or not, and an empty name clears it so the default (and a renamed Mac) applies again. `defaultCompanionInstanceName` in `lib/companion.ts` and `default_instance_name` in `companion.rs` mirror each other; read-parity compares the server default live.

**The header decides the request on its own**, at step 0.6 of both gates: after the host allowlist and the slash redirect, before the desktop credential, the admin token and the origin check. GET on the allowlist with a valid token passes; the same header on any other path or method is a **403 whatever else rides along**, a valid admin token included, so a pairing code never widens another credential; an unknown, malformed or expired token is a 401. A token never used within 15 minutes of being made stops working (`claim_expires_at`), `last_used_at` is written at most once a minute, and revoking deletes the row.

**Neither gate can simply query the table**, and each works around it differently:

- **Node.** `proxy.ts` must not load better-sqlite3, so it checks an in-memory registry of token hashes on `globalThis` (`lib/companion-gate.ts`, DB-free). `lib/companion.ts` owns the table: `instrumentation.ts` loads the registry at boot and installs the sink that writes first and last use back; create and revoke update both; `wipeAllUserData` empties the registry with the table. Until the registry is loaded the gate answers companion requests **503, never "allowed"**, and every companion route calls `ensureCompanionRegistry()` first.
- **Rust.** The gate is a stateless `from_fn`, so `companion::front` runs just outside it with the server's state, looks the token up and leaves a `CompanionVerdict` extension; the gate's step 0.6 acts on it. **A gate that sees the header and no verdict refuses it**, so a router built without `front` fails closed. There is no registry: the lookup hits SQLite.

`companion_tokens` is in the full wipe (`USER_DATA_TABLES_TO_TRUNCATE`, and `USER_DATA_EXTRA_TABLES` in `maintenance_writes.rs`) and deliberately **not** in backups (`TABLES_EXCLUDED_FROM_BACKUP` in `lib/backup.ts`): a backup restored elsewhere must not carry working pairings, and restore only empties the tables it backs up, so current pairings survive a restore.

**"Allow phone connections" (desktop only).** Inside the desktop app the core binds loopback and every `/api` call needs the launch credential, so a phone cannot reach it. `core/src/server/companion_lan.rs` opens a SECOND listener on `0.0.0.0:47831` (`companion_lan_port`), when `PRIVACYTRACKER_RUNTIME=desktop` and `companion_lan_enabled` is on, serving `lan_router` in `mod.rs`: the companion allowlist behind `companion::required`, with no host allowlist (a LAN address could never pass it), no pages, no bootstrap link and no other credential. It speaks TLS only, with a self-signed ECDSA P-256 certificate kept in `<data dir>/companion-tls/` (0700 / 0600); the pairing code carries its SHA-256 and the phone accepts that certificate and no other. No certificate crate is in the build, so `self_signed_cert` writes the handful of DER structures by hand; `tokio-rustls` (already in the tree under reqwest, `ring` provider) serves it through `lifecycle::accept_tls_loop`. Outside the desktop app, and on the Node rollback, `GET /api/companion/lan` answers `supported: false` with byte-identical bodies and `PUT` is a 409, which is why both are READS/MUTATIONS in the parity manifest rather than quarantined.

**Adding a route the phone reads** means changing the allowlist in THREE places in this repo (`COMPANION_ROUTE_PATTERNS` in `lib/companion-gate.ts`, `route_patterns` in `companion.rs`, and `lan_router`), the tests on both sides, and the iOS client. Pinned by `tests/app/companion.test.ts`, `core/src/server/companion_tests.rs` (including a real pinned-TLS handshake to the Wi-Fi listener) and `tests/e2e/companion.spec.ts`, which runs on both backends.

### Historical Wayback import

**Rust-only since its redesign.** [docs/WAYBACK_IMPORT.md](docs/WAYBACK_IMPORT.md) is the design and the working contract for the import's redesign, which changes the Rust core (`core/src/scrape/history.rs`, `core/src/server/wayback_runner.rs` and the routes over them) and the shared frontend, never the Node server. The Node rollback (`BACKEND=node`) keeps the importer and bulk runner described below as they were before the redesign, so do not port a redesign change to `lib/historical-import.ts`, `lib/wayback-bulk-runner.ts` or `app/api/`. The import's two replay fixtures are therefore Rust-owned regression fixtures, no longer Node oracles: `core/tests/fixtures/history-cases.json` and `wayback-runner-cases.json` have no extractor and no CI re-record step. After an intended change, rewrite the one you changed with `PT_BLESS=1 cargo test --locked --manifest-path core/Cargo.toml --lib historical_import_matches_node` (or `wayback_runner_paths_match_node`): each case's outputs (`calls`, `stream`, `rows`, `expected`, the runner's NDJSON frames included) are rewritten from what the core produced and its inputs are left alone. Review every rewritten case in the diff before committing, because a blessed fixture pins what the code does, right or wrong; a new case needs only its inputs, and the bless appends its outputs (`core/src/bless.rs`, "Rust-owned fixtures" in `core/README.md`). `GET /api/wayback/import-all` is quarantined in the parity manifest for the same reason. The 15 cases of `POST`/`DELETE /api/apps/[id]/import-history` moved out of the Node-recorded `imports-cases.json` into the Rust-owned `import-history-route-cases.json` (bless with `import_history_route_matches_its_blessed_fixture`); the extractor still reserves their forwarded addresses, so the remaining cases re-record unchanged. `operations-cases.json` is still recorded from Node and plants v1 and v2 state blobs for the `GET /api/wayback/import-all` and `/api/tasks/active` reads, so those must read a v1 or v2 blob byte-identically; a change that moves what they answer for one has to reclassify those cases first.

**How the Rust import works.** Three parts, all in `core/`. (1) **One pace per server** (`core/src/scrape/archive_pacer.rs`): every request to archive.org, web.archive.org and www.web.archive.org takes a slot from a fair queue that starts at 10 a minute, stays between 2 and 15, halves after a throttle and gains one after 20 successes in a row. A 429, a 5xx or a transport failure starts a cooldown of the longer of Retry-After and 5 minutes doubling per throttle in a row, capped at an hour, during which archive requests get a synthetic 429 carrying the remaining Retry-After and never reach the network; `wayback_cooldown_until` and `wayback_pacer_state` in `app_settings` carry both across restarts. The server registers its pacer at start (`file_archive_pacer` in `sync_runner.rs`) and every caller wraps its fetcher once with `archive_pacer::paced(db, fetcher)`: the bulk runner, the boot resume, the per-app route and the policy store's archive lookups and Save Page Now. An unregistered connection, which is every replay harness, gets the pass-through pacer, which is what keeps the Node-recorded oracles byte-identical. (2) **Change-finding, not a quarterly sweep** (`core/src/scrape/history.rs`): the pure planner `Sampler` reads a skeleton (the earliest capture after the floor, the newest, and the nearest to each step back from today, 12 months by default; the per-app `intervalMonths` of 1 to 6 makes it denser) and bisects between neighbouring samples that differ until each change sits between captures that are adjacent or at most 7 days apart. It stores the baseline, both sides of each change and the newest read, and stores what it has learned before a throttle error returns. Stored wayback rows are samples: at the default cadence a skeleton date between two stored rows with the same labels counts as covered, and `force` ignores stored rows but never stores a capture twice. A usable read that becomes no row is reported `sampled`; `skipped_drift` is gone; the result adds `reads`, `changes`, `labelVersions`, `windows` and `firstCaptureMs`/`lastCaptureMs`, and each target `phase`. (3) **A runner that waits** (`core/src/server/wayback_runner.rs`): the state blob is `version: 3` (`phase`, `waitingUntil`/`waitReason`, `consecutiveThrottles`, `survey`, `estimate`, and app-level totals). A fresh run surveys first, one CDX listing per app cached as `wayback.captures.<appId>` for 7 days while the app's URL is unchanged, finishes apps with no captures as `noArchive`, and reads apps with no stored wayback rows first, then by capture count. It reads with `HistoryOptions { captures, skip_save_now: true, skip_availability_fallback: true, .. }`. A throttle waits until the later of Retry-After (300 s without one) and the stored cooldown, in 1 s slices so pause and cancel still land, bumping `updatedAt` every 10 minutes so the health check never takes a long wait for a dead lock; the sixth throttle in a row with no app completed pauses with `rate_limited`. Every state write keeps a pause or cancel the PATCH stored meanwhile. Tests drive waits through `wayback_runner::fake_sleep`. The Node rollback reads a v3 blob as absent, so rolling back mid-run loses that run and the boot heal clears its lock. (4) **Coverage** (`list_app_captures` in `core/src/scrape/wayback.rs`): an app's index listing asks the US-storefront address first (`us_storefront_url`), then the stored address when the US index is empty or unusable, then every older address the user added (`wayback.alt_urls.<appId>`, at most `MAX_ALTERNATE_URLS` = 3, each validated by `canonical_app_store_address` to be the same app id), merged by timestamp with each capture replaying its own address; a smaller US index still wins, because comparing would cost every non-US app a second listing. The result and the queue entry carry `lookupUrl`, `historyStartsAt` and `historyStartsLate` (the first capture more than 180 days after the floor; `apps` stores no release date, so the floor is the only reference, and stored rows are not consulted), and the totals carry `appsHistoryLate`. `POST /api/apps/[id]/import-history` takes `alternateUrls` as the whole list, replacing what was stored, and answers 400 `invalid_alternate_url` for a bad entry; the detail card posts the whole list too, and `lib/wayback-alternate-urls.ts` mirrors the route's address shape, so change the two together. `wayback.captures.<appId>` is a cache: left out of backups and deleted with the app (`forget_app_settings`); `wayback.alt_urls.<appId>` is the user's and stays in backups. The frontend reads all of this through optional fields (`lib/use-wayback.ts`, `lib/wayback-run-progress.ts`, `lib/wayback-app-import.ts`, `lib/wayback-timeline.ts`), so the Node rollback still renders the old card.

`lib/historical-import.ts` back-fills privacy-label history from archive.org. The earliest target it will probe is **2021-02-01** (Q1 2021), exposed as `APP_STORE_HISTORICAL_FLOOR` and aliased as `APP_STORE_WEB_LAUNCH` for back-compat. The floor was originally 2025-11-05 because the live scraper only knew the modern `<script id="serialized-server-data">` blob Apple introduced with the Nov 2025 redesign; pushing it back to Q1 2021 became safe once the scraper grew an `extractFromShoebox` fallback that parses Apple's older Ember/FastBoot site (privacy data lives at `d[0].attributes.privacy.privacyTypes` inside `shoebox-media-api-cache-apps`). The two parsers share the same identifier enums (`DATA_USED_TO_TRACK_YOU`, etc.), so downstream snapshot diffing, severity styling, and change detection all work without translation. `computeHistoricalTargets(today, floor, { intervalMonths, anchorDates })` builds the target list: by default one target per calendar quarter (`intervalMonths` defaults to `QUARTER_MONTHS` = 3, but the per-app route accepts `1..6` for a denser e.g. monthly reconstruction), plus it always folds in an **install anchor** — `importAppHistory` reads the app's `apps.firstSeen` and adds it as an extra target so the reconstruction reaches for the privacy state from when the user actually started tracking the app (that install-era snapshot is the baseline `getSinceInstallDiff` diffs against). Anchors outside `[floor, today]` are dropped and anchors within a day of an existing target are de-duped. `computeQuarterlyTargets` is a thin back-compat wrapper. The importer lists every capture of the page once via the CDX index (`listWaybackCaptures` in `lib/wayback.ts`: `web.archive.org/cdx/search/cdx?url=…&filter=statuscode:200&collapse=timestamp:8`) and picks each target's closest capture locally; a capture more than 45 days (`CAPTURE_DRIFT_TOLERANCE_MS`) off its target is dropped (`skipped_drift`) rather than standing in for the whole bucket. If the index answers with something unusable (another non-200 status, malformed JSON) it falls back to the per-target `archive.org/wayback/available` walk (`findCaptureWithinTolerance`, ±14/±28/±42 days via `WAYBACK_FALLBACK_OFFSET_DAYS`). A 429 / 5xx from any archive endpoint throws `WaybackUnavailableError` (with `retryAfterMs`) instead of reading as "no capture", and so does a request that fails below HTTP (`waybackTransportFailure` in `lib/wayback.ts`, `Unavailable::transport` in `core/src/scrape/wayback.rs`: a refused, reset or dropped connection, a timeout, an unresolved host; status 0, no `retryAfterMs`). That matters because archive.org, once it has throttled a client long enough, stops answering 429 and refuses the connection; read as "no capture", every target became `skipped_no_capture` and a resumed bulk run marked each app done with no history while making ~170 refused requests per app. Both sides classify the error by its message, so other fetch errors (a blocked URL, a body over the cap, a redirect loop) still fall back or skip — `skipped_no_capture` therefore genuinely means archive.org has nothing near the quarter. This tool never writes to Wayback beyond the Save-Page-Now request described below. Wayback replay URLs always use the `id_` suffix (`/web/<ts>id_/<orig>`) so Apple's original HTML comes through clean of the toolbar injector.

Imported rows go through the same `diffSnapshots → saveSnapshot` path as live scrapes, but `saveSnapshot` accepts `{ source: 'wayback', waybackUrl, scrapedAt, skipChangeCountBump, triggeredBy }`. The defaults for wayback are: `source='wayback'`, `skipChangeCountBump=true` (back-dating shouldn't inflate the unacknowledged badge), `scrapedAt` set to the archive capture's timestamp so timeline ordering matches reality, and `triggeredBy='wayback'` inferred from `source`. `writeWaybackSnapshot` does the insert in one transaction with two chain rules: the oldest row is a **baseline** with no changes (`getSnapshotBefore` returns null and must never fall back to today's `privacy_types` — that produced a diff pointing backwards through time on the 2021 row), and the wayback row that now directly follows the new one is re-diffed against it (`repairSuccessorWaybackDiff`) so a denser or later import can't double-count. Live rows are never rewritten — the last archive → first-live-scrape hop is derived at read time by `bridgeOldestLiveRow` in `getChangelog` (`SnapshotChangelogRow.archive_bridge`), so archive deltas never enter the review queue. The dedupe window scales with cadence (`dedupeWindowForInterval`: 45 days quarterly, 15 days monthly), and the install anchor is skipped when the install is within that window of today (the first live scrape already covers it). Pinned by `tests/app/historical-import-chain.test.ts`.

Save Page Now (`requestFreshCapture`) runs once per app **after** the target loop, and only when the archive has no capture within 45 days of *today* (CDX path: nothing recent in the index; fallback path: the newest target ended uncovered) — archiving the live page cannot fill a 2021 gap, and the old rule fired it on the first empty quarter for nearly every app on every run. The outcome rides on `result.targets` as an extra entry dated today (`requested_snapshot` / `skipped_save_now_failed`) and is counted in `ImportAppHistoryResult.snapshotsRequested`, which the bulk and per-app route summaries fold into their activity-log strings ("N snapshots requested"). Only successes write a timeline note (`appendWaybackAttemptEntry`); `removeImportedHistory` deletes those notes (`source='live' AND triggered_by='wayback'`) together with the wayback rows.

Entry points:

- `POST /api/apps/[id]/import-history` — single-app backfill. Optional body `{ intervalMonths: 1..6, force: true }`. **`force` re-probes every target** instead of skipping the ones a nearby row already covers (`skipped_existing` is otherwise returned without the archive being asked at all) — the right behaviour for a routine pass, the wrong one after a parser fix or once the archive has gained captures. Forcing can add rows but never duplicates one: the capture-URL check still applies. `AppHistoryImportCard` (`app/components/detail/`, above the History timeline, gated by `flag.detail.timeline.wayback_import` → depends on `flag.detail.timeline.wayback_rows`) always posts `force: true` — a person clicking "Check the archive" means "ask again", and an unforced re-run from that button would usually do nothing visible. `DELETE` on the same route purges that app's wayback rows.
- `POST /api/wayback/import-all[?stream=1]` — bulk backfill across every app with a URL. Stream mode emits NDJSON events (`batch-start`, `app-start`, `target`, `app-done`, `summary`). `DELETE` wipes every wayback row in the DB. The HTTP layer is a thin wrapper over `lib/wayback-bulk-runner.ts`; state persistence + mutex live there so an auto-resume path can share the same loop.
- `GET /api/wayback/import-all` — polled by `lib/use-wayback.ts` to rehydrate the progress card on mount and tick it while a run (including an auto-resumed one) is in flight. Returns `{ running, mutexHeld, stale, currentAppName, summary, state }` via `describeCurrentRun()`.
- `GET /api/apps/[id]/history-stats` — returns `{ categoryTrend, quarterly }` aggregates (calendar-quarter buckets aligned to `APP_STORE_HISTORICAL_FLOOR` = Q1 2021) for the widgets under the timeline. `computeCategoryTrend` returns added/removed per bucket; `computeQuarterlyChanges` returns change-event counts for the sparkline.
- `GET /api/apps/[id]/since-install` — returns `{ sinceInstall }` (a `SinceInstallDiff` or `null`). `getSinceInstallDiff` (`lib/changelog.ts`) picks the newest snapshot at-or-before `apps.firstSeen` as the baseline (falling back to the earliest snapshot, flagged `baselineIsApprox`, when nothing predates install) and diffs it against the latest snapshot via the existing `diffSnapshots`. Pure read over the full `snapshot_json` blobs — no re-scrape, no schema change. Powers the self-hiding **"Since you added this app"** card (`app/components/SinceInstallCard.tsx`) rendered above the timeline on the History tab — the cumulative net change since install, distinct from the timeline's per-sync incremental diffs. i18n under the `since_install` namespace.

**Crash-safe resume (wayback-specific).** Bulk wayback runs persist two keys in `app_settings`: `wayback_import_running` (boolean mutex string) and `wayback_bulk_state` (JSON blob — run id, queue with per-app `QueueEntryStatus`, running totals, `initiator: 'manual' | 'resume'`). The runner rewrites the blob at every app boundary, so a server kill mid-run loses at most one app's worth of work. On `WaybackUnavailableError` it puts the app back to `pending`, waits `rateLimitBackoffMs(retryAfterMs)` (Retry-After bounded to 1 s–15 min, five minutes without one, which a refused connection never has; abortable) and retries it once; a second consecutive strike pauses the queue with `pauseCause: 'rate_limited'` (echoed by `GET /api/wayback/import-all` and the NDJSON `paused` event's `cause`) so Settings can say "wait, then Resume queue" instead of implying the user paused it. `importAppHistory` is safe to re-run — its per-target dedup (`alreadyCovered` + `wayback_snapshot_url` row check) prevents duplicate snapshots, and Wayback's Save Page Now is idempotent. On startup, `instrumentation.ts` checks the state blob: if it has pending work, it fires `createWaybackResumeNotification`, writes a "Sync resumed" activity row, and spawns `runBulkWaybackImport({ initiator: 'resume', resumeState })` in the background. If the mutex is held but the state blob is absent (stale lock), the mutex is cleared and a "stuck lock cleared" notification is raised instead. `settings/WaybackImportSection.tsx` renders a purple "↻ Resumed after restart" pill above the live tally when `state.initiator === 'resume'` so users understand the run they didn't click is being finished for them. Only clean completion (or an explicit outer-catch) clears the state blob + mutex; a process kill leaves them in place for the next boot. The same pattern now covers the bulk App Store sync (`lib/sync-bulk-runner.ts`) and the bulk privacy-policy sync (`lib/policy-bulk-runner.ts`) — see the "Crash-safe resume (all three jobs)" section below.

Relevant settings in `app_settings`: `wayback_show_imported` (`'true'`/`'false'`, controls whether the per-app timeline renders imported rows by default — the detail page still has a local toggle), `wayback_import_running` (cross-request mutex), `wayback_bulk_state` (resume state blob), and the shared `policy_scrape_throttle_*` keys.

**Global kill-switch for policy scraping.** `policy_scrape_disabled` (`'true'`/`'false'`, default `'false'`) in `app_settings` is a stronger gate than the throttle: when on, `fetchAndStorePolicySource` short-circuits before the HTTP call for every caller (per-app auto-trigger from `scraper.ts`, bulk runner, scheduled sync, instrumentation resume). The single user-initiated escape hatch is `bypassThrottle=true` (the "Force re-scrape" path) — every other call respects the kill-switch. The bulk-sync route returns 409 with code `policy_scrape_disabled`, the per-app regenerate route returns 409 for `phase: 'fetch' | 'all'` but lets `phase: 'summarise'` through (cached text + AI is still useful when fetches are off), and `instrumentation.ts`'s policy resume clears the queue + mutex with a `bulk-skipped-disabled` activity row instead of starting a run. UI lives at `settings.policy_throttle.scrape_disabled_*` in i18n; toggling it greys the throttle inputs and shows an "inert when disabled" note above them. Test coverage in `tests/app/policy-scrape-disabled.test.ts` pins the contract (zero fetches when on, bypassThrottle override, cache preservation, and a first run that reads as skipped rather than failed: no row left behind, a `partial` "Policy skipped: scraping disabled" activity row, counted as skipped in bulk totals). Over a stored analysis the kill-switch and the throttle both return that row with their own run-log line (`disabled` / `throttled`) last, and that line, not the stored status (which describes an earlier run), decides the activity row ("Policy skipped: scraping disabled" / "Policy skipped: throttled", both `partial`) and the bulk bucket (skipped / throttled). Read the LAST line, not any line: under the kill-switch an `all` run over a clean stored capture still summarises it and is judged by that result. Pinned by `tests/app/policy-skip-activity.test.ts` and mirrored in `core/src/server/policy_store.rs` + `policy_runner.rs`.

The automatic policy fetch that follows an import or App Store sync (`schedulePostAppUpdatePolicyFetch` in `lib/post-app-update-policy-fetch.ts`) checks the kill-switch itself when its timer fires, before its busy check so no retry is queued, and starts no bulk run while it is on. Without that check the run fetched nothing but walked every app through the store's gate, which re-logs each stored analysis: a stored `fetch_error` came back as a fresh "Fetch failed" row and a failure in the bulk totals on every import or sync. The skip is logged to the console only. Do not add an Activity row for it: it is the state the user chose, and a row per import or sync would be noise. Pinned in `tests/app/policy-scrape-disabled.test.ts`, which awaits the drain through the module's `__drainForTests` hook.

**The timeline folds runs of quiet checks**, and the rule is shared with the iOS companion. `lib/timeline-fold.ts` (client-safe) is a straight port of `TimelineFold.swift` in privacykey/privacytracker-ios (PR #13): a live row with `changes_detected = 0` is quiet when its summary is empty and `triggered_by` is not `import`, or when every entry is a policy entry (`category privacy-policy` or `type policy`) with `policy_event` `same` or `error`; an absent `policy_event` reads as `changed`, and wayback and review rows are never quiet. Two or more consecutive quiet rows render as one `.timeline-fold` row (a real button with `aria-expanded`; copy under `timeline.fold_*`, six ICU messages that render the iOS `summary` word for word, pinned by `tests/app/timeline-fold.test.ts`) and open into their rows, which keep their `.timeline-item` markup. Change the rule on both sides together. The one web-only addition is `foldTimeline(rows, { keep })`, which `ChangelogTimeline` uses to pin its positional "First scan recorded" row out of a fold; iOS decides that row by trigger and needs nothing. The timeline renders wayback rows with a purple dot (`.timeline-dot.wayback`), a clock (🕰) glyph, a "Wayback · YYYY-MM-DD" badge, and a "View on Wayback" link to the capture URL. `lib/changelog-types.ts` exposes these via `source?: 'live' | 'wayback'` and `wayback_snapshot_url` on `SnapshotChangelogRow` — both are normalised server-side in `getChangelog` so older rows default to `'live'`. Each row also carries a `triggered_by` value (`'scheduled' | 'manual' | 'import' | 'wayback' | null`) which drives the `TriggerPill` in the card header; legacy (pre-migration) rows get `null` and render a generic "Live sync" pill. When a wayback baseline snapshot_json is byte-identical to an adjacent live row, `getChangelog` sets `matches_live_sync: true` and the timeline renders a green "Matches live sync" badge so users can see at a glance that the archive and the live App Store page agree. The detail payload carries only the newest 50 rows (`getChangelogPage` → `changelog` + `changelogHasMore`); `ChangelogTimeline` offers "Show older entries", paging through `GET /api/apps/[id]/changelog?before=<ms>&limit=`, so imported 2021 rows are never pushed out of view by a run of no-change syncs, and the "first scan" marker is suppressed while older rows remain. The first-run checklist offers `import_label_history` (self + monitor) linking to Settings → Admin → `#wayback-import`; it completes once any wayback row exists (`hasWaybackHistory`).

### Database

`lib/db.ts` exports a **singleton** `better-sqlite3` instance. Opening it runs `CREATE TABLE IF NOT EXISTS` for every table and applies inline `ALTER TABLE` migrations (`firstSeen`, `changeCount`, `bundleId`, `developer`, `privacyPolicyUrl`, `privacy_categories.type_id`, and `privacy_snapshots.source` / `privacy_snapshots.wayback_snapshot_url`). Any new column must be added both to the `CREATE TABLE` body **and** to the `migrations` array, or existing installs will break. **And in three places, not two:** the Rust core mirrors this schema (`core/src/schema_sql.rs` for the CREATE text, `core/src/db.rs` for the per-table `apply_col_migrations` block at the same point in the sequence), and CI's `core-parity` job runs `pnpm parity:schema`, which fails the build if the Rust migrator's logical schema differs from `lib/db.ts` by so much as one column. Run it locally before pushing. Adding a flag key is the same shape: `pnpm parity:settings-cases` regenerates `core/src/server/flag_rules.json` + the settings fixture, both must be committed, and the key-count pin in `core/src/server/flags.rs` bumps with them. The demo set is the same shape again: after editing `lib/sample-apps.ts` (or the policy lens list, or the accessibility catalogue it resolves against), `pnpm parity:seed-cases` regenerates `core/src/server/sample_apps.json` + the seed fixture, both must be committed, and the app-count pin in `core/src/server/seed_writes.rs` bumps with them.

Pragmas set on open: `journal_mode = WAL`, `busy_timeout = 5000`, `foreign_keys = ON`. The DB file path is always `<cwd>/data/privacy.db`, created on demand. `better-sqlite3` is declared in top-level `serverExternalPackages` in `next.config.js` — keep it there so Next doesn't try to bundle it.

**Permissions are private by contract:** every open runs `tightenDataPermissions()` (`lib/db.ts`) — `0700` on the data dir, `0600` on `privacy.db` + `-wal`/`-shm` — so pre-existing loose installs are fixed on their next boot, and the WAL pragma runs *after* the chmod so sidecar files inherit `0600`. The Rust core does the same on every open (`tighten_permissions` in `core/src/db.rs`), and the desktop shell also sets `0700` on the dir at creation (`src-tauri/src/embedded.rs`). Best-effort on purpose (no-op on Windows; never fatal). Consequences: on a bind-mount deploy the host user needs `sudo` to look inside `./data` (CI's `compose-smoke` does `sudo test -f`), and anything new that writes secrets inside the data dir should still set its own `0600` like `lib/backup.ts` does. Pinned by `tests/app/data-dir-permissions.test.ts`.

All DB calls are **synchronous**. Multi-step writes use `db.transaction(() => { … })()` (see `saveToDb` in `lib/scraper.ts`) — follow that pattern for any new write path that touches more than one table.

### Static routes + hash-based CSP (Rust-core Phase 0)

Every page is a client-fetching shell and **every route prerenders statically** — the root layout makes no per-request reads (no `headers()`, `cookies()`, DB calls or `force-dynamic`; the ledger test `tests/app/phase0-page-shells.test.ts` pins this), and the two per-id detail pages are served from static `view` shells behind `next.config.js` rewrites (`/apps/:id` → `/apps/view`), so the browser URLs are unchanged while the HTML is fixed per build. Chrome that used to be decided per request (login-page split, global-surface flags) lives in the client `app/components/AppChrome.tsx`.

That is what makes the CSP hash-based: `pnpm build` runs `scripts/generate-csp-hashes.mjs`, which hashes each prerendered page's inline scripts into `.next/csp-hashes.json` and **fails the build** if any page stopped prerendering (the static-routes guard). `proxy.ts` reads the map and emits `script-src 'self' 'sha256-…'` per route; `PRIVACYTRACKER_CSP=enforce|report-only|off` controls the mode, violations post to `/api/csp-report` (public POST, in-memory ring, shown on Diagnostics). Dev keeps `'unsafe-inline' 'unsafe-eval'`. There is no nonce any more — a nonce needs per-request rendering, which is the thing removed.

**`skipTrailingSlashRedirect: true` in `next.config.js` is load-bearing — do not remove it.** Next normally answers `/dashboard/` with its own 308, emitted in `dist/server/lib/router-utils/resolve-routes.js` *before* middleware runs, and that redirect branch returns `resHeaders: null` — discarding not just `proxy.ts`'s headers but the static `headers()` block in `next.config.js` too. The result was a 308 with **zero** security headers next to a 200 carrying six. The flag suppresses Next's version so `proxy.ts` issues the redirect itself (step 0.5, sitting where the router's used to) and it goes out through `attachSecurityHeaders` like everything else. Build the Location with a plain `URL` over `request.url`, **never `request.nextUrl.clone()`** — NextURL's pathname setter reports the new value from its getter but doesn't rebuild `href`, so the redirect serialises with the slash still on and loops forever. Pinned by `tests/e2e/security-headers.spec.ts`, which asserts over real HTTP because the older `tests/app/security-regression.test.ts` calls `proxy()` directly and by construction cannot see a response Next answered without it. One gap remains and is not reachable from app code: Next's repeated-slash / backslash normalisation (`//dashboard`, `/dashboard\stats`) 308s before the route table is consulted at all, so those carry no headers either. Both are bodiless redirects to a same-origin canonical path.

Two things that break the hash model silently, both learned the hard way: (1) **never call `revalidatePath`/`revalidateTag` for a page** — it marks the static route stale, Next re-renders it on the next request and overwrites the prerendered HTML with flight scripts no hash covers, and the page goes blank behind the CSP (nothing server-rendered depends on data any more, so there is nothing to revalidate; `tests/e2e/zz-csp-integrity.spec.ts` runs last and asserts served HTML still matches the map after every other spec's mutations); (2) **inline scripts must be real `<script>` elements in the HTML** — `next/script` with `beforeInteractive` is shipped in the RSC payload and injected at runtime in the App Router, so the build-time hasher never sees it (the a11y pre-hydration bootstrap in `app/layout.tsx` is a plain element for this reason).

**Screenshot OCR is the one place WebAssembly runs, and it has its own policy.** tesseract.js's defaults start its worker from a `blob:` URL and fetch the worker script, the engine and the English model from public CDNs; the CSP refuses that, and the wizard hung on "Preparing screenshot scan…". `scripts/stage-ocr-assets.mjs` (the first step of `pnpm build` and `dev`) copies `worker.min.js`, the three `tesseract-core*-lstm.wasm.js` builds and `eng.traineddata.gz` out of node_modules into the gitignored `public/ocr/`, with `THIRD-PARTY-OCR.md` and the licence texts, and `lib/ocr-assets.ts` points `createWorker` at them (`workerBlobURL: false`). A dedicated worker started from a same-origin URL runs under the policy delivered with ITS script, so `proxy.ts` and `core/src/server/csp_policy.rs` give exactly `/ocr/worker.min.js` a worker policy with `'wasm-unsafe-eval'` and every page keeps its own, which never allows it; the page needs nothing new, as its `script-src 'self'` covers the worker. Keep both halves: moving the keyword onto pages widens every page, and dropping it from the worker breaks OCR silently (the engine's compile error never reaches `createWorker`, which `awaitOcrStart` times out). `tests/e2e/onboard-ocr.spec.ts` scans a real screenshot on both backends and fails on any request that leaves the machine or any CSP report. `stage-site.mjs` and `verify-macos-bundle.mjs` refuse a build without the assets. Bump `tesseract.js` and `tesseract.js-core` together; the staging script stops the build when they disagree.

### API surface (`app/api/*/route.ts`)

Each route is a thin wrapper over `lib/`. Routes that read mutable state use `export const dynamic = 'force-dynamic'`. The public contract is documented at https://docs.privacytracker.privacykey.org/api-reference/introduction — keep those request/response shapes stable when editing. **Every route must also be classified in `scripts/parity/manifest.mjs`** (READS / VOLATILE_READS / MUTATIONS / TEARDOWN / QUARANTINE — the coverage rule at the top of that file): `pnpm parity:manifest`, the `core-parity` CI job and `tests/app/parity-manifest-coverage.test.ts` all walk `app/api/**/route.ts` and fail on an unclassified or phantom route, so add the manifest entry in the same PR as the route.

### Apps grid pagination (large fleets)

`/dashboard/apps` + `/api/apps` were the app's only real scaling bottleneck (see `scripts/stress/REPORT.md`): both serialised the whole fleet per request — 21.8 MB RSC at 5,000 apps — and that repeated multi-MB serialisation starved the event loop for every other endpoint at 10k apps under concurrent sessions. The fix is layered, and the bare public API is unchanged:

- **`GET /api/apps` (bare) still returns the full array** — that's the documented public contract. Pagination is opt-in: the presence of `?limit=1..500` (+ optional `&offset=`) switches the response to a `{ apps, total, limit, offset }` envelope; invalid params → 400. `&meta=grid` additionally bundles `{ profileBadges, pendingChangeCategoriesByApp, userVerdicts, appDeviceMap }` scoped to that page's ids — built by `buildAppGridMeta` in `lib/app-grid-meta.ts`, which fans out to the `appIds?`-scoped variants of the four map helpers (`getProfileBadgesByApp` / `getPendingChangeCategoriesByApp` / `getUserVerdictsByAppId` / `getAppDeviceMap`; omitting `appIds` keeps their legacy full-fleet behaviour).
- **The grid page server-renders only the first `GRID_INITIAL_PAGE_SIZE` (250) apps** via `getAppsPage` (same row shape as `getAllApps`, count CTEs scoped to the page, `ORDER BY name, id` so offset paging is deterministic across requests) plus `countApps()` for the Nav badge and the onboarding redirect. Fleets that fit one page behave exactly as before pagination existed.
- **AppGrid background-hydrates the rest** in 500-row chunks from `/api/apps?limit=…&meta=grid`, appending apps (deduped by id) and merging the side-band maps into state. Every lookup goes through the merged views (`badges`/`verdicts`/`pendingByApp`/`deviceLinks`), never the raw props. All filters/sort/counts run over the full in-memory array once hydration completes — the UX is unchanged, only the transport is chunked. Bulk-scope actions (Sync all, review queue, select mode) are disabled while `apps.length < total` so they never silently operate on a partial fleet; a failed chunk surfaces a retry button.
- **Card rendering is windowed** (120 cards per chunk, IntersectionObserver sentinel + "Show more" button fallback) so DOM size stays bounded regardless of fleet size.
- `refreshApps` (post-sync) re-pages the loaded range instead of hitting the bare endpoint — don't reintroduce a full-fleet fetch on the grid's hot path.

Contract pinned by `tests/app/apps-pagination.test.ts`.

### AI configuration

`lib/ai-config.ts` is the single source of truth for providers (`disabled` | `openai` | `anthropic` | `custom`), default base URLs, default models, and per-provider behavior flags (`providerUsesChatCompletions`, `providerLikelyNeedsChunking`, `providerRequiresApiKey`). `custom` targets Ollama or any OpenAI-compatible endpoint. The legacy `ollama` value is normalized to `custom` in `normalizeAiProvider`. All persisted settings live in the `app_settings` key/value table via `lib/scheduler.ts` (`getSetting`/`setSetting`).

### Backup restore and asynchronous writers

Restore refuses active work before reading an upload and again immediately
before replacing the database. Node's synchronous `restoreBackup` checks
`assertRestoreIdle`; Rust's final check and restore share the connection lock.
Both check the four background mutexes and an in-memory registry, so clearing
a stale mutex cannot hide a still-running writer. Any new asynchronous work
that carries database state across an await and writes it back must stay in
`withDatabaseWork` (`lib/database-work.ts`) or hold a `live_runs::enter_work`
guard (`core/src/server/live_runs.rs`) through its final write. Existing bulk
runners are registered too. Register detached work before spawning it and
carry the guard into the task; registering after spawn leaves a restore gap.
The Rust async route dispatcher covers handlers, but detached tasks, background
ticks and async GET handlers need their own lifetime. The Node rollback has
these guards too; they do not change the legacy Wayback import algorithm.

### Background sync

**The schedule defaults to Manual, except for Monitor.** `POST /api/focus` with the Monitor goal calls `applyMonitorSyncDefault` (`lib/scheduler.ts`, mirrored in `core/src/server/writes.rs` `focus`), which sets `sync_schedule = daily` only when no schedule is stored. A stored `sync_schedule` is the user's choice (only `POST /api/settings` writes it), so an explicit Manual or Weekly is never overridden, and nothing reverts the default when Monitor is turned off. Keep it that way: do not add another writer of `sync_schedule` that is not a user's choice, or the "never chosen" test stops meaning anything. When the default writes, it also stores `sync_schedule_default_at`, and `getSchedulerStatus` (and the Rust `sync_status` / `scheduled_check`) count the schedule from `max(last_auto_sync, sync_schedule_default_at)`: an install that has never synced would otherwise be due at the first tick, 15 s after boot or right after onboarding, re-fetching every app the import just fetched (and, in the E2E suite, reaching the real App Store from any spec that saves a Monitor focus and seeds apps). `lastRun` stays the last real sync.

`instrumentation.ts` runs on Node server startup (`instrumentationHook: true` in `next.config.js`), sets a 30-minute ticker, checks `getSchedulerStatus().isDue`, and calls `runScheduledSync()` which re-scrapes every app with `resync=true`. `sync_running` acts as a cross-request mutex stored in `app_settings` — respect it if you add another entry point that could trigger sync. As of the sync-resume refactor, `runScheduledSync` is a thin adapter over `runBulkSync` in `lib/sync-bulk-runner.ts`; the runner owns the durable queue, per-app state blob (`sync_bulk_state`), and activity/audit rows. Apple's 429 handling is unchanged — the runner bails out of the loop on the first 429, records a `partial` activity row with `rateLimited` totals, and **still clears state + mutex cleanly** so the next scheduled tick (30 mins away) can retry fresh. That's deliberately different from a process-kill: 429 is an expected recoverable condition, not a crash.

### Crash-safe resume (all three jobs)

Three bulk runners now share the same crash-safe pattern: wayback (`lib/wayback-bulk-runner.ts`), App Store sync (`lib/sync-bulk-runner.ts`), and privacy-policy sync (`lib/policy-bulk-runner.ts`). Each one pairs a state module (`*-bulk-state.ts`) with a runner, persists the queue + totals after every app boundary, and honours `initiator: 'manual' | 'scheduled' | 'resume'` so resumed runs can be identified in UI + activity logs. A resumed blob still names whoever started the run, so each runner's resume branch overwrites `initiator` with its caller's (`resume` from the boot check, `manual` from Wayback's Resume queue) before the first write; without that, nothing that labels a restart resume ever fires (pinned by `tests/app/bulk-resume.test.ts`). A resumed App Store sync therefore records as `scheduled_sync`, as the Upgrading docs describe. Keys in `app_settings`:

- wayback: `wayback_import_running` (mutex), `wayback_bulk_state` (blob)
- sync: `sync_running` (mutex, reused from the old scheduler), `sync_bulk_state` (blob)
- policy: `policy_sync_running` (mutex, reused from the old route), `policy_bulk_state` (blob)

On startup, `instrumentation.ts` schedules three staggered resume checks (8s / 10s / 12s) — each one inspects its own state blob and (a) no-ops when nothing's pending, (b) heals a stale lock (mutex held but no queue) by clearing it and firing a `*_stale_cleared` notification, or (c) raises a resume notification, writes a "Sync resumed" activity row, and spawns the runner with `initiator: 'resume'` fire-and-forget. Synthetic notification app ids are `__wayback_resume__`, `__sync_resume__`, and `__policy_resume__`. The resume notifications live in `lib/notifications.ts` as `createWaybackResumeNotification`, `createSyncResumeNotification`, and `createPolicyResumeNotification`.

**A check never resumes a run its own process started.** From the database, a run started in the first 8/10/12 s after boot (Settings' "Sync now", or the deferred policy fetch that a single app's sync schedules) looks exactly like a crash-left one: a blob with pending work and a held mutex. Before the guard, the check "resumed" it: a second runner on the same queue, every pending app fetched twice, and a "resumed after server restart" notification with no restart. Each runner now registers itself as live until it settles (`withLiveBulkRun` in `lib/live-bulk-runs.ts`, an in-memory registry on `globalThis`), and each check returns before touching anything while its job is live. The registry dies with the process, so a crash-left run is still resumed. `core/src/server/live_runs.rs` is the Rust side, keyed by the server's connection because one Rust process can hold several servers. Pinned on both sides by `tests/app/bulk-resume-live-run.test.ts` (the real `register()` closures) and `core/src/server/live_runs_tests.rs`; the runner oracles don't cover this interleaving.

`GET /api/tasks/active` returns a unified `{ wayback, sync, policy }` snapshot (each with `running`, `initiator`, `currentAppName`, `summary`, `runId`). `TaskCenter` (`app/components/TaskCenter.tsx`) polls it every 4 s and surfaces any running job where `initiator === 'resume'` as a dropdown row tagged "Resumed after restart" — keyed by job name + runId so a new resume cycle replaces the old card cleanly. Manual runs are left alone because the calling UI (SettingsView) already owns their `startTask` handle; filtering to resume-only prevents duplicate cards. The per-job GETs (`/api/wayback/import-all`, `/api/policy/sync-all`) remain the source of truth for their own detailed progress UIs.

### Health check + self-heal (24h)

`lib/health-check.ts` runs a periodic health check + **non-destructive** self-heal so a long-running process (the Docker image, or the desktop app, either of which can run for weeks) keeps the hygiene that today only happens at boot. `instrumentation.ts` adds a ticker — first run **60s after boot** (deliberately after the 8/10/12s resume healers, so a freshly-resumed run isn't mistaken for a dead lock), then every 24h. The scheduled tick is gated by `health_check_enabled` (default on); a manual run always proceeds. `runHealthCheck({trigger})` is synchronous, takes its own `health_check_running` mutex (5-min stale TTL, cleared unconditionally at boot like the import-queue lock), and never throws — failures fold into the result as `status:'error'`.

**Scope is intentionally conservative** (chosen at design time): heals are **non-destructive only** and the **activity log is the only surface** (no bell, no webhook). Each run writes one `health_check` activity row (status `ok`/`partial`/`error`, full `HealthCheckResult` in `detail`) and persists the result to `app_settings` (`health_check_last_result`, `health_check_last_run_at`).

- **Auto-heals (non-destructive):** PASSIVE WAL checkpoint when `walBytes > health_check_wal_checkpoint_mb` (default 64); clear provably-dead bulk locks (sync/wayback/policy) + the import-queue lock; reset `privacy_policy_analyses.run_status='running'` rows older than `health_check_stuck_run_hours` (default 6, age-gated so a live run is never flipped).
- **Report-only (never auto-fixed):** memory (`heapFractionUsed`>0.85, `rssMb`>`health_check_rss_warn_mb`), event-loop severity, DB fragmentation (`utilisationPct`/`freelistCount` — reported but NOT a warning, since VACUUM is excluded), `foreign_keys` must be 1, table counts, and **orphan rows** in `manual_app_events`/`manual_app_policy_versions` (counted, never deleted). Integrity check is opt-in (`health_check_integrity_enabled`, default off) + size-gated (`health_check_integrity_max_mb`, default 256) + skip-if-bulk-active.
- **Excluded by scope:** VACUUM; pruning notifications/snapshots; deleting orphan/log rows; bell/webhook alerting.

**Safety contract (don't weaken these):** (1) WAL checkpoint is **PASSIVE, not TRUNCATE**, and skipped when any bulk job is active — the db-worker (`lib/db-worker.cjs`) holds a separate writer connection on the same WAL, so TRUNCATE could block/throw `SQLITE_BUSY`. (2) A bulk lock is cleared **only when provably dead**: `mutex held AND (no state blob OR no pending work OR no progress in > stale margin [default 6h]) AND not paused AND not cancel-requested`. The runners rewrite their state blob (bumping `updatedAt`) at every app boundary, so a slow-but-live run always looks recent and is never cleared. Predicate-eval and lock release run in one synchronous slice (no `await` between) so check-and-act is atomic; a backwards clock (`now - updatedAt < 0`) conservatively does NOT clear. (3) All write-heals are additionally gated on "no bulk job active" so they never contend with the worker; read-checks always run. Each heal is its own `db.transaction`.

Surface: `GET /api/diagnostics/health` returns the last `HealthCheckResult` (or `{neverRun:true}`); `POST` runs one on demand (admin-token gated + rate-limited, mirroring `app/api/diagnostics/database/route.ts`). The activity feed renders `health_check` rows via the existing fallback-tolerant `ACTIVITY_TYPE_LABELS`/`ACTIVITY_TYPE_ICONS` maps in `app/components/settings/ActivityLogPanel.tsx`. Contract pinned by `tests/app/health-check.test.ts` (notably the "live run is NOT cleared" case).

### Privacy-profile presets

`PrivacyProfileEditor` exposes four named whole-profile shortcuts above the existing per-category strip: **Strict**, **Balanced**, **Anti-tracking only**, and **Permissive**. They live in `lib/privacy-profile.ts` as `PROFILE_PRESETS` (the tier maps), `PROFILE_PRESET_META` (label / icon / `severityCls`), and `PROFILE_PRESET_KEYS` (the canonical order rendered in the UI). Every preset is **complete** — it covers all 14 categories from `PROFILE_CATEGORY_KEYS` — so applying one always produces a deterministic profile and `matchPreset(profile)` can round-trip the choice back to the active pill. A single per-row edit drops the highlight, signalling "this is now custom".

`PROFILE_PRESETS.balanced` is locked to `DEFAULT_PROFILE` by reference (`{ ...DEFAULT_PROFILE }`) and has a regression test pinning the equality. If you change `DEFAULT_PROFILE` you change the Balanced preset — that's intentional, but worth knowing because returning users with the Balanced highlight will silently migrate to the new tier set. `anti_tracking` always sets every category to `linked` (only third-party tracking flags); `permissive` mostly sits at `tracking` but pulls health / financial / location to `linked` and `sensitive_info` to `not_linked` so the profile is meaningfully different from "no profile". `strict` is asserted to never be more permissive than `permissive` on any category — the test catches accidental drift.

The editor takes an optional `confirmOnPresetApply` prop (default `true`). When the local state is non-empty and doesn't already match the clicked preset, an inline confirm bubble appears under the pill before overwriting; the bubble is the only place a preset can wipe user customisations. `PrivacyProfileSetup` (the onboarding screen) sets it to `hasExistingProfile` so first-time users — whose editor state is just a preloaded `DEFAULT_PROFILE` — can explore presets without nag confirms. `SettingsView` keeps the default `true`.

**Adding a new preset.** (1) Append the key to `PROFILE_PRESET_KEYS`, (2) add complete tier maps under `PROFILE_PRESETS`, (3) add meta under `PROFILE_PRESET_META` (pick a `severityCls` so the active-pill accent walks the green→red gradient sensibly), (4) add `labels.<key>` + `descriptions.<key>` strings under `settings.profile_editor.presets` in `locales/en.json` (Crowdin handles other locales — see Translations), and (5) extend the asserts in `tests/app/profile-presets.test.ts` if the new preset has invariants worth pinning.

**Audit-bundle pass-through.** `buildAuditBundle` runs `matchPreset(getPrivacyProfile())` at export time and emits the result as `recommender_profile_preset` (alongside the raw `recommender_profile`). The field is optional in the bundle type so v1/v2 readers keep working unchanged — `BUNDLE_VERSION` stays at 2 since the field is purely additive. The importer reads it back through to `ImportSummary.recommenderProfilePreset` and `recommender_profile_suggestion.preset` in `app_settings`; `AuditBundleImport.tsx` renders "Recommender used the *Strict* preset" both in the preview modal and the post-import banner using the existing `settings.profile_editor.presets.labels.*` strings.

**Activity-log pass-through.** `PUT /api/privacy-profile` records a `profile_preset_applied` activity row whenever a save crosses a preset boundary — picking a preset, switching presets, or clearing a previously-set profile. Custom-to-custom edits (single-row tweaks inside a non-preset state) intentionally don't fire; the activity log is for noteworthy state transitions, not the editor's debounced keystrokes. The pure helper `describePresetTransition(old, new)` in `lib/privacy-profile.ts` is the single source of truth for when to write a row and what `summary` / `detail` to attach. The detail blob carries `{ from: ProfilePresetKey | null, to: ProfilePresetKey | null, cleared?: true }` so the activity feed can render "from {Label} to {Label}" without re-running `matchPreset`.

### UI

Server components under `app/dashboard/**` hand off to client components in `app/components/`. Global tokens and severity/category styling live in `app/globals.css` and `lib/privacy-meta.ts` (`SEVERITY_CONFIG`, `CATEGORY_META`). The `@/*` TS path alias maps to the repo root.

**Settings and onboarding are split; the other big surfaces are not (yet).** Two of the four large `*View.tsx` / `*Wizard.tsx` components were dismantled over a long refactor campaign, and the shape that produced them is documented — read the contract before adding to either area:

- **Settings** — `app/components/settings/` (30 components, its own `README.md`). `SettingsView.tsx` is down to ~2.1k lines of genuinely shared state, the loader, composition and modal wiring. Sections are explicit-prop components; four subsystems (`use-wayback`, `use-profiles`, `use-backup`, `use-deployment`, plus `use-activity-log`, `use-import-history`, `use-ai-settings`) live in `lib/use-*.ts`.
- **Onboarding** — `app/components/onboard/` (12 components, its own `README.md`). `OnboardWizard.tsx` is a ~230-line shell over `lib/use-onboard-wizard.ts`; the wizard is one state machine, so the steps take a single object prop rather than explicit props. That difference from settings is deliberate and the READMEs explain when each shape applies.
- **Not split:** `AppDetailView.tsx` (~4.7k), `CompareAppsView.tsx` (~4.0k), `AppGrid.tsx` (~3.0k). Treat the two READMEs as the playbook if you take one on.

**Settings is served from four group routes**, derived from `GROUP_SECTIONS` in `app/components/settings/section-groups.ts`: `/dashboard/settings/{you,sync,policies,admin}`. `/dashboard/settings` itself is a *landing that forwards* — it cannot forward on the server, because what decides the destination is the URL fragment and fragments are never sent to the server, so `SettingsLandingRedirect` (client) does it. Every previously-published anchor still resolves; that is a contract, not an accident (`/privacy-policy`, the notification bell and `TaskCenter` all deep-link into settings). When adding a section, add its id to `GROUP_SECTIONS` — the sidebar, the scroll-spy and the anchor routing all read from there.

**CSS ownership is documented in [docs/CSS.md](docs/CSS.md).** Co-located plain CSS next to its component (matching the repo's existing precedent), with an explicit list of what stays global — tokens, severity/category styling, the `data-a11y-shapes` clip-paths, and cross-surface primitives (`.modal-overlay`, `.btn*`, `.settings-section*`). Class names are load-bearing (e2e selectors, `data-flag-target`, the a11y clip-paths), which is why CSS Modules were rejected. `tests/e2e/visual.spec.ts` is the screenshot net for CSS moves — deliberately local-only (`VISUAL=1`, gitignored baselines), because baselines are platform-specific and app screenshots stay out of the public repo. Its `beforeEach` builds a FIXED two-device fleet with differing owners (`ensureDeviceFixture`) rather than deleting devices down to nothing: with zero devices the nav picker renders nothing at all, so the whole device-scope chrome sat outside the net. The fixture is idempotent because `devices.delete` and the flag-override endpoint are both rate limited server-side, and re-running the setup once per shot was throttled into inconsistent state (visible as `DENY feature_flag.override` lines, which also meant later shots were taken with sections missing).

Two capture rules were learned the hard way when the device shots were added, and apply to any new shot of overlay chrome. **Shoot the element, not the page**, when the subject is an overlay: the drawer and the popover are narrower than the viewport, so a page shot captures whatever the grid behind them happens to render, and that varies with what earlier specs left in the DB. Masking cannot substitute — Playwright paints masks ON TOP, so masking the page paints over the overlay itself. **Budget a few pixels for `backdrop-filter` surfaces**: glass computes its own pixels from what is behind it, so the blurred fringe at a rounded corner moves even when the frame is otherwise identical (`GLASS_EDGE_TOLERANCE`, set two orders of magnitude below any real regression this net has caught). Long pages with derived content need the same care — the Stats shot is scoped to `.page-header` because its policy radar auto-selects which apps to plot.

Two process rules for reading the net's results. **Re-run it after rebasing onto `main`, before calling it green** — local baselines only know the tree they were captured from, and a run that predates the rebase says nothing about what gets pushed. **When an old and a new baseline differ, decide what's real with Playwright's own comparator** — swap the old set into `tests/e2e/visual.spec.ts-snapshots/` and run the current tree against it — not with an any-pixel image diff, which over-reports: most of what it flags on overlay shots is the page ghosting through `backdrop-filter` glass, below Playwright's per-pixel threshold. `~F` in a captured shot is the spec's date-freezer token, not product copy.

**Colour is never the sole semantic signal.** Two parallel mechanisms enforce this:

1. **Always-on baseline (WCAG 1.4.1).** Every coloured pill, badge or chip carries either a text label or an `aria-hidden` glyph alongside the colour. `SEVERITY_CONFIG` defines an `icon` per severity in `lib/privacy-meta.ts` — every `.severity-badge` renderer wraps the icon in an `aria-hidden` span and surfaces a text label next to it. Diagnostics pills with status meaning (`.diagnostics-pill.diagnostics-severity-*`) ship with a `✓ / ⚠ / ✕` glyph prefix. The `FocusFlagMatrix` cells prefix their authored value with a `✓ / ✕ / ▾ / ·` glyph. Verdict-picker `is-active` chips/options gain an inset `box-shadow` ring (in addition to the coloured tint) so the active state reads structurally, not chromatically.
2. **Opt-in `data-a11y-shapes="on"`.** Quick-toggle in `AccessibilityQuickToggles.tsx` writes `html[data-a11y-shapes="on"]` (localStorage `a11y-quick-shapes`, pre-hydrated in `app/layout.tsx`). CSS clip-paths rebuild colour-only dot/marker surfaces as distinct polygons. Today the toggle covers:
   - `.change-dot-privacy` → triangle (AppGrid pending-changes dot)
   - `.change-dot-accessibility` → 5-pointed star (AppGrid pending-changes dot)
   - `.timeline-dot.has-changes` → triangle (ChangelogTimeline)
   - `.timeline-dot.no-changes` → square (ChangelogTimeline)
   - `.timeline-dot.first-sync` → diamond (ChangelogTimeline)
   - `.timeline-dot.wayback` → plus (ChangelogTimeline; also drops the rectangular outer ring so the polygon stays clean)

Shape vocabulary is disjoint — no glyph carries two meanings. Adding a new shape means picking from the unused pool (currently hexagon, cross, dots/stripes) and adding both the CSS clip-path and a legend entry under `a11y_quick.shapes_legend_*` in `locales/en.json` (mirrored in the legend block of `AccessibilityQuickToggles.tsx`).

**Apple's privacy-label classes have one chip, one vocabulary and one colour.** `app/components/LabelClassChip.tsx` (co-located `label-class-chip.css`, mapping in `lib/label-class.ts`) renders a class as the `PrivacyTypeIcon` glyph plus a short word from `label_class.*` ("Tracks you", "Linked to you", "Not linked", "Not collected"), the full Apple name from `severity.*` in its `title`, and an optional count form (`<num>` tag in the ICU message, 20px tall, 12px numerals) and `sm` size for inline sentences. Use it wherever a class is named or counted: app cards, dashboard rows, the "Consider replacing" and shortlist mismatch sentences (through `template_rich` tags, because `t.rich` takes tag functions, not React nodes), the privacy map and Privacy Labels headers, the change-review pills and the Compare grid's cells and profile column; the Stats legends and the shared image read the same `label_class.*` words. Colour comes only from the `severity-track` / `severity-linked` / `severity-unlinked` / `severity-not-collected` rules in `app/globals.css`, whose tint is opaque (`color-mix(hue 12%, var(--bg-2))`) so the plain token hue clears 4.5:1 on every stack in all three themes; a translucent tint over the change-review panel's tinted rows put red at 3.7:1 in dark mode, and mixing the text toward `--text` to compensate read as khaki. Do not add a per-surface chip colour, and keep `severity-badge` on the chip: `tests/e2e/a11y.spec.ts` waits for `.severity-badge.severity-unlinked` on the privacy map. The Definitions page keeps the full Apple names (it defines them) and the profile editor keeps its tolerance pills. Pinned by `tests/app/label-class.test.ts`.

### Lint + format (Biome via Ultracite)

Lint AND format both run through `@biomejs/biome` (`pnpm lint` = `ultracite check`, `pnpm lint:fix` = `ultracite fix`). ESLint and Prettier are gone — Biome handles both jobs in a single pass. The config lives in `biome.jsonc`, which `extends` the `ultracite/biome/core` + `/react` + `/next` presets and applies a set of project-specific overrides on top:

- **Five a11y rules explicitly `off`** (`useSemanticElements`, `useAriaPropsSupportedByRole`, `noNoninteractiveElementInteractions`, `noStaticElementInteractions`, `useKeyWithClickEvents`) because the patterns they flag are deliberate in this codebase: custom button-styled radios/checkboxes/groups in the privacy/accessibility editors, and modal overlays that use `<div onClick={onClose}>` for click-outside-close with Escape-key handling at the parent. The `biome.jsonc` block has an inline comment block explaining each rule's rationale — keep that comment in sync if you re-enable any of them or want to migrate the underlying patterns to native inputs.
- **Convention-driven `off` overrides** ported from the old ESLint policy: `noExplicitAny`, `noNonNullAssertion`, `useExhaustiveDependencies` (next-intl `t*` is stable), `useFilenamingConvention` (mixed kebab + PascalCase by design), `noImgElement` (App Store artwork is cross-origin), `noDangerouslySetInnerHtml` (DOMPurify-sanitised), `useNumericSeparators` (broke CSS `z-index` literals on autofix), and a handful of stylistic rules.

If you add a new project that should be lint-consistent with this one, copy `biome.jsonc` verbatim plus the `@biomejs/biome` + `ultracite` devDependencies. Each repo owns its own copy — there's no shared `@privacykey/biome-config` package.

### Disclosure pages (`/privacy-policy`, `/legal`)

Both pages are server components sharing the `.legal-layout` / `.legal-sidebar` / `.legal-content` CSS primitives in `app/globals.css`, and both are linked from the hovering bottom-left pill (`app/components/SiteInfoHint.tsx`).

**Fonts are self-hosted.** Inter v4.1 (SIL OFL-1.1) ships as two woff2 files in `public/fonts/` — `InterVariable.woff2` + `InterVariable-Italic.woff2`, with `Inter-LICENSE.txt` alongside. `app/globals.css` declares them via `@font-face`; `app/layout.tsx` preloads the upright woff2. No Google Fonts, no CDN round-trip. When you upgrade Inter, download the new release from https://github.com/rsms/inter/releases/latest (or from the mirror at https://registry.npmjs.org/inter-ui — same files, published by rsms), drop the woff2s into `public/fonts/`, refresh `Inter-LICENSE.txt`, and bump the `'Inter typeface'` entry's `version` string in `app/legal/page.tsx`. That entry is the one manual version string on the page — see below.

**Legal page versions are read from `package.json` at build time.** `app/legal/page.tsx` imports `../../package.json` and every dependency entry calls `pkgVersion('pkg-name')` instead of hard-coding a string. The helper pulls from either `dependencies` or `devDependencies`, strips the `^`/`~`/`>=`/etc. range prefix, and throws if the name isn't present — better a failed build than rendering `undefined` on a legal disclosure. So bumping a dep (`pnpm add next@latest`, etc.) is a one-file change and `/legal` picks up the new version on the next build automatically; **do not** re-edit `app/legal/page.tsx` to change a version string unless you're adding / removing / renaming the entry itself. The one exception is the `'Inter typeface'` entry — Inter isn't an npm dep so its version is still hard-coded; bump it when you refresh the woff2s.

**Cross-page deep-link pulse.** `/privacy-policy` links to `/dashboard/settings/policies#ai-summaries` to send users to the AI provider card (it links straight to the group route, so no client-side forward is involved; a bare `/dashboard/settings#ai-summaries` still works, via the landing redirect). `SettingsView`'s hash `useEffect` listens for `#ai-summaries` (alongside the existing `#ai-timeouts` handler) and toggles `.settings-section-pulse` on the target for 1.6 s — reusing the `pmap-card-target-pulse` keyframes so the flash matches Privacy Map and timeline deep-links. If you add another pulse-worthy settings target, extend that single `useEffect` (don't add a parallel one) and add the id to the scroll-margin rule.

**Pre-filled GitHub issue link.** The "Questions or corrections" section on `/privacy-policy` links to `issues/new?template=bug_report.yml&report-type=Privacy%20policy%20concern%20or%20correction&source-page=/privacy-policy`. The old standalone `privacy-policy.yml` template was folded into `.github/ISSUE_TEMPLATE/bug_report.yml`; keep the URL structural (template + field-id prefills) and let the YAML template own the content and placeholders. The repo URL lives in a `GITHUB_REPO` constant at the top of `app/privacy-policy/page.tsx` — keep it in sync with `README.md`, `.github/SECURITY.md`, and the Homebrew tap if the repo is ever renamed. **Do not** revert to stuffing `title=` / `body=` query params with HTML-shaped strings like `<!-- comment -->` — browser XSS heuristics and some corporate proxies flag `<!--` in URL query strings and block the click before the request ever reaches GitHub.

## Translations

Translation regression checks have three distinct scopes: `pnpm lint:i18n`
checks locale-key parity, `tests/app/i18n-attr-literals.test.ts` checks
assistive attributes, and `tests/app/i18n-text-literals.test.ts` ratchets visible
JSX copy against its checked-in baseline. The visible-copy scanner lives in
`tests/helpers/i18n-text-scanner.ts` and uses Babel's TypeScript/JSX parser,
independently of the TypeScript compiler API. Keep scanner behavior covered by
`tests/app/i18n-text-scanner.test.ts`; parser failures must fail the check.
Do not regenerate the baseline merely to accommodate parser changes — compare
findings, including duplicate counts and source snippets, and review differences.

**Locale is resolved on the client.** `i18n.ts` fixes the server side to the default locale (no `cookies()` read — that read used to make every route dynamic); `app/components/LocaleProvider.tsx` reads the `NEXT_LOCALE` cookie in the browser and dynamically imports the matching `locales/<code>.json`. Server-rendered copy is therefore build-time English by design and limited to `generateMetadata` titles (localised after mount by `app/components/RouteTitle.tsx`, whose map is cross-checked by the ledger test) and the `<noscript>` fallback. Translated page bodies live in client components under `app/components/content/`.

Localised UI ships through next-intl. `locales/en.json` is the source of truth; every other `locales/<lang>.json` is round-tripped through Crowdin (free OSS plan) so non-developer reviewers can edit copy in a friendly UI without touching JSON. The full workflow — Crowdin project setup, repo secrets, the weekly pull-request cycle, and how to add a new locale — lives at [Translations](https://docs.privacytracker.privacykey.org/develop/translations). The short version for daily work is: edit `locales/en.json`, run `pnpm lint:i18n` to catch parity drift, push to main, and the GitHub Action handles the rest. That action (`.github/workflows/crowdin.yml`) needs the `CROWDIN_PROJECT_ID` and `CROWDIN_PERSONAL_TOKEN` repository secrets and the repository setting that lets Actions open pull requests. Without the secrets it skips with a notice rather than failing; every run before that guard failed for exactly that reason, and the workflow was disabled. Until the secrets exist and the workflow is re-enabled, `zh.json` is maintained by hand in the same PR as the `en.json` change.

ICU placeholders (`{count, plural, one {# app} other {# apps}}`, `{name}`, etc.) are validated by Crowdin on upload and by `next-intl` at render. Don't strip braces or rename placeholders without coordinating across both bundles. Brand names (privacytracker, App Store, Apple Configurator, ToS;DR, PrivacySpy) stay in English in every locale; they're proper nouns. Module-level English fallback maps in components (e.g. `RISK_LABEL` in HomeView, `CATEGORY_META` in lib/privacy-meta) are intentionally kept after the JSX swapped to translator lookups — they document what the keys mean for future contributors and serve as the safety net when a translator key is missing.

The privacy-profile badge type carries a `kind: 'no_profile' | 'match' | 'mismatches'` discriminator alongside its English `label` / `description` fallbacks; client code resolves the localised label via `localiseBadgeLabel(tBadge, badge)` from `lib/i18n-meta.ts` rather than reading the English fields directly. `describeWorstMismatchLocalised` plays the same role for the worst-mismatch sentence on dashboard banners. The English-only `summariseBadge` / `describeWorstMismatch` helpers stay around for notification + audit-bundle exports that compose plain-text strings server-side.

## Session continuity protocol

Long sessions (audits, refactors, multi-PR work) often span context
resets or multiple Claude Code invocations. To survive that and let
`/resume` pick up cleanly, every session maintains a single state blob
at `.claude/state/session.json` — gitignored, per-developer, written
by the assistant via `Write` after every completed todo.

**Schema** (one object, no top-level array):

| Field | Type | Notes |
|---|---|---|
| `schema_version` | number | Bump on breaking shape changes. Current: `1`. |
| `current_goal` | string | One-sentence statement of what we're working on. |
| `started_at` / `updated_at` | ISO timestamp | UTC. |
| `status` | `"in_progress" \| "blocked" \| "completed"` | Drives `/resume` behaviour. |
| `branch` | string | Optional — the git branch the work targets. |
| `completed[]` | `{ task, outcome, files, completed_at }` | Append-only audit trail. |
| `pending[]` | `{ task, context }` | `/resume` continues from `pending[0]`. |
| `open_questions[]` | `{ question, asked_at, answer }` | `answer` is `null` until the user replies. Never re-ask a question whose `answer` is non-null — apply the stored answer directly. |
| `key_files[]` | string[] | Relevant paths touched this session, for quick re-priming. |
| `decisions[]` | `{ decision, rationale, made_at }` | Non-obvious judgement calls worth keeping. |
| `follow_ups_for_user[]` | string[] | Things the user needs to do outside this session (manual smoke tests, Crowdin reviews, etc.). |
| `git_commits_in_session[]` | `{ sha, message }` | Commits the assistant created this session. |

**Update cadence:**

1. After completing any todo, move it from `pending[]` to `completed[]`,
   record `outcome` + `files` + `completed_at`, and write the file.
2. After a user answer, fill the matching `open_questions[].answer`.
   Don't delete the question — the rationale stays useful for audit.
3. After a non-obvious decision, append to `decisions[]`.
4. When the user states a new goal, archive the current session (e.g.
   rotate to `.claude/state/session-{timestamp}.json`) and start a
   fresh blob — never silently overwrite history.

**Resuming:** the user invokes `/resume` (slash command at
`.claude/commands/resume.md`, which IS checked in). That reads
`.claude/state/session.json`, prints a short status summary, and
continues from the next pending todo without re-asking already-answered
questions. If the file is missing or `status === "completed"`, the
command reports that explicitly rather than fabricating work.

**Why gitignored:** the state file is a personal scratch pad — committing
it would create merge conflicts across developers. The shareable parts
of the protocol (`.claude/commands/`, this section, the schema) are
checked in so every clone behaves the same way. See `.gitignore` for
the exact pattern.

## Things that commonly trip people up

- The App Store page parser depends on Apple's HTML. If labels suddenly stop appearing, the first suspect is the shelf fallback chain in `saveToDb` (modern: `serialized-server-data` → `shelfMapping.privacyTypes.items`, fallback: `privacyHeader` flatten, fallback: `pageData.shelves`, fallback: `extractFromShoebox` for the historical Ember/FastBoot shape) or the privacy-policy link regex (which must handle both straight `'` and curly `’` apostrophes in the "Developer's Privacy Policy" aria-label). The shoebox extractor is also what lets the Wayback importer reach back to Q1 2021 — it must probe *both* shoebox shapes: `shoebox-media-api-cache-apps` (late 2021 – Nov 2025, JSON-string values keyed by API URL, record at `d[0].attributes`) and `shoebox-ember-data-store` (Feb – ~Oct 2021, plain objects keyed by app id, record at `data.attributes`). Until the second shape was added every 2021 capture failed as `skipped_parse_failure`, so the floor was documented but never reached. Captures from the first weeks of Feb 2021 may legitimately carry no `privacy` attribute at all (Apple was still rolling label data into the web pages); those land as `skipped_no_labels` — counted as skipped, not failed — so a run over them isn't flagged "partial" forever. `skipped_parse_failure` is reserved for HTML that isn't a recognisable product page at all.
- **The admin session cookie is not the token.** `POST /api/auth/admin-token/login` stores `adminSessionCookieValue()` (`lib/admin-auth.cjs`): HMAC-SHA256 of `AUDITOR_ADMIN_TOKEN` under a 32-byte secret minted once per process and kept at `globalThis[Symbol.for("privacytracker.admin-session-secret")]`, so the proxy's and the routes' copies of the module agree and a restart or rotation signs everyone out. The cookie path accepts that value or the raw token; the header accepts the raw token only. Every `pt_admin_token` cookie is tried, so a cookie planted by a sibling port or parent domain cannot shadow the real one. `core/src/server/auth.rs` mirrors all of it; `extract-maintenance-cases.mjs` pins the secret to 32 bytes of `0x5a` and `maintenance_tests.rs` sets the same, which is how the recorded login `Set-Cookie` replays. A `__Host-` prefix was considered and rejected: it needs `Secure`, which a plain-HTTP LAN install cannot set.
- **Never run a regex with `[\s\S]*?`, `[^>]*` or `[^>]+` over a whole fetched policy page.** V8 backtracks: a block pattern rescans to the end of the page for every opener without a closer, and `<[^>]+>` rescans to the next `>` for every `<` before it, so a page a developer shaped for it held the event loop for seconds per megabyte. `lib/policy-html-scan.ts` holds linear-time scanners for every pattern `lib/privacy-policy.ts` used to run over a page (block strip, landmark roles, chrome containers, block-to-text, title/main/body, the second-pass containers, meta refresh, script blocks, the "Privacy Policy" link) and for the chunk slicer. Most reproduce their former regex exactly; the two container scanners follow the Rust core's scanners for the same backreference patterns (`core/src/policy/text.rs`), and both sides remember a closer found absent so unclosed containers cost one scan. `tests/app/policy-html-scan.test.ts` fuzzes each scanner against the regex it replaced and times the shapes that stalled; a new pattern over page HTML goes in that module with both checks.
- `apps.id` is the numeric Apple track ID extracted from `/id(\d+)` in the URL — not a UUID. Snapshots, privacy rows, and notifications all key off it.
- When adding new privacy fields, remember the diff is computed against `buildSnapshot(appId)` *after* `saveToDb` has already wiped and re-inserted `privacy_types` for that app. Capture `previousSnapshot` *before* calling `saveToDb`, mirroring the existing flow.
- `privacy_policy_analyses.status` must be one of `POLICY_ANALYSIS_STATUSES` (`lib/policy-summary-meta.ts`). `hydratePolicyAnalysis` reads anything else as `analysis_error`, which the AI Policy tab renders as a failed AI run, the activity log records as "Policy summary failed" and the bulk runner counts as failed. Two writers got this wrong: the run marker's `'pending'` placeholder (PR #275) and the audit-bundle importer's `'ok'`, whose stored rows `lib/db.ts` and `core/src/db.rs` repair on open. The placeholder is never a result: a run that returns before its first real write deletes it (guarded on `status = 'pending'`) and returns null, as a first fetch stopped by the kill-switch and a Summarise with nothing stored both do. A new writer picks a real status; a new status is added to that list, `getPolicyStatusMessage` in `PolicySummaryPanel`, the bulk runner's `classifyOutcome` and the Rust list in `core/src/server/policy.rs` together.
- **The desktop app ships no Node.** The Node sidecar (a bundled Node binary running a standalone Next.js tree, extracted into the data directory) was how releases up to v0.1.2 ran; it was retired ahead of v0.3.0, together with `src-tauri/src/sidecar.rs`, the `rust-backend` cargo feature, `scripts/fetch-node-sidecar.sh`, `scripts/stage-standalone.mjs`, `pnpm build:standalone`, the `tauri.rust.conf.json` overlay and `entitlements-rust.plist` (now simply `entitlements.plist`). `just tauri-dev` / `just tauri-build` need nothing fetched. `embedded.rs` still deletes the `standalone/` tree an upgraded install has left in its data directory. The Docker image's `node` stage is a separate rollback and stays.
- Adding a new Tauri `#[tauri::command]` requires updating **three** places, not one. The command goes in `invoke_handler!` inside `src-tauri/src/main.rs`, the same bare name goes in the `AppManifest::new().commands(&[...])` list inside `src-tauri/build.rs` (so `tauri-build` generates the `allow-<command>` permission manifest under the `__app-acl__` namespace), and a corresponding `"allow-<kebab-cased-command>"` entry — *no namespace prefix* — goes in `src-tauri/capabilities/main.json`. Commands registered via `generate_handler!` are APP-level, not plugin-level; the right tauri-build API is `AppManifest`, not `InlinedPlugin`. We learned this the hard way: InlinedPlugin generates a parallel-looking manifest but capability references like `appcmd:allow-X` resolve against the `appcmd` *plugin*'s command table, which is empty (the commands live in the app's table), and every invoke fails with "Command X not allowed by ACL". `AppManifest` puts the permissions under `tauri_utils::acl::APP_ACL_KEY = "__app-acl__"` — and the resolver (`tauri-utils/src/acl/resolved.rs`) defaults unprefixed identifiers to that key, so bare `"allow-check-cfgutil"` in capabilities Just Works.

- The capability also needs `"local": true` AND a `"remote": { "urls": [...] }` entry that matches the webview's actual URL. For us that is `http://127.0.0.1:*` only, where the backend serves the app; `http://localhost:*` was dropped on purpose when the capability was tightened (commit bda0bc7). Without the remote entry, the ACL grants the permission to the *capability* but the *capability* doesn't apply to the URL, and the dispatcher rejects the invoke with the cryptic "Command X not allowed on window 'main', webview 'main', URL: http://127.0.0.1:NNN allowed on: [windows: 'main', URL: local]" — only visible in debug builds. Release builds strip the diagnostic and just say "Command X not allowed by ACL", which sent us down a long red herring chasing the (correct) permission setup. The backend's URL is not in `tauri.conf.json`: the window is defined there as `about:blank`, and `main.rs` navigates it at boot to the base URL `backend::boot` reports, `http://127.0.0.1:<port>`. The capability's remote URLs must match that host, so a debug build's `PRIVACYTRACKER_DEV_URL` must name `127.0.0.1` as well; with `localhost` every invoke is refused.

- **The Rust shell's own requests to its backend go through `backend::get` and `backend::post` (`src-tauri/src/backend.rs`).** Both attach the launch credential (next bullet). `proxy.ts` refuses a mutating `/api` request with 403 "Cross-origin mutation rejected" unless its `Origin` matches the Host it was sent to or it carries a token header, and the desktop never has an admin token (neither backend is given one). The webview's `fetch` calls get an Origin from the browser; a bare `ureq::post` gets none, which is how the tray's Sync now and Wayback import, the zoom level and the devtools state all failed with nothing on screen. `backend::post` sets `Origin` from the same parsed URL ureq writes `Host` from, and a unit test beside it (run by CI's `pnpm test:tauri`) fails on any other ureq request (GETs included) in the production code of `src-tauri/src`; test modules are skipped, because they call the server without the credential on purpose. A POST whose route answers only when its work is done (`/api/sync/trigger`) must not time out early either, or the shell logs a failure for work that is still going. Both backends finish a handler whose client hung up: against `pt-core serve`, a `/api/sync/trigger` dropped after 1 s still synced every app and released `sync_running`, and a streamed Wayback import dropped after its headers kept running. `tray.rs` shows both shapes, waiting for the sync and taking the Wayback import's NDJSON headers as its start.

- **The desktop's local server answers `/api` only to the current launch.** The loopback bind keeps the network out but not other processes on the Mac, so `embedded::start` mints 32 random bytes per launch and passes them in the env map as `PRIVACYTRACKER_DESKTOP_TOKEN`. While that is set, the core's gate (step 0.75, `core/src/server/desktop_auth.rs`) refuses every `/api/*` request, public reads and `/api/csp-report` included, with 401 "Desktop credential required" unless it carries the credential in the `X-PrivacyTracker-Desktop-Token` header or the `pt_desktop_session` cookie (compared in constant time). Only the header stands in for a matching `Origin` on a mutation; the cookie never does. Page shells stay public. It is deliberately NOT `AUDITOR_ADMIN_TOKEN`: the frontend reads a configured admin token as a network deployment (pages redirect to `/login`, the unlock card and "Session locked" appear, the dev routes switch on), and `/api/auth/admin-token/status` still answers `configured: false` on the desktop, so nothing the user sees changes. The window gets the cookie from a one-time link: `backend::entry_url` issues a nonce in process and main.rs navigates to `/api/desktop/bootstrap?nonce=…` instead of the base URL; the gate answers it (single use, 60 s) with an `HttpOnly; SameSite=Strict; Path=/api` session cookie and a 303 to `/`. Same-origin navigations (`location.assign`, reloads, deep links) keep the cookie; anything that points a webview at the server afresh must use a new `entry_url`, never the bare base URL. Same-user tools (the MCP companion) read the credential from `<data dir>/.desktop-token` (0600, rewritten every launch, removed on a clean exit) and the port from `.desktop-port`, and send the header. The link is gate-answered, not routed, and has no `app/api` file, so the parity manifest has nothing to classify; web, Docker and every parity harness never set the variable, and the Node server has no counterpart (it never runs inside the desktop app). A debug build attached through `PRIVACYTRACKER_DEV_URL` starts nothing and sends no credential.

- **External links on the desktop go through `ExternalLinkBridge`.** The Tauri webview has no tabs and drops a `target="_blank"` link on the floor, so `app/components/ExternalLinkBridge.tsx` (rendered by `AppChrome`, inert outside Tauri) catches every click on an anchor in the capture phase, asks `externalHttpUrl` in `lib/desktop.ts` whether the destination leaves the app's origin over http(s), and opens it with the shell plugin's `open` command. The plugin's `open` scope in `src-tauri/tauri.conf.json` allows http(s) and the macOS Accessibility settings scheme and nothing else; a page needs no `onClick` of its own, and a plain `<a href target="_blank" rel="noopener noreferrer">` stays the right markup for the web build. Pinned by `tests/app/external-links.test.ts`.

- **A `@tauri-apps/plugin-*` npm package does nothing without its Rust half.** Importing it compiles, bundles and type-checks, but every call is refused at runtime (for example "process.restart not allowed. Plugin not found") unless `tauri-plugin-<name>` is in `src-tauri/Cargo.toml`, registered with `.plugin(...)` in `src-tauri/src/main.rs`, and granted in `src-tauri/capabilities/main.json`. That is how the updater's `relaunch()` failed after every successful install until the process plugin was added. `tests/app/tauri-updater.test.ts` checks all three for every plugin package in `package.json`. Keep the crate on the npm package's major.minor: the tauri CLI refuses to build a mismatch unless given `--ignore-version-mismatches`.

- **Every reveal of the main window goes through `window_lock::reveal` (`src-tauri/src/window_lock.rs`).** That is where "Require Touch ID / password to open the window" is enforced, with an in-process unlocked flag that hiding the window clears (`window_lock::hide`) and auto-lock clears after the idle time. A bare `window.show()` anywhere else opens the window without asking, so a test beside the gate fails on any other window `.show()` or `.hide()` in `src-tauri/src`. Two things would get around it without touching the shell's Rust: a `core:window:allow-show`-style grant in `capabilities/main.json` (the page uses no window API) and the window-state plugin restoring visibility, which it does by default and through its `restore_state` command; the plugin is built without `StateFlags::VISIBLE` and the page gets no `window-state:*` grant. `tests/app/tauri-shell-acl.test.ts` pins both, and that every command in `generate_handler!` is in `build.rs` and granted.

- **Updates install through `install_verified_update` (`src-tauri/src/update_guard.rs`), not the updater plugin's `downloadAndInstall()`.** The `version` in `latest-v2.json` is not signed; the minisign signature covers only the archive. The command reads `CFBundleShortVersionString` from the signed archive before installing and from the installed bundle after, and `lib/tauri-updater.ts` relaunches only when both are newer than the running version. The page is granted `updater:allow-check` alone; granting `updater:default` again would let it install without that check.

- **"Start at login" is a LaunchAgent** (`MacosLauncher::LaunchAgent`, `~/Library/LaunchAgents/privacytracker.plist`). The AppleScript launcher drives System Events, which needs an Apple Events entitlement and usage description that neither entitlements file has, so in the signed app it fails silently. `src-tauri/src/autostart.rs` registers the LaunchAgent once for installs that had the setting on.

- **The desktop app serves itself from the Rust core.** `src-tauri/src/backend.rs` is what the rest of the shell talks to and `embedded.rs` is its one implementation: the core compiled into the shell (a plain dependency; there is no cargo feature any more), serving the app from the shell's own process. `just tauri-dev` / `pnpm tauri:dev` run a `pnpm build` and then `cargo run`; `just tauri-build` / `pnpm tauri:build` run `tauri build`, whose `beforeBuildCommand` builds the frontend and stages it into the bundle's Resources with `scripts/stage-site.mjs` (plus the notices with `scripts/stage-notices.mjs`); the release workflow builds the same thing with `--no-default-features` so `devtools` stays out. `build.rs` creates the two empty resource directories tauri-build insists on, so `cargo check` and `cargo test` need no staging. The embedded backend reuses the port it bound last (`<data>/.desktop-port`), which is what keeps the page's origin, and therefore its local storage, across relaunches, and once it is serving it deletes what the Node build of releases up to v0.1.2 extracted into the data directory (`<data>/standalone` and its markers). `scripts/parity/handoff.mjs` (`just handoff`, and CI's core-parity job) proves the Node server and the core can each open and serve the database the other wrote, which is what the Docker image's `node` rollback stage depends on. `scripts/verify-macos-bundle.mjs <app> <arch>` checks a release bundle by driving the packaged app through its hidden `--smoke-server <dir>` mode, and asserts that no Node ships and that `entitlements.plist` grants none of the entitlements V8 needed. The bundle carries its notices under `third-party/`, and the crate list they include is generated: after changing a Rust dependency run `pnpm notices:rust` and commit `src-tauri/THIRD-PARTY-RUST.md` and `lib/rust-crates.json`, or CI's `rust-check` job fails on the difference. `tests/app/rust-core-inert.test.ts` keeps the core out of the Next.js server, which the `node` Docker stage still runs.

- **Git worktrees nested under `.claude/worktrees/` need two root anchors.** Claude Code's worktrees live *inside* the main clone, so every file in one sits under a `.claude` path segment and the parent clone's lockfile is an ancestor. Two settings exist purely to keep that layout working and should stay: `outputFileTracingRoot: __dirname` in `next.config.js` (otherwise Next picks the parent clone as the workspace root, warns on every build, and traces the build's files under a nested path) and the root-anchored `"!!.claude"` exclusion in `biome.jsonc` (the old `!!**/.claude` matched the worktree itself, so `pnpm lint` reported "Checked 0 files" and passed). Treat "Checked 0 files" as a failure, never a pass.

- **Keyboard a11y testing on macOS Safari is misleading.** macOS has a system-wide **"Keyboard navigation"** setting (System Settings → Keyboard, or Safari → Settings → Advanced → "Press Tab to highlight each item on a webpage"). It is **off by default**, and while off, Safari (and every WebKit browser) only Tabs between **text fields and lists** — it skips *every* `<button>` and `<a>` link on *every* website. So a Mac+Safari tester will report that the onboarding "next" buttons, method/goal cards, and help links "have no tab order" or "get skipped" even though the markup is correct (native `<button>`/`<a>` controls + the global `:where(a, button, …):focus-visible` ring at `app/globals.css`, no `inert`/`tabindex`/Tab-interception). **Before treating "Tab skips the buttons" as a bug, confirm in Chrome or Firefox** (both ignore the macOS setting and always Tab to everything) — if it only fails in Safari-with-the-setting-off, it's the OS, not the code. Note this cannot be worked around from CSS/JS; a site cannot force WebKit to Tab to a button when the user has keyboard navigation disabled. (Real `div+onClick` defects — like the old onboarding dropzones, now fixed — are a *separate* issue and DO fail in every browser.)

## Imported Claude Cowork project instructions
