/**
 * Parity manifest — every route in `app/api/**‍/route.ts`, classified.
 *
 * Split out of parity-diff.mjs because it is the part humans argue
 * about: which routes the Rust core must reproduce byte-for-byte, and
 * which ones legitimately can't be replayed in a parity run. The engine
 * is mechanical; this file is the spec.
 *
 * THE COVERAGE RULE: every route.ts under app/api must appear in at least
 * one of READS / VOLATILE_READS / MUTATIONS / TEARDOWN / QUARANTINE (a
 * route whose GET is a READ and whose POST is a MUTATION appears in both),
 * and nothing may stay listed once its route.ts is gone. The walk that
 * enforces this is scripts/parity/manifest-check.mjs: parity-diff.mjs runs
 * it at startup, CI's core-parity job runs it as `pnpm parity:manifest`,
 * and tests/app/parity-manifest-coverage.test.ts runs it under `pnpm test`.
 * That is deliberate — the manifest previously covered 17 of 120 routes and
 * nothing noticed as the surface grew from 110 to 120. Adding a route now
 * forces a decision here, in the same PR.
 *
 * ── The four kinds ──────────────────────────────────────────────────
 *
 * READS       GET, replayed against both servers, byte-compared after
 *             normalisation. The strongest signal, and the default.
 *
 *             `transform` narrows what is compared when part of a
 *             response is legitimately machine state (RSS, disk free,
 *             WAL bytes, uptime). Prefer a narrow transform over
 *             quarantining the whole route — comparing a route's shape
 *             and its stable fields still catches most porting bugs.
 *
 * MUTATIONS   Non-GET with a deterministic body. Replayed against both
 *             sides in a fixed order AFTER every read, so they cannot
 *             perturb the read comparisons. The response is compared,
 *             and `after` names a GET whose post-mutation state is then
 *             compared too — a write that returns a plausible 200 but
 *             persists differently is exactly the bug class the Rust
 *             port will produce, and response-only comparison misses it.
 *
 * TEARDOWN    Destructive mutations (reset, wipe, start-over). Same
 *             treatment as MUTATIONS but ordered last, because they
 *             invalidate everything before them.
 *
 * QUARANTINE  Cannot be replayed in-process. Every entry carries a
 *             `why`. These are NOT silently skipped: the engine still
 *             asserts both sides agree on HTTP status, which catches
 *             routing, auth-gate and method-allow drift — just not body
 *             parity. Quarantining is a claim that needs justifying in
 *             review, which is why the reason is a required field.
 *             A GET whose body the two backends deliberately no longer
 *             share (the Wayback import's status, Rust-only since its
 *             redesign) is quarantined the same way.
 */

import {
  validateErrorLog,
  validateRuntimeDiagnostics,
} from "./diagnostics-envelope.mjs";

/** Placeholders resolved per-side at run time by parity-diff.mjs. */
export const PLACEHOLDERS = [
  "{app}",
  "{manualApp}",
  "{device}",
  "{annotation}",
];

// ── READS ────────────────────────────────────────────────────────────

export const READS = [
  {
    route: "/api/device-scope",
    name: "stored device scope",
    path: "/api/device-scope",
  },
  ...["json", "JSON", "", "unknown"].map((format) => ({
    route: "/api/export",
    name: `export format ${format || "empty"}`,
    path: `/api/export?format=${format}`,
  })),
  {
    route: "/api/export",
    name: "whole-install JSON ignores device scope",
    path: "/api/export?format=json&devices=unattached",
  },
  {
    route: "/api/export",
    name: "first repeated export format wins",
    path: "/api/export?format=json&format=csv",
  },
  {
    route: "/api/manual-apps/[id]",
    name: "manual detail populated operations history",
    path: "/api/manual-apps/pt-ops-manual",
  },
  // Phase 5, batch 2: the policy reads, over scripts/parity/policy-fixture.mjs.
  // The running state is the operations fixture's app, primed running on
  // both sides after boot (see policy-fixture.mjs for why only there).
  ...[
    ["after a run with a mixed log", "89994001"],
    ["ready with no run recorded", "89994002"],
    ["an app with no analysis", "89994009"],
    ["running, with an unreadable log and an unknown status", "89996001"],
  ].map(([what, id]) => ({
    route: "/api/policy/status/[appId]",
    name: `policy status ${what}`,
    path: `/api/policy/status/${id}`,
  })),
  {
    route: "/api/policy/status/[appId]",
    name: "policy status refuses an id that is not digits",
    path: "/api/policy/status/abc",
    allowErrorStatus: true,
  },
  ...[
    ["with its archive link", "pt-policy-v2"],
    ["with no archive link", "pt-policy-v1"],
  ].map(([what, id]) => ({
    route: "/api/policy/version/[id]",
    name: `policy version ${what}`,
    path: `/api/policy/version/${id}`,
  })),
  {
    route: "/api/policy/version/[id]",
    name: "policy version missing",
    path: "/api/policy/version/pt-policy-missing",
    allowErrorStatus: true,
  },
  ...[
    ["of a one-word edit and an appended line", "pt-policy-v2"],
    ["of a changed last line across CRLF", "pt-policy-v3"],
  ].map(([what, id]) => ({
    route: "/api/policy/version/[id]/diff",
    name: `policy diff ${what}`,
    path: `/api/policy/version/${id}/diff`,
  })),
  ...[
    ["of the first version", "pt-policy-v1"],
    ["of a missing version", "pt-policy-missing"],
  ].map(([what, id]) => ({
    route: "/api/policy/version/[id]/diff",
    name: `policy diff ${what}`,
    path: `/api/policy/version/${id}/diff`,
    allowErrorStatus: true,
  })),
  {
    route: "/api/manual-apps/[id]/policy-version/[versionId]",
    name: "manual policy version",
    path: "/api/manual-apps/pt-policy-manual/policy-version/pt-policy-mv1",
  },
  ...[
    [
      "asked for under another app",
      "pt-policy-manual/policy-version/pt-policy-mv2",
    ],
    ["of a missing app", "pt-policy-missing/policy-version/pt-policy-mv1"],
  ].map(([what, tail]) => ({
    route: "/api/manual-apps/[id]/policy-version/[versionId]",
    name: `manual policy version ${what}`,
    path: `/api/manual-apps/${tail}`,
    allowErrorStatus: true,
  })),
  {
    route: "/api/manual-apps/[id]",
    name: "manual detail missing",
    path: "/api/manual-apps/pt-ops-missing",
    allowErrorStatus: true,
  },
  {
    route: "/api/manual-apps/[id]",
    name: "manual detail invalid length",
    path: `/api/manual-apps/${"a".repeat(129)}`,
    allowErrorStatus: true,
  },
  {
    route: "/api/manual-apps/[id]",
    name: "manual detail keeps whitespace",
    path: "/api/manual-apps/%20pt-ops-manual",
    allowErrorStatus: true,
  },
  // -- core collections
  { route: "/api/apps", name: "apps (bare array)", path: "/api/apps" },
  // The three remaining GET shapes and both error branches of /api/apps.
  // Nothing compared these before: the coverage gate counts ROUTES, and the
  // two entries below already made the route look covered.
  {
    route: "/api/apps",
    name: "app by id (Instagram)",
    path: "/api/apps?id={app}",
  },
  {
    route: "/api/apps",
    name: "app changelog via ?changelog=true (Instagram)",
    path: "/api/apps?id={app}&changelog=true",
  },
  {
    route: "/api/apps",
    name: "apps (grouped view)",
    path: "/api/apps?view=grouped",
  },
  {
    route: "/api/apps",
    name: "app by id (unknown → 404)",
    path: "/api/apps?id=does-not-exist",
    allowErrorStatus: true,
  },
  {
    route: "/api/apps",
    name: "apps (bad pagination → 400)",
    path: "/api/apps?limit=0",
    allowErrorStatus: true,
  },
  {
    route: "/api/apps",
    name: "apps (paginated + grid meta)",
    path: "/api/apps?limit=250&offset=0&meta=grid",
  },
  { route: "/api/manual-apps", name: "manual apps", path: "/api/manual-apps" },
  {
    route: "/api/manual-apps/[id]",
    name: "manual app detail",
    path: "/api/manual-apps/{manualApp}",
  },
  // Device branches use nonempty fixtures; database failures are in the Node oracle.
  {
    route: "/api/devices",
    name: "devices empty ECID",
    path: "/api/devices?ecid=",
  },
  {
    route: "/api/devices",
    name: "devices blank ECID",
    path: "/api/devices?ecid=%EF%BB%BF%20%C2%A0",
  },
  {
    route: "/api/devices",
    name: "devices exact ECID",
    path: "/api/devices?ecid=0xAbCd1234",
  },
  {
    route: "/api/devices",
    name: "devices trimmed ECID",
    path: "/api/devices?ecid=%EF%BB%BF0xAbCd1234%C2%A0",
  },
  {
    route: "/api/devices",
    name: "devices unknown ECID",
    path: "/api/devices?ecid=missing",
  },
  {
    route: "/api/devices",
    name: "devices case-sensitive ECID",
    path: "/api/devices?ecid=0xABCD1234",
  },
  {
    route: "/api/devices",
    name: "devices unprefixed ECID",
    path: "/api/devices?ecid=AbCd1234",
  },
  {
    route: "/api/devices",
    name: "devices first repeated ECID",
    path: "/api/devices?ecid=missing&ecid=0xAbCd1234",
  },
  {
    route: "/api/devices",
    name: "devices first empty ECID",
    path: "/api/devices?ecid=&ecid=0xAbCd1234",
  },
  {
    route: "/api/devices/[id]",
    name: "device detail fixture",
    path: "/api/devices/pt-device-reads-a",
  },
  {
    route: "/api/devices/[id]",
    name: "device detail no imports or apps",
    path: "/api/devices/pt-device-reads-empty",
  },
  {
    route: "/api/devices/[id]",
    name: "device detail missing",
    path: "/api/devices/pt-missing-device",
    allowErrorStatus: true,
  },
  {
    route: "/api/devices/[id]",
    name: "device detail trimmed",
    path: "/api/devices/%20pt-device-reads-a%20",
    allowErrorStatus: true,
  },
  {
    route: "/api/devices/[id]",
    name: "device detail blank",
    path: "/api/devices/%EF%BB%BF%20",
    allowErrorStatus: true,
  },
  {
    route: "/api/devices/[id]/bundles",
    name: "device bundles fixture",
    path: "/api/devices/pt-device-reads-a/bundles",
  },
  {
    route: "/api/devices/[id]/bundles",
    name: "device bundles no imports or apps",
    path: "/api/devices/pt-device-reads-empty/bundles",
  },
  {
    route: "/api/devices/[id]/bundles",
    name: "device bundles missing",
    path: "/api/devices/pt-missing-device/bundles",
  },
  {
    route: "/api/devices/[id]/bundles",
    name: "device bundles trimmed",
    path: "/api/devices/%20pt-device-reads-a%20/bundles",
  },
  {
    route: "/api/devices/[id]/bundles",
    name: "device bundles blank",
    path: "/api/devices/%EF%BB%BF%20/bundles",
  },
  {
    route: "/api/devices/[id]/tracked-apps",
    name: "device tracked apps fixture",
    path: "/api/devices/pt-device-reads-a/tracked-apps",
  },
  {
    route: "/api/devices/[id]/tracked-apps",
    name: "device tracked apps no imports or apps",
    path: "/api/devices/pt-device-reads-empty/tracked-apps",
  },
  {
    route: "/api/devices/[id]/tracked-apps",
    name: "device tracked apps missing",
    path: "/api/devices/pt-missing-device/tracked-apps",
  },
  {
    route: "/api/devices/[id]/tracked-apps",
    name: "device tracked apps trimmed",
    path: "/api/devices/%20pt-device-reads-a%20/tracked-apps",
  },
  {
    route: "/api/devices/[id]/tracked-apps",
    name: "device tracked apps blank",
    path: "/api/devices/%EF%BB%BF%20/tracked-apps",
  },
  {
    route: "/api/devices/for-app/[appId]",
    name: "devices for app fixture",
    path: "/api/devices/for-app/89998001",
  },
  {
    route: "/api/devices/for-app/[appId]",
    name: "devices for app trimmed",
    path: "/api/devices/for-app/%EF%BB%BF89998001%C2%A0",
  },
  {
    route: "/api/devices/for-app/[appId]",
    name: "devices for app missing",
    path: "/api/devices/for-app/pt-missing-app",
  },
  {
    route: "/api/devices/for-app/[appId]",
    name: "devices for app blank",
    path: "/api/devices/for-app/%EF%BB%BF%20",
    allowErrorStatus: true,
  },
  { route: "/api/devices", name: "devices", path: "/api/devices" },
  {
    route: "/api/devices/[id]",
    name: "device detail",
    path: "/api/devices/{device}",
  },
  {
    route: "/api/devices/[id]/bundles",
    name: "device bundles",
    path: "/api/devices/{device}/bundles",
  },
  {
    route: "/api/devices/[id]/tracked-apps",
    name: "device tracked apps",
    path: "/api/devices/{device}/tracked-apps",
  },
  {
    route: "/api/devices/for-app/[appId]",
    name: "devices for app",
    path: "/api/devices/for-app/{app}",
  },

  // -- per-app detail
  {
    route: "/api/apps/[id]/detail",
    name: "app detail (Instagram)",
    path: "/api/apps/{app}/detail",
  },
  {
    route: "/api/apps/[id]/since-install",
    name: "since-install (Instagram)",
    path: "/api/apps/{app}/since-install",
  },
  {
    route: "/api/apps/[id]/history-stats",
    name: "history-stats (Instagram)",
    path: "/api/apps/{app}/history-stats",
  },
  // Added by PR #219 (History tab paging). Caught by the coverage gate the
  // day after it landed, which is the gate working as intended.
  {
    route: "/api/apps/[id]/changelog",
    name: "app changelog page (Instagram)",
    path: "/api/apps/{app}/changelog",
  },

  // -- profiles + preferences
  { route: "/api/focus", name: "focus", path: "/api/focus" },
  {
    route: "/api/privacy-profile",
    name: "privacy profile",
    path: "/api/privacy-profile",
  },
  {
    route: "/api/privacy-profile/mismatches",
    name: "privacy profile mismatches",
    path: "/api/privacy-profile/mismatches",
  },
  {
    route: "/api/accessibility-profile",
    name: "accessibility profile",
    path: "/api/accessibility-profile",
  },
  { route: "/api/preferences", name: "preferences", path: "/api/preferences" },
  { route: "/api/settings", name: "settings", path: "/api/settings" },
  {
    route: "/api/settings/desktop",
    name: "desktop settings",
    path: "/api/settings/desktop",
  },
  { route: "/api/date-format", name: "date format", path: "/api/date-format" },
  { route: "/api/locale", name: "locale", path: "/api/locale" },
  {
    route: "/api/feature-flags",
    name: "feature flags",
    path: "/api/feature-flags",
  },
  {
    route: "/api/notification-prefs",
    name: "notification prefs",
    path: "/api/notification-prefs",
  },
  {
    route: "/api/dashboard/layout",
    name: "dashboard layout",
    path: "/api/dashboard/layout",
  },
  {
    route: "/api/coachmark-state",
    name: "coachmark state",
    path: "/api/coachmark-state",
  },
  {
    route: "/api/dev-menu-state",
    name: "dev menu state",
    path: "/api/dev-menu-state",
  },

  // -- derived views + stats
  {
    route: "/api/stats",
    name: "stats single device",
    path: "/api/stats?devices=pt-stats-device-a",
  },
  {
    route: "/api/stats",
    name: "stats overlapping devices",
    path: "/api/stats?devices=pt-stats-device-a,pt-stats-device-b",
  },
  {
    route: "/api/stats",
    name: "stats unattached",
    path: "/api/stats?devices=unattached",
  },
  {
    route: "/api/stats",
    name: "stats stale scope",
    path: "/api/stats?devices=deleted-device",
  },
  {
    route: "/api/stats",
    name: "stats first repeated scope",
    path: "/api/stats?devices=&devices=pt-stats-device-a",
  },
  {
    route: "/api/triage",
    name: "triage single device",
    path: "/api/triage?devices=pt-stats-device-a",
  },
  {
    route: "/api/triage",
    name: "triage overlapping devices",
    path: "/api/triage?devices=pt-stats-device-a,pt-stats-device-b",
  },
  {
    route: "/api/triage",
    name: "triage unattached",
    path: "/api/triage?devices=unattached",
  },
  {
    route: "/api/triage",
    name: "triage stale scope",
    path: "/api/triage?devices=deleted-device",
  },
  {
    route: "/api/triage",
    name: "triage first repeated scope",
    path: "/api/triage?devices=&devices=pt-stats-device-a",
  },
  {
    route: "/api/review-queue",
    name: "review-queue single device",
    path: "/api/review-queue?devices=pt-stats-device-a",
  },
  {
    route: "/api/review-queue",
    name: "review-queue overlapping devices",
    path: "/api/review-queue?devices=pt-stats-device-a,pt-stats-device-b",
  },
  {
    route: "/api/review-queue",
    name: "review-queue unattached",
    path: "/api/review-queue?devices=unattached",
  },
  {
    route: "/api/review-queue",
    name: "review-queue stale scope",
    path: "/api/review-queue?devices=deleted-device",
  },
  {
    route: "/api/review-queue",
    name: "review-queue first repeated scope",
    path: "/api/review-queue?devices=&devices=pt-stats-device-a",
  },
  {
    route: "/api/privacy-profile/mismatches",
    name: "privacy-profile/mismatches single device",
    path: "/api/privacy-profile/mismatches?devices=pt-stats-device-a",
  },
  {
    route: "/api/privacy-profile/mismatches",
    name: "privacy-profile/mismatches overlapping devices",
    path: "/api/privacy-profile/mismatches?devices=pt-stats-device-a,pt-stats-device-b",
  },
  {
    route: "/api/privacy-profile/mismatches",
    name: "privacy-profile/mismatches unattached",
    path: "/api/privacy-profile/mismatches?devices=unattached",
  },
  {
    route: "/api/privacy-profile/mismatches",
    name: "privacy-profile/mismatches stale scope",
    path: "/api/privacy-profile/mismatches?devices=deleted-device",
  },
  {
    route: "/api/privacy-profile/mismatches",
    name: "privacy-profile/mismatches first repeated scope",
    path: "/api/privacy-profile/mismatches?devices=&devices=pt-stats-device-a",
  },
  {
    route: "/api/review-queue",
    name: "queue count only",
    path: "/api/review-queue?count=1",
  },
  {
    route: "/api/review-queue",
    name: "queue scoped count",
    path: "/api/review-queue?count=1&devices=pt-stats-device-a",
  },
  {
    route: "/api/review-queue",
    name: "queue nonliteral count",
    path: "/api/review-queue?count=01",
  },
  {
    route: "/api/review-queue",
    name: "queue first repeated count",
    path: "/api/review-queue?count=0&count=1",
  },
  {
    route: "/api/stats/radar",
    name: "radar explicit summaries",
    path: "/api/stats/radar?apps=89999001,89999002,89999003",
  },
  {
    route: "/api/stats/radar",
    name: "radar empty ids selects default",
    path: "/api/stats/radar?apps=,%20,",
  },
  {
    route: "/api/stats/radar",
    name: "radar missing id",
    path: "/api/stats/radar?apps=missing",
  },
  {
    route: "/api/stats/radar",
    name: "radar first repeated ids",
    path: "/api/stats/radar?apps=89999001&apps=89999002",
  },
  {
    route: "/api/stats/radar",
    name: "radar too many ids",
    path: "/api/stats/radar?apps=1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1",
    allowErrorStatus: true,
  },
  {
    route: "/api/stats/timeline",
    name: "fixed timeline day",
    path: "/api/stats/timeline?from=1709035200000&to=1709546400000&bucket=day&appId=89999001",
  },
  {
    route: "/api/stats/timeline",
    name: "fixed timeline week",
    path: "/api/stats/timeline?from=1709035200000&to=1709546400000&bucket=week&appId=89999001",
  },
  {
    route: "/api/stats/timeline",
    name: "fixed timeline month",
    path: "/api/stats/timeline?from=1709035200000&to=1709546400000&bucket=month&appId=89999001",
  },
  {
    route: "/api/stats/timeline",
    name: "fixed timeline invalid",
    path: "/api/stats/timeline?from=1709035200000&to=1709546400000&bucket=invalid&appId=89999001",
  },
  {
    route: "/api/stats/timeline",
    name: "timeline prefix parsing",
    path: "/api/stats/timeline?from=1709035200000abc&to=1709546400000&bucket=day&appId=89999001",
  },
  {
    route: "/api/stats/timeline",
    name: "timeline rejects reversed window",
    path: "/api/stats/timeline?from=200&to=100",
    allowErrorStatus: true,
  },
  {
    route: "/api/stats/timeline",
    name: "timeline invalid Date produces no points",
    path: "/api/stats/timeline?from=9000000000000000&to=9000000000000001",
  },
  {
    route: "/api/stats/timeline",
    name: "timeline invalid app id ignored",
    path: "/api/stats/timeline?from=1709035200000&to=1709546400000&appId=not-an-id",
  },
  {
    route: "/api/changelog",
    name: "changelog entry filters and offset",
    path: "/api/changelog?appId=89999001&type=added,removed&category=accessibility&limit=1&offset=1",
  },
  {
    route: "/api/changelog",
    name: "changelog zero limit clamps to one",
    path: "/api/changelog?appId=89999001&limit=0",
  },
  {
    route: "/api/changelog",
    name: "changelog prefix integers",
    path: "/api/changelog?appId=89999001&limit=2abc&offset=1tail",
  },
  {
    route: "/api/changelog",
    name: "changelog capped and empty page",
    path: "/api/changelog?appId=89999001&limit=1000&offset=999",
  },
  {
    route: "/api/changelog",
    name: "changelog unknown filters ignored",
    path: "/api/changelog?appId=89999001&type=invalid&category=unknown",
  },
  {
    route: "/api/changelog",
    name: "changelog reversed bounds empty",
    path: "/api/changelog?from=200&to=100",
  },
  {
    route: "/api/changelog",
    name: "changelog fixed bounds",
    path: "/api/changelog?appId=89999001&from=0&to=1709546400000",
  },
  { route: "/api/stats", name: "stats", path: "/api/stats" },
  // The Node query now has an id tie-break; compare the full radar again.
  { route: "/api/stats/radar", name: "stats radar", path: "/api/stats/radar" },
  {
    route: "/api/stats/timeline",
    name: "stats timeline",
    path: "/api/stats/timeline",
  },
  {
    route: "/api/stats/matrix",
    name: "stats matrix",
    path: "/api/stats/matrix",
  },
  {
    route: "/api/compare",
    name: "compare",
    path: "/api/compare?a=id:{app}&b=id:{app2}",
  },
  ...[
    ["missing specs", "/api/compare"],
    ["missing library row", "/api/compare?a=id:missing&b=id:{app}"],
    ["invalid spec", "/api/compare?a=invalid&b=id:{app}"],
    [
      "preview private host",
      "/api/compare?a=url:http://127.0.0.1/id1&b=id:{app}",
    ],
    [
      "preview rejected host",
      "/api/compare?a=url:https://example.com/id1&b=id:{app}",
    ],
  ].map(([name, path]) => ({
    route: "/api/compare",
    name: `compare ${name}`,
    path,
    allowErrorStatus: true,
  })),
  { route: "/api/triage", name: "triage", path: "/api/triage" },
  {
    route: "/api/review-queue",
    name: "review queue",
    path: "/api/review-queue",
  },
  {
    route: "/api/related-apps",
    name: "related apps stored shelf",
    path: "/api/related-apps?sourceAppId={app}&mode=may_also_like",
  },
  ...[
    ["missing source", "/api/related-apps"],
    ["unknown source", "/api/related-apps?sourceAppId=missing"],
    ["empty genre", "/api/related-apps?sourceAppId=pt-discovery-empty"],
    [
      "populated shelf",
      "/api/related-apps?sourceAppId=89995001&mode=may_also_like&limit=2.9",
    ],
  ].map(([name, path]) => ({
    route: "/api/related-apps",
    name: `related ${name}`,
    path,
    allowErrorStatus: true,
  })),
  {
    route: "/api/age-rating/summary",
    name: "age-rating summary",
    path: "/api/age-rating/summary",
  },
  { route: "/api/shortlist", name: "shortlist", path: "/api/shortlist" },
  {
    route: "/api/shortlist",
    name: "device-scoped shortlist",
    path: "/api/shortlist?devices=pt-content-device",
  },
  {
    route: "/api/shortlist",
    name: "unattached shortlist",
    path: "/api/shortlist?devices=unattached",
  },
  {
    route: "/api/shortlist",
    name: "unknown scope falls back",
    path: "/api/shortlist?devices=missing",
  },
  {
    route: "/api/shortlist/export",
    name: "JSON whole-install export",
    path: "/api/shortlist/export?format=json&devices=pt-content-device",
  },
  {
    route: "/api/shortlist/export",
    name: "uppercase JSON export",
    path: "/api/shortlist/export?format=JSON",
  },
  {
    route: "/api/shortlist/export",
    name: "untrimmed format is Markdown",
    path: "/api/shortlist/export?format=%20json",
  },
  {
    route: "/api/annotations",
    name: "note count takes precedence",
    path: "/api/annotations?countApps=1&appId=",
  },
  {
    route: "/api/annotations",
    name: "private and imported notes",
    path: "/api/annotations?appId=89995001",
  },
  {
    route: "/api/annotations",
    name: "missing app validation",
    path: "/api/annotations",
    allowErrorStatus: true,
  },
  {
    route: "/api/annotations",
    name: "empty first app id",
    path: "/api/annotations?appId=&appId=89995001",
    allowErrorStatus: true,
  },
  {
    route: "/api/activity",
    name: "activity filtered page",
    path: "/api/activity?type=dashboard_layout_applied&limit=2&offset=1",
  },
  {
    route: "/api/activity",
    name: "activity ended order",
    path: "/api/activity?type=dashboard_layout_applied&sortBy=ended_at&sortDir=asc",
  },
  {
    route: "/api/activity",
    name: "activity clamped query",
    path: "/api/activity?type=dashboard_layout_applied&limit=0&offset=-5",
  },
  {
    route: "/api/activity",
    name: "activity repeated limit",
    path: "/api/activity?type=dashboard_layout_applied&limit=2tail&limit=4",
  },

  {
    route: "/api/shortlist/export",
    name: "shortlist export",
    path: "/api/shortlist/export",
  },
  {
    route: "/api/verdicts",
    name: "verdicts (Instagram)",
    path: "/api/verdicts?appId={app}",
  },
  {
    route: "/api/annotations",
    name: "annotations",
    path: "/api/annotations?appId={app}",
  },

  // -- history + changelog
  { route: "/api/changelog", name: "global changelog", path: "/api/changelog" },
  // Health-check rows are periodic background output (first tick 60 s
  // after boot) — their presence depends on uptime and their detail blob
  // is machine state. Compare user/seed activity only.
  {
    route: "/api/activity",
    name: "activity",
    path: "/api/activity",
    transform: (json) => ({
      ...json,
      // health_check is the 24 h ticker; migration_* rows are emitted at
      // boot by instrumentation.ts and their ordering between same-
      // millisecond steps is not stable across two processes. Neither is
      // user or seed activity, which is what this route owes the port.
      rows: (json.rows ?? []).filter(
        (r) =>
          r.type !== "health_check" && !String(r.type).startsWith("migration")
      ),
      total: undefined,
    }),
  },

  // -- job status (idle at parity time; the runners are not started)
  { route: "/api/sync/status", name: "sync status", path: "/api/sync/status" },
  {
    route: "/api/tasks/active",
    name: "active tasks",
    path: "/api/tasks/active",
  },
  // The Wayback bulk status is quarantined: its body is Rust-only since
  // the Wayback redesign (see QUARANTINE).
  {
    route: "/api/policy/sync-all",
    name: "policy bulk status",
    path: "/api/policy/sync-all",
  },
  // The MCP-summary reads. The setting is off in the read fixture, so the
  // queue, the instructions and the source answer their 409 here; the
  // policy-MCP oracle covers them switched on.
  {
    route: "/api/policy/mcp",
    name: "MCP summaries status",
    path: "/api/policy/mcp",
  },
  {
    route: "/api/policy/mcp/queue",
    name: "MCP summary queue while off",
    path: "/api/policy/mcp/queue?limit=5",
  },
  {
    route: "/api/policy/mcp/instructions",
    name: "MCP summary instructions while off",
    path: "/api/policy/mcp/instructions",
  },
  {
    route: "/api/policy/mcp/source",
    name: "MCP policy source while off",
    path: "/api/policy/mcp/source?appId=1&contentHash=abc&page=1",
  },

  // -- imports
  { route: "/api/imports", name: "imports", path: "/api/imports" },
  // The 404 branch, which nothing gated before: `?id=<missing>` must answer
  // 404 {"error":"Import not found"} on both backends. `?id=` (empty) is
  // deliberately NOT this case — JS truthiness makes it fall through to the
  // list, and that is covered by the entry above.
  {
    route: "/api/imports",
    name: "imports (unknown id → 404)",
    path: "/api/imports?id=__nope__",
    allowErrorStatus: true,
  },
  // `lastRunAt` / `running` describe the import-queue worker's own
  // schedule, not request-driven state — a background tick that lands on
  // one server and not the other is a timing race, not a parity failure.
  {
    route: "/api/imports/queue",
    name: "import queue",
    path: "/api/imports/queue",
    transform: (json) => ({ ...json, lastRunAt: "~tick", running: "~tick" }),
  },
  {
    route: "/api/import/audit-bundle/recent",
    name: "recent audit-bundle imports",
    path: "/api/import/audit-bundle/recent",
  },

  // -- tasks + onboarding
  { route: "/api/user-tasks", name: "user tasks", path: "/api/user-tasks" },
  {
    route: "/api/notifications",
    name: "notifications",
    path: "/api/notifications",
  },

  // -- auth + liveness
  {
    route: "/api/auth/admin-token/status",
    name: "admin token status",
    path: "/api/auth/admin-token/status",
  },
  { route: "/api/health", name: "health (liveness)", path: "/api/health" },
  { route: "/api/ready", name: "ready (readiness)", path: "/api/ready" },

  // -- export
  { route: "/api/export", name: "export", path: "/api/export" },

  // -- AI (provider disabled by default, so this is the empty-log shape)
  {
    route: "/api/ai/debug-log",
    name: "AI debug log",
    path: "/api/ai/debug-log",
  },

  // -- CSP report ring. Empty on both sides at parity time; a populated
  //    ring is per-process machine state, so only the shape is pinned.
  {
    route: "/api/csp-report",
    name: "CSP report ring",
    path: "/api/csp-report",
  },

  // -- rate-limit counters. Both sides have served the identical request
  //    sequence by this point, so the counters must agree.
  {
    route: "/api/rate-limit/status",
    name: "rate-limit status",
    path: "/api/rate-limit/status",
  },

  // -- companion pairing (lib/companion.ts). The phone-facing status route
  //    answers a companion token only, and the harness sends the admin
  //    token, so both sides return the same 401. The Wi-Fi listener is the
  //    desktop app's alone; outside it both sides report it unsupported.
  {
    route: "/api/companion",
    name: "companion pairings",
    path: "/api/companion",
  },
  {
    route: "/api/companion/status",
    name: "companion status without a companion token",
    path: "/api/companion/status",
    allowErrorStatus: true,
  },
  {
    route: "/api/companion/lan",
    name: "companion wi-fi listener outside the desktop app",
    path: "/api/companion/lan",
  },
];

// ── READS with a volatility transform ───────────────────────────────
// Machine state (RSS, heap, disk free, WAL bytes, uptime, pid, port)
// differs between two processes by definition. Compare the stable
// envelope — keys present, statuses, booleans — not the measurements.

/** Recursively blank every value whose key looks like a measurement. */
const MEASURE_KEY =
  /(rss|heap|mem|bytes|size|free|used|total|uptime|pid|port|ms|duration|elapsed|walB|freelist|utilisation|utilization|count|generatedAt|timestamp|lastRun|startedAt|checkedAt|cpu|load|avg|wal|mb|host|external|severity)/i;

/** Blank EVERY numeric leaf. For routes that are wholly machine state
 * (the diagnostics family): the contract they owe the Rust core is the
 * shape and the key set, since no measurement can agree across two
 * processes. */
export const blankNumbers = (value) => {
  if (Array.isArray(value)) {
    return value.map(blankNumbers);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = blankNumbers(v);
    }
    return out;
  }
  return typeof value === "number" ? "~measured" : value;
};

/** Blank EVERY scalar leaf, keeping only the key structure. For routes
 * that are entirely per-process history — the runtime diagnostics carry
 * a recent-requests list, so two servers that received the same requests
 * a few milliseconds apart legitimately report different routes. What
 * the Rust core owes here is the response's shape. */
export const blankScalars = (value) => {
  // Collapse lists entirely: the recent-requests array's LENGTH is also
  // per-process (each server saw a slightly different request sequence),
  // so preserving it would diff on timing alone.
  if (Array.isArray(value)) {
    return "~list";
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = blankScalars(v);
    }
    return out;
  }
  return value === null ? null : "~runtime";
};

export const blankMeasurements = (value) => {
  if (Array.isArray(value)) {
    return value.map(blankMeasurements);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] =
        MEASURE_KEY.test(k) && (typeof v === "number" || typeof v === "string")
          ? "~measured"
          : blankMeasurements(v);
    }
    return out;
  }
  return value;
};

/** The deployment diagnostics payload, wherever it is embedded: numbers
 * and measurements blanked, and `app.node` masked — it is
 * `process.version`, which names the serving runtime rather than the
 * deployment, and the Rust core answers with its own identity there. */
const blankDeployment = (v) =>
  v && typeof v === "object"
    ? blankNumbers(
        blankMeasurements({ ...v, app: { ...v.app, node: "~runtime" } })
      )
    : v;

export const VOLATILE_READS = [
  {
    route: "/api/diagnostics/database",
    name: "diagnostics: database",
    path: "/api/diagnostics/database",
    transform: blankNumbers,
  },
  {
    route: "/api/diagnostics/disk",
    name: "diagnostics: disk",
    path: "/api/diagnostics/disk",
    transform: blankNumbers,
  },
  // The ring's CONTENTS are per process — what one server warned about,
  // the other did not — so the lists are collapsed and each side is held
  // to the shape instead.
  {
    route: "/api/diagnostics/errors",
    name: "diagnostics: errors",
    path: "/api/diagnostics/errors",
    transform: blankScalars,
    validate: validateErrorLog,
  },
  {
    route: "/api/diagnostics/health",
    name: "diagnostics: health",
    path: "/api/diagnostics/health",
    transform: (v) => blankNumbers(blankMeasurements(v)),
  },
  // The runtime envelope is held to its CONTRACT on each side
  // (`validate`) and NOT compared across sides: its backend-specific
  // sections (`heap.kind`, `scheduler.kind`, the nullable `dbWorker` /
  // `scrapeActivity` / `sqlite.*`) cannot agree across a Node/Rust pair by
  // design. `skipCrossCompare` is unconditional rather than set by the
  // Rust side, so a Node-vs-Node self-test skips the body diff here too —
  // `validate` still runs on both sides, which is the half that would
  // catch a Node-side shape drift. `read-parity.mjs`'s probeRuntimeEnvelope
  // holds the Rust body to what it must actually contain.
  {
    route: "/api/diagnostics/runtime",
    name: "diagnostics: runtime",
    path: "/api/diagnostics/runtime",
    transform: blankScalars,
    validate: validateRuntimeDiagnostics,
    skipCrossCompare: true,
  },
  {
    route: "/api/deployment/diagnostics",
    name: "deployment diagnostics",
    path: "/api/deployment/diagnostics",
    // `app.node` is `process.version` — the serving runtime's own version
    // string. Two Node servers agree on it; the Rust core has no Node and
    // answers with its own identity. It is the one field in this payload
    // that names the process rather than the deployment, so it is masked
    // like `pid` — and it is the ONLY field masked for that reason.
    transform: (v) => blankDeployment(v),
  },
  // The support bundle is that payload plus the recent failed activity
  // rows — which are rows, and compare as they are.
  {
    route: "/api/deployment/support-bundle",
    name: "deployment support bundle",
    path: "/api/deployment/support-bundle",
    transform: (v) => ({ ...v, diagnostics: blankDeployment(v?.diagnostics) }),
  },
  // Every diagnostics snapshot in one object, so each section is treated
  // as its own route treats it: `app` and `host` name the process and the
  // machine, the embedded runtime envelope names the backend and is held
  // to its contract on each side instead, the error ring is per process,
  // the database and disk figures are measurements. What is compared as it
  // is: the background-job descriptions, the cooldowns and the flag diff.
  {
    route: "/api/diagnostics/bundle",
    name: "diagnostics bundle",
    path: "/api/diagnostics/bundle",
    transform: (v) => ({
      ...v,
      app: blankScalars(v?.app),
      host: blankScalars(v?.host),
      runtime: v?.runtime ? "~envelope" : v?.runtime,
      database: blankNumbers(blankMeasurements(v?.database)),
      disk: blankNumbers(v?.disk),
      errorLog: blankScalars(v?.errorLog),
      deployment: blankDeployment(v?.deployment),
    }),
    validate: (v) => validateRuntimeDiagnostics(v?.runtime),
  },
  // -- the update check's cache (Phase 4, batch 6). Both servers hold
  //    the copy Node made, but each runs its own 25 s update tick against
  //    GitHub after boot and stamps its own clock, so everything that
  //    check fetched or timed is blanked. What is compared: the version
  //    this build reports, whether the check is enabled, the detected
  //    runtime, and the request's own meta. The fetch itself
  //    (`?refresh=1`) stays quarantined.
  {
    route: "/api/update-status",
    name: "update status (cache only)",
    path: "/api/update-status",
    transform: (v) => ({
      ...v,
      latestVersion: "~fetched",
      updateAvailable: "~fetched",
      lastChecked: "~clock",
      latestPublishedAt: "~fetched",
      latestNotes: "~fetched",
      latestUrl: "~fetched",
      lastError: "~fetched",
      meta: { ...v?.meta, error: "~fetched" },
    }),
  },
  // Same reasoning: the embedded envelope names the backend. The DB
  // counts and settings it also carries ARE comparable, and read-parity
  // compares those directly.
  {
    route: "/api/desktop/diagnostics",
    name: "desktop diagnostics",
    path: "/api/desktop/diagnostics",
    transform: blankScalars,
    validate: (v) => validateRuntimeDiagnostics(v?.runtime_diagnostics),
    skipCrossCompare: true,
  },
  {
    route: "/api/backup/snapshots",
    name: "backup snapshots",
    path: "/api/backup/snapshots",
    transform: blankMeasurements,
  },
];

// ── MUTATIONS ────────────────────────────────────────────────────────
// Ordered. Each runs against both sides with an identical body, then
// `after` re-reads the affected collection so persistence is compared,
// not just the response envelope.

export const MUTATIONS = [
  // -- preferences round-trip
  {
    route: "/api/date-format",
    name: "set date format",
    method: "POST",
    path: "/api/date-format",
    body: { format: "iso" },
    after: "/api/date-format",
  },
  {
    route: "/api/locale",
    name: "set locale",
    method: "POST",
    path: "/api/locale",
    body: { locale: "en" },
    after: "/api/locale",
  },
  {
    route: "/api/preferences",
    name: "update preferences",
    method: "PUT",
    path: "/api/preferences",
    body: { theme: "dark" },
    after: "/api/preferences",
  },
  {
    route: "/api/settings",
    name: "update settings",
    method: "POST",
    path: "/api/settings",
    body: { app_store_region: "us" },
    after: "/api/settings",
  },
  {
    route: "/api/settings/desktop",
    name: "update desktop settings",
    method: "POST",
    path: "/api/settings/desktop",
    body: { desktop_hide_dock: false },
    after: "/api/settings/desktop",
  },
  {
    route: "/api/notification-prefs",
    name: "update notification prefs",
    method: "PUT",
    path: "/api/notification-prefs",
    body: { prefs: { bell: true } },
    after: "/api/notification-prefs",
  },

  // -- focus + profiles (re-assert the seeded values; idempotent)
  {
    route: "/api/focus",
    name: "set focus",
    method: "POST",
    path: "/api/focus",
    body: {
      audience: "self",
      monitor: true,
      cleanup: false,
      minimal: false,
      accessibility: true,
    },
    after: "/api/focus",
  },
  {
    route: "/api/accessibility-profile",
    name: "set accessibility profile",
    method: "PUT",
    path: "/api/accessibility-profile",
    body: {
      profile: {
        voiceover: "required",
        voice_control: "required",
        captions: "nice",
      },
    },
    after: "/api/accessibility-profile",
  },

  // -- feature-flag overrides (set, then clear both ways)
  {
    route: "/api/feature-flags/overrides",
    name: "set flag override",
    method: "POST",
    path: "/api/feature-flags/overrides",
    body: { key: "flag.about.ai_disclosure", value: "off" },
    after: "/api/feature-flags",
  },
  {
    route: "/api/feature-flags/overrides/[key]",
    name: "clear one flag override",
    method: "DELETE",
    path: "/api/feature-flags/overrides/flag.about.ai_disclosure",
    after: "/api/feature-flags",
  },

  // -- dashboard layout
  {
    route: "/api/dashboard/layout/preset",
    name: "apply layout preset",
    method: "POST",
    path: "/api/dashboard/layout/preset",
    body: { preset: "minimal" },
    after: "/api/dashboard/layout",
  },
  {
    route: "/api/dashboard/layout",
    name: "reset dashboard layout",
    method: "DELETE",
    path: "/api/dashboard/layout",
    after: "/api/dashboard/layout",
  },

  // -- shortlist + verdicts + annotations (the user-authored tables)
  {
    route: "/api/shortlist",
    name: "add to shortlist",
    method: "POST",
    path: "/api/shortlist",
    body: {
      sourceAppId: "{app}",
      candidateAppleId: "{app2}",
      candidateName: "Parity Candidate",
      candidateStoreUrl: "https://apps.apple.com/us/app/id{app2}",
    },
    after: "/api/shortlist",
  },
  {
    route: "/api/verdicts",
    name: "set verdict",
    method: "POST",
    path: "/api/verdicts",
    body: { appId: "{app}", verdict: "safe" },
    after: "/api/verdicts?appId={app}",
  },
  {
    route: "/api/verdicts/bulk",
    name: "bulk verdicts",
    method: "POST",
    path: "/api/verdicts/bulk",
    body: { appIds: ["{app}"], verdict: "safe" },
    after: "/api/verdicts?appId={app}",
  },
  {
    route: "/api/annotations",
    name: "create annotation",
    method: "POST",
    path: "/api/annotations",
    body: { appId: "{app}", content: "parity note", visibility: "export" },
    after: "/api/annotations",
  },
  {
    route: "/api/annotations/[id]",
    name: "update annotation",
    method: "PATCH",
    path: "/api/annotations/{annotation}",
    body: { content: "parity note (edited)" },
    after: "/api/annotations",
  },

  // -- acknowledge + undo (changeCount side effects)
  {
    route: "/api/apps/[id]/acknowledge",
    name: "acknowledge changes",
    method: "POST",
    path: "/api/apps/{app}/acknowledge",
    body: {},
    capture: { "{actionId}": "record.id" },
    after: "/api/apps",
  },
  {
    route: "/api/apps/[id]/acknowledge/undo",
    name: "undo acknowledge",
    method: "POST",
    path: "/api/apps/{app}/acknowledge/undo",
    body: {
      actionId: "{actionId}",
      // The client stashes the pre-acknowledge counters and posts them
      // back; the route rejects anything non-finite or negative.
      preState: {
        changeCount: 0,
        changesAcknowledgedAt: 0,
        changesSnoozedUntil: 0,
      },
    },
    after: "/api/apps",
  },

  // -- onboarding / task state
  {
    route: "/api/welcomed-at",
    name: "set welcomed-at",
    method: "POST",
    path: "/api/welcomed-at",
    after: "/api/user-tasks",
  },
  {
    route: "/api/user-tasks/visit",
    name: "record task visit",
    method: "POST",
    path: "/api/user-tasks/visit",
    body: { surface: "app_detail" },
    after: "/api/user-tasks",
  },
  {
    route: "/api/coachmark-state",
    name: "update coachmark state",
    method: "POST",
    path: "/api/coachmark-state",
    body: { completed: true },
    after: "/api/coachmark-state",
  },
  {
    route: "/api/dev-menu-state",
    name: "update dev-menu state",
    method: "POST",
    path: "/api/dev-menu-state",
    body: { enabled: false },
    after: "/api/dev-menu-state",
  },
  {
    route: "/api/migration-flow/consume",
    name: "consume migration flow",
    method: "POST",
    path: "/api/migration-flow/consume",
    after: "/api/settings",
  },
  // -- MCP summaries: on, a submission the validator refuses, then off.
  {
    route: "/api/policy/mcp",
    name: "turn MCP summaries on",
    method: "PUT",
    path: "/api/policy/mcp",
    body: { enabled: true },
    after: "/api/policy/mcp",
  },
  {
    route: "/api/policy/mcp/summary",
    name: "MCP summary refused by the validator",
    method: "POST",
    path: "/api/policy/mcp/summary",
    body: {
      appId: "1",
      contentHash: "abc",
      model: "parity-model",
      summary: {},
    },
    after: "/api/policy/mcp/queue",
  },
  {
    route: "/api/policy/mcp",
    name: "turn MCP summaries off",
    method: "PUT",
    path: "/api/policy/mcp",
    body: { enabled: false },
    after: "/api/policy/mcp",
  },
  {
    route: "/api/activity/queue-session",
    name: "queue activity session",
    method: "POST",
    path: "/api/activity/queue-session",
    body: {},
    after: "/api/activity",
  },

  // -- notifications
  {
    route: "/api/notifications",
    name: "mark notifications read",
    method: "POST",
    path: "/api/notifications",
    body: { action: "mark_read" },
    after: "/api/notifications",
  },
  {
    route: "/api/dev/seed-notification",
    name: "seed a notification",
    method: "POST",
    path: "/api/dev/seed-notification",
    body: {
      appId: "{app}",
      appName: "Instagram",
      changes: [
        {
          category: "privacy-label",
          type: "added",
          description: "parity fixture change",
        },
      ],
    },
    after: "/api/notifications",
  },

  // -- CSP report ingest (public POST into the in-memory ring)
  {
    route: "/api/csp-report",
    name: "post a CSP report",
    method: "POST",
    path: "/api/csp-report",
    body: {
      "csp-report": {
        "violated-directive": "script-src",
        "blocked-uri": "inline",
      },
    },
    after: "/api/csp-report",
  },

  // -- diagnostics that mutate (manual run / clear)
  {
    route: "/api/diagnostics/health",
    name: "run health check on demand",
    method: "POST",
    path: "/api/diagnostics/health",
    compareStatusOnly: true,
  },
  {
    route: "/api/diagnostics/database",
    name: "database diagnostics action",
    method: "POST",
    path: "/api/diagnostics/database",
    body: { runIntegrityCheck: true },
    compareStatusOnly: true,
  },
  {
    route: "/api/diagnostics/runtime",
    name: "clear runtime diagnostics",
    method: "DELETE",
    path: "/api/diagnostics/runtime",
    compareStatusOnly: true,
  },
  {
    route: "/api/diagnostics/errors",
    name: "clear error ring",
    method: "DELETE",
    path: "/api/diagnostics/errors",
    after: "/api/diagnostics/errors",
  },
  {
    route: "/api/rate-limit/status",
    name: "clear rate-limit counters",
    method: "DELETE",
    path: "/api/rate-limit/status",
    body: { category: "all" },
    after: "/api/rate-limit/status",
  },
  {
    route: "/api/ai/debug-log",
    name: "clear AI debug log",
    method: "DELETE",
    path: "/api/ai/debug-log",
    after: "/api/ai/debug-log",
  },

  // -- imports lifecycle. Every item-level route needs an importId, so
  //    the group opens by creating one and `{import}` resolves to it.
  {
    route: "/api/imports",
    name: "create an import",
    method: "POST",
    path: "/api/imports",
    body: { source: "manual" },
    after: "/api/imports",
  },
  {
    route: "/api/imports/items",
    name: "add import items",
    method: "POST",
    path: "/api/imports/items",
    body: {
      importId: "{import}",
      items: [{ query: "Parity Test App", status: "unmatched" }],
    },
    capture: { "{importItem}": "items.0.id" },
    after: "/api/imports",
  },
  {
    route: "/api/imports/items/update",
    name: "update an import item",
    method: "POST",
    path: "/api/imports/items/update",
    body: { itemId: "{importItem}", status: "skipped" },
    compareStatusOnly: true,
  },
  {
    route: "/api/imports/queue",
    name: "enqueue an import",
    method: "POST",
    path: "/api/imports/queue",
    body: { names: ["Parity Test App"] },
    after: "/api/imports/queue",
  },
  {
    route: "/api/imports/complete",
    name: "complete an import",
    method: "POST",
    path: "/api/imports/complete",
    body: { importId: "{import}" },
    compareStatusOnly: true,
  },
  {
    route: "/api/imports",
    name: "delete the import",
    method: "DELETE",
    path: "/api/imports?id={import}",
    body: {},
    after: "/api/imports",
  },

  // -- manual apps (fully local; no scraping)
  {
    route: "/api/manual-apps",
    name: "create manual app",
    method: "POST",
    path: "/api/manual-apps",
    body: {
      name: "Parity Manual App",
      developer: "Parity",
      source: "sideloaded",
    },
    after: "/api/manual-apps",
  },
  {
    route: "/api/manual-apps/bulk",
    name: "bulk manual apps",
    method: "POST",
    path: "/api/manual-apps/bulk",
    body: {
      apps: [
        { name: "Parity Bulk App", developer: "Parity", source: "sideloaded" },
      ],
    },
    after: "/api/manual-apps",
  },
  {
    route: "/api/manual-apps/[id]",
    name: "update manual app",
    method: "PUT",
    path: "/api/manual-apps/{manualApp}",
    body: { name: "Parity Manual App (edited)" },
    after: "/api/manual-apps",
  },

  // -- devices
  {
    route: "/api/devices",
    name: "create device",
    method: "POST",
    path: "/api/devices",
    body: { name: "Parity Device", model: "iPhone" },
    after: "/api/devices",
  },
  {
    route: "/api/devices/[id]",
    name: "update device",
    method: "PATCH",
    path: "/api/devices/{device}",
    body: { name: "Parity Device (edited)" },
    after: "/api/devices",
  },

  // -- backup (local file round-trip, no network)
  {
    route: "/api/backup/snapshots",
    name: "save backup snapshot settings",
    method: "PUT",
    path: "/api/backup/snapshots",
    // Out of range on purpose: both sides must clamp 0 up to 1 and 999
    // down to 100, and keep the snapshot schedule off.
    body: { enabled: false, intervalHours: 0, retentionCount: 999 },
    // The settings are compared as they are — `blankMeasurements` would
    // blank `retentionCount` for its name — and only the listing's sizes
    // and times are measurements.
    transform: (v) => ({ ...v, snapshots: blankMeasurements(v?.snapshots) }),
    after: "/api/backup/snapshots",
  },
  {
    route: "/api/backup/snapshots",
    name: "create backup snapshot",
    method: "POST",
    path: "/api/backup/snapshots",
    compareStatusOnly: true,
  },

  // -- auth round-trip (token login/logout)
  {
    route: "/api/auth/admin-token/login",
    name: "admin token login",
    method: "POST",
    path: "/api/auth/admin-token/login",
    body: { token: "{token}" },
    compareStatusOnly: true,
  },
  {
    route: "/api/auth/admin-token/logout",
    name: "admin token logout",
    method: "POST",
    path: "/api/auth/admin-token/logout",
    after: "/api/auth/admin-token/status",
  },

  // -- dev-only helpers that are deterministic and local
  {
    route: "/api/dev/reset-changelog",
    name: "reset changelog",
    method: "POST",
    path: "/api/dev/reset-changelog",
    after: "/api/changelog",
  },
  {
    route: "/api/dev/sync-stop",
    name: "stop sync",
    method: "POST",
    path: "/api/dev/sync-stop",
    after: "/api/sync/status",
  },

  // -- deletions of user-authored rows (run late; they undo the above)
  {
    route: "/api/annotations/[id]",
    name: "delete annotation",
    method: "DELETE",
    path: "/api/annotations/{annotation}",
    after: "/api/annotations",
  },
  {
    route: "/api/shortlist",
    name: "remove from shortlist",
    method: "DELETE",
    path: "/api/shortlist?all=1",
    body: {},
    after: "/api/shortlist",
  },
  {
    route: "/api/verdicts",
    name: "clear verdict",
    method: "DELETE",
    path: "/api/verdicts?appId={app}",
    body: {},
    after: "/api/verdicts?appId={app}",
  },
  {
    route: "/api/manual-apps/[id]",
    name: "delete manual app",
    method: "DELETE",
    path: "/api/manual-apps/{manualApp}",
    after: "/api/manual-apps",
  },
  {
    route: "/api/devices/[id]",
    name: "delete device",
    method: "DELETE",
    path: "/api/devices/{device}",
    after: "/api/devices",
  },
  {
    route: "/api/feature-flags/overrides",
    name: "clear all flag overrides",
    method: "DELETE",
    path: "/api/feature-flags/overrides",
    after: "/api/feature-flags",
  },

  // -- companion pairing. Renaming is compared with the listing after it;
  //    a new pairing's id, token and clock are each side's own, so only its
  //    status is; revoking one that does not exist is a 404 on both.
  {
    route: "/api/companion",
    name: "rename the companion instance",
    method: "PUT",
    path: "/api/companion",
    body: { instanceName: "  Parity   Mac  " },
    after: "/api/companion",
  },
  {
    route: "/api/companion/pairings",
    name: "pair a phone",
    method: "POST",
    path: "/api/companion/pairings",
    body: { label: "Parity phone" },
    compareStatusOnly: true,
  },
  {
    route: "/api/companion/pairings/[id]",
    name: "revoke a missing pairing",
    method: "DELETE",
    path: "/api/companion/pairings/pt-missing-pairing",
  },
  {
    route: "/api/companion/lan",
    name: "switch on the wi-fi listener outside the desktop app",
    method: "PUT",
    path: "/api/companion/lan",
    body: { enabled: true },
  },
];

// ── TEARDOWN ─────────────────────────────────────────────────────────
// Destructive. Ordered last because each invalidates everything before.

export const TEARDOWN = [
  {
    route: "/api/dev/wipe-apps",
    name: "wipe apps",
    method: "POST",
    path: "/api/dev/wipe-apps",
    after: "/api/apps",
  },
  {
    route: "/api/apps",
    name: "delete one app",
    method: "DELETE",
    path: "/api/apps?id={app}",
    body: {},
    after: "/api/apps",
  },
  {
    route: "/api/admin/start-over",
    name: "start over",
    method: "POST",
    path: "/api/admin/start-over",
    body: {},
    // Deliberately rate-limited upstream. Two sides agreeing on a 429 is
    // still parity — what would NOT be is one throttling and one not.
    allowErrorStatus: true,
    after: "/api/apps",
  },
  {
    route: "/api/reset",
    name: "reset",
    method: "POST",
    path: "/api/reset",
    after: "/api/apps",
  },
];

// ── QUARANTINE ───────────────────────────────────────────────────────
// Status-compared only. Every entry states why the body cannot be.

export const QUARANTINE = [
  // -- outbound to Apple / iTunes. A parity run must not depend on a
  //    third party's availability or on what Apple served that minute.
  {
    route: "/api/search",
    method: "POST",
    why: "hits the iTunes Search API; results change with Apple's index",
  },
  {
    route: "/api/scrape",
    method: "POST",
    why: "downloads and parses live App Store HTML",
  },
  {
    route: "/api/sync/trigger",
    method: "POST",
    why: "re-scrapes every tracked app against Apple; also long-running",
  },
  {
    route: "/api/manual-apps/[id]/scrape",
    method: "POST",
    why: "fetches the manual app's live policy URL; probePolicyRoutes holds its refusals and its limit on both, the policy-store oracle the fetch",
  },
  {
    route: "/api/dev/seed-sample-data",
    method: "POST",
    why: "its live mode scrapes Apple, and its canned mode mints random ids under each server's own clock; probeSeedRoute empties both servers, has each seed itself and compares the two libraries",
  },

  // -- outbound to archive.org
  {
    route: "/api/apps/[id]/import-history",
    method: "POST",
    why: "queries archive.org and can submit Save Page Now",
  },
  {
    route: "/api/wayback/import-all",
    method: "POST",
    why: "bulk archive.org crawl; long-running and rate-limited upstream",
  },
  {
    route: "/api/wayback/import-all",
    method: "GET",
    why: "its payload is Rust-only since the Wayback redesign (docs/WAYBACK_IMPORT.md): the core's state carries the redesigned runner's blob, while the Node rollback keeps the old runner and its v2 blob; the HEAD probe still holds routing and the gate on both",
  },

  // -- outbound to an AI provider
  {
    route: "/api/ai/test",
    method: "POST",
    why: "opens a connection to the configured AI provider; probeAiRoutes runs it on both against a loopback fake provider, the AI-routes oracle the rest",
  },
  {
    route: "/api/ai/models",
    method: "POST",
    why: "lists models from the configured AI provider; probeAiRoutes runs it on both against a loopback fake provider, the AI-routes oracle the rest",
  },
  {
    route: "/api/ai/policy-sample",
    method: "POST",
    why: "runs a live completion against the AI provider; probeAiRoutes runs it on both against a loopback fake provider, the AI-routes oracle the rest",
  },
  {
    route: "/api/policy/regenerate",
    method: "POST",
    why: "re-fetches policy text and calls the AI provider; probeAiRoutes runs its summarise phase on both, whole and streamed, against a loopback fake provider, the AI-routes oracle the fetch",
  },
  {
    route: "/api/policy/sync-all",
    method: "POST",
    why: "bulk policy fetch across every app; long-running. probePolicySyncRoute holds its refusals and its limit on both, the policy-runner oracle the runs",
  },

  // -- outbound to an arbitrary user-supplied endpoint
  {
    route: "/api/notifications/webhook-test",
    method: "POST",
    why: "POSTs to a user-configured webhook URL — must never fire in CI; probeLeftoverRoutes holds its refusals (a loopback URL, a bad format, a bad body) on both",
  },

  // -- host dependent. cfgutil itself runs in the Tauri shell; these
  //    record what it did and gate what it may do next. The device-routes
  //    oracle (core/scripts/extract-device-routes-cases.mjs) replays them
  //    over a recorded MobileSync tree, and probeDeviceRoutes
  //    (scripts/parity/device-probes.mjs) holds what both servers answer.
  {
    route: "/api/device-actions/backup",
    method: "POST",
    why: "verifies a backup in the host's MobileSync folder, which differs per machine; the oracle replays it, probeDeviceRoutes holds its refusals on both",
  },
  {
    route: "/api/device-actions/uninstall",
    method: "GET,POST",
    why: "its gate re-reads that MobileSync folder; the oracle replays the gate and the log, probeDeviceRoutes reads the gate and holds the refusal on both",
  },
  {
    route: "/api/device-sync/preview",
    method: "POST",
    why: "diffs a device against an app list the client sends; the oracle replays it, probeDeviceRoutes compares a diff over the fixture library",
  },
  {
    route: "/api/device-sync/commit",
    method: "POST",
    why: "rewrites a device's app links (and can delete apps) and stamps the device with the server's clock; the oracle replays it, probeDeviceRoutes holds its refusals on both",
  },

  // -- file downloads and uploads, sized by host state. The differ cannot
  //    hold them; read-parity's probes do, after every other pass:
  //    probeBundleRoutes (scripts/parity/bundles-probes.mjs) for the audit
  //    bundle, then probeBackupRoutes (scripts/parity/backup-probes.mjs).
  {
    route: "/api/backup/export",
    method: "GET",
    why: "downloads the whole database as a signed JSON envelope: every row, each server's own audit trail and clock",
  },
  {
    route: "/api/backup/snapshots/[filename]",
    method: "GET",
    why: "streams a snapshot file whose name is generated per run",
  },
  {
    route: "/api/backup/restore",
    method: "POST",
    why: "replaces the live database — would destroy the parity fixture mid-run",
  },
  {
    route: "/api/import/audit-bundle",
    method: "POST",
    why: "takes an uploaded bundle, multipart from the real client; probeBundleRoutes uploads each server's own export to both, as JSON and as a form",
  },

  {
    route: "/api/imports/items/retry",
    method: "POST",
    why: "retry re-enters the scrape path against Apple",
  },
  {
    route: "/api/imports/items/change-match",
    method: "POST",
    why: "re-scrapes the supplied App Store URL — returns 502 with no network",
  },
  {
    route: "/api/manual-apps/[id]/restore",
    method: "POST",
    why: "needs a soft-deleted manual app; the delete runs later in the order",
  },
  {
    route: "/api/preview",
    method: "GET",
    why: "requires ?url= and fetches that third-party page; probeLeftoverRoutes holds its refusals on both",
  },
  {
    route: "/api/favicon",
    method: "GET",
    why: "requires ?host= and fetches that host's favicon; probeLeftoverRoutes holds its refusals on both",
  },
  {
    route: "/api/backup/preview",
    method: "POST",
    why: "requires an uploaded backup payload; probeBackupRoutes uploads each server's own export to both",
  },
  {
    route: "/api/export/audit-bundle",
    method: "POST",
    why: "403 under the seeded focus, and a download stamped with the clock once allowed; probeBundleRoutes turns the flag on and compares the two exports",
  },
];
