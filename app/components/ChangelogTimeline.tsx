"use client";

import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { bareVersion } from "../../lib/app-version";
import type {
  ChangeEntry,
  ChangelogRow,
  ReviewChangelogRow,
  SnapshotChangelogRow,
} from "../../lib/changelog-types";
import {
  type DateFormatMode,
  formatDate as formatDateWithMode,
} from "../../lib/date-format";
import { useDateFormat } from "../../lib/date-format-hook";
import {
  describePolicyFailure,
  isPolicyFailure,
} from "../../lib/policy-event-copy";
import { scrollPulse } from "../../lib/scroll-pulse";
import {
  type FoldedRun,
  foldSummaryMessage,
  foldTimeline,
  sameLocalDay,
  sameLocalYear,
} from "../../lib/timeline-fold";
import { waybackChangeWindow } from "../../lib/wayback-timeline";
import AppChangeTimeline from "./charts/AppChangeTimeline";
import "./changelog-timeline.css";

// Local aliases so the existing rendering code that references SnapshotRow
// keeps working without renaming every call-site. The client is now fed a
// merged snapshot+review stream by `getChangelog` — branching on row.kind
// happens in the top-level `rows.map` below.
type SnapshotRow = SnapshotChangelogRow;
type ReviewRow = ReviewChangelogRow;

/**
 * Shape returned by GET /api/policy/version/[id]. Populated lazily when the
 * user clicks a privacy-policy changelog point that carries a
 * `policy_version_id`, so we can render the captured source text inline.
 */
interface PolicyVersionResponse {
  app_id: string;
  archive_submitted_at?: number | null;
  /** Internet Archive snapshot URL, populated best-effort after a rescrape. */
  archive_url?: string | null;
  first_fetched_at: number;
  id: string;
  last_fetched_at: number;
  policy_url: string | null;
  source_final_url: string | null;
  source_origin: string | null;
  source_text: string;
  source_title: string | null;
  source_word_count: number;
}

type PreviewState =
  | { status: "loading" }
  | { status: "loaded"; data: PolicyVersionResponse }
  | { status: "error"; message: string };

/**
 * Wire format for GET /api/policy/version/[id]/diff. Mirrors
 * PolicyDiffLine / PolicyDiffWord in lib/policy-diff.ts — intentionally
 * duplicated here because this is a client component and we don't want to
 * drag server-only imports into the browser bundle.
 */
interface PolicyDiffWord {
  text: string;
  type: "unchanged" | "added" | "removed";
}

interface PolicyDiffLine {
  text: string;
  type: "unchanged" | "added" | "removed";
  words?: PolicyDiffWord[];
}

interface PolicyDiffResponse {
  current: { id: string; first_fetched_at: number; source_word_count: number };
  lines: PolicyDiffLine[];
  previous: { id: string; first_fetched_at: number; source_word_count: number };
  stats: {
    added: number;
    removed: number;
    unchanged: number;
    truncated: boolean;
  };
}

type DiffState =
  | { status: "loading" }
  | { status: "loaded"; data: PolicyDiffResponse }
  | { status: "error"; message: string };

/**
 * Cap the preview text so the DOM doesn't have to render a 300 KB policy.
 * Matches the cap in PolicyPreviewBlock on AppDetailView.
 */
const PREVIEW_MAX_CHARS = 6000;

/** Rendered-diff-line ceiling so an unusually long policy can't freeze the DOM. */
const DIFF_MAX_LINES = 4000;

/**
 * Date helpers route through `lib/date-format.ts` so every changelog
 * surface respects Settings → Appearance → Date format. The previous
 * versions of these were locally-defined `Intl.DateTimeFormat('en-AU', ...)`
 * calls — they hard-coded a single locale, ignored the user's pref, and
 * were the last holdout when the rest of the app was migrated to the
 * shared formatter (see AGENTS.md "Recent Work Summary").
 *
 * The thin wrappers below preserve the call sites' ergonomics
 * (`formatDate(ts, mode)` for "date + time", `formatShortDate(ts, mode)`
 * for "date only") while delegating to `formatDate` from
 * `lib/date-format.ts`. Each call site already calls
 * `useDateFormat()` to get `mode` from the live preference.
 */
function formatDate(ts: number, mode: DateFormatMode) {
  return formatDateWithMode(ts, mode, { withTime: true });
}

/** Date-only variant used for the per-snapshot release-date chip. */
function formatShortDate(ts: number, mode: DateFormatMode) {
  return formatDateWithMode(ts, mode);
}

function dotClass(row: SnapshotRow, index: number) {
  // Wayback imports get their own timeline dot colour regardless of whether
  // the snapshot happened to change anything — the provenance is the most
  // important signal we can convey visually on the sparse set of imported
  // rows. The CSS class `wayback` is layered on top of the usual states so
  // the ring/shape rules from `first-sync` / `has-changes` still apply.
  if (row.source === "wayback") {
    if (row.changes_detected) {
      return "wayback has-changes";
    }
    return "wayback no-changes";
  }
  if (
    index === 0 &&
    row.changes_detected === 0 &&
    row.changes_summary.length === 0
  ) {
    return "first-sync";
  }
  if (row.changes_detected) {
    return "has-changes";
  }
  return "no-changes";
}

type WaybackT = (key: string) => string;

/**
 * Format a Wayback snapshot URL for a compact inline label. Extracts the
 * 14-digit YYYYMMDDhhmmss timestamp and renders it as an ISO-ish date so
 * users can eyeball which capture the row came from without opening it.
 * Falls back to the localised `wayback_capture_fallback` string when the
 * URL is missing or doesn't match the standard Wayback format.
 */
function formatWaybackTimestampLabel(
  t: WaybackT,
  url: string | null | undefined
): string {
  if (!url) {
    return t("wayback_capture_fallback");
  }
  const m = url.match(/\/web\/(\d{14})/);
  if (!m) {
    return t("wayback_capture_fallback");
  }
  const ts = m[1];
  return `Wayback · ${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
}

/**
 * Client-side mirror of `formatQuarterLabel` from lib/historical-import.ts
 * — turns an epoch-ms target into "Q1 2026". The lib function doesn't ship
 * client-side (it's pulled into the server-only changelog write path), so
 * the bell duplicates the trivial maths here. The "Q" prefix and trailing
 * year are deliberately left in Latin — both forms ("Q1 2026") read fine
 * across Crowdin's en + zh bundles, and the more localised "2026 年第 1
 * 季度" would diverge from how every other Wayback affordance in the app
 * renders the quarter (badge label, settings card, audit-bundle exports).
 */
function formatQuarterLabelClient(ms: number): string {
  if (!Number.isFinite(ms)) {
    return "";
  }
  const d = new Date(ms);
  const q = Math.floor(d.getUTCMonth() / 3) + 1;
  return `Q${q} ${d.getUTCFullYear()}`;
}

/**
 * Render a small pill describing what triggered the rescrape that produced
 * this snapshot. Legacy rows (triggered_by === null) still render a generic
 * "Live sync" pill so the timeline reads consistently. Wayback rows now
 * render their own "Wayback sync" variant so the sync subcategory is
 * labelled explicitly — the per-row date badge still carries the specific
 * archive timestamp, but the pill makes the subcategory (import/wayback/
 * scheduled/manual) scannable at a glance across mixed-history timelines.
 */
function TriggerPill({
  trigger,
  isWayback,
  appVersion,
}: {
  trigger: "scheduled" | "manual" | "import" | "wayback" | "sample" | null;
  isWayback: boolean;
  /**
   * App Store version Apple reported at the time of this snapshot.
   * Currently only surfaced inline for the wayback pill, where it
   * answers "what version did the archive capture?" — the stand-alone
   * version-chip rendered next to the pill is suppressed for wayback
   * rows so the version isn't shown twice. Live syncs keep the
   * existing chip; the pill there is just the subcategory label.
   */
  appVersion?: string | null;
}) {
  // i18n — labels + tooltip titles read from `trigger_pill.*`. Visual
  // styling (icon glyph + colour palette) stays inline because it's
  // language-agnostic. The wayback `title` is interpolated with the
  // captured-at app version when present.
  const t = useTranslations("trigger_pill");
  // `timeline.version_prefix` so the inline "v1.2.3" suffix below stays
  // localisable alongside the standalone version-chip.
  const tTimeline = useTranslations("timeline");
  interface Style {
    bg: string;
    border: string;
    fg: string;
    icon: string;
  }
  const STYLES: Record<
    "scheduled" | "manual" | "import" | "wayback" | "sample" | "legacy",
    Style
  > = {
    scheduled: {
      bg: "rgba(37, 99, 235, 0.10)",
      fg: "color-mix(in srgb, var(--blue) 80%, var(--text))",
      border: "color-mix(in srgb, var(--blue) 80%, var(--text))",
      icon: "⏱",
    },
    manual: {
      bg: "rgba(245, 158, 11, 0.14)",
      fg: "color-mix(in srgb, var(--orange) 80%, var(--text))",
      border: "color-mix(in srgb, var(--orange) 80%, var(--text))",
      icon: "👆",
    },
    import: {
      bg: "rgba(100, 116, 139, 0.14)",
      fg: "var(--text-2)",
      border: "var(--text-3)",
      icon: "⬇",
    },
    // Purple palette mirrors the wayback-badge + wayback timeline dot
    // so all three read as the same family.
    wayback: {
      bg: "rgba(124, 58, 237, 0.10)",
      fg: "var(--wayback-accent)",
      border: "var(--wayback-accent)",
      icon: "🕰",
    },
    // SAMPLE — dev-only seed data. Same purple register as the
    // /onboard preview banner and the dev-tooling family (DevMenu,
    // feature-flag highlights) so it reads as "this came from a
    // developer surface, not a real sync". Distinct icon from
    // wayback's clock so the two purple pills don't read as
    // duplicates on a mixed timeline.
    sample: {
      bg: "rgba(168, 85, 247, 0.14)",
      fg: "color-mix(in srgb, var(--purple) 80%, var(--text))",
      border: "color-mix(in srgb, var(--purple) 80%, var(--text))",
      icon: "🧪",
    },
    legacy: {
      bg: "rgba(100, 116, 139, 0.10)",
      fg: "var(--text-3)",
      border: "var(--border-strong)",
      icon: "◼",
    },
  };

  // Wayback rows wear the 'wayback' pill regardless of what
  // triggered_by says — the `isWayback` prop is derived from the
  // row's source column, which is the source of truth. SAMPLE rows
  // override even that: a wayback-shaped sample (synthetic archive
  // history from the seed) still reads as SAMPLE first because
  // distinguishing dev data from real archive data trumps the
  // archive-vs-live distinction. Older rows missing the trigger
  // column still fall back to 'legacy' so the timeline reads
  // consistently.
  const key =
    trigger === "sample"
      ? "sample"
      : isWayback
        ? "wayback"
        : trigger === "scheduled" ||
            trigger === "manual" ||
            trigger === "import"
          ? trigger
          : "legacy";
  const style = STYLES[key];
  const label = t(`${key}_label`);
  const baseTitle = t(`${key}_title`);
  const title =
    key === "wayback" && appVersion
      ? t("wayback_with_version", {
          title: baseTitle,
          version: bareVersion(appVersion),
        })
      : baseTitle;

  return (
    <span
      className={`trigger-pill trigger-pill-${key}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        fontSize: 11,
        fontWeight: 600,
        padding: "2px 8px",
        borderRadius: 999,
        background: style.bg,
        color: style.fg,
        border: `1px solid ${style.border}`,
      }}
      title={title}
    >
      <span aria-hidden="true">{style.icon}</span>
      {label}
      {/*
        Wayback pills append the captured app version inline so users
        can see at a glance which release the archive snapshot
        corresponds to — answers "did the labels change because the
        app updated, or because Apple's UI moved around it?". Other
        pills don't bother because the standalone version-chip next
        to them already does the job.
      */}
      {key === "wayback" && appVersion && (
        <span>
          ·{" "}
          {tTimeline("version_prefix", {
            version: bareVersion(appVersion),
          })}
        </span>
      )}
    </span>
  );
}

type CardTitleT = (
  key: string,
  values?: Record<string, string | number>
) => string;

/**
 * Choose a more specific card title for all-policy rows so "first-ever
 * download", "rescraped — unchanged" and "rescrape failed" read clearly
 * on the timeline. Translator-typed first arg keeps the helper locale-
 * aware while staying out of React's hook ordering — it's called from
 * inside a memoised render path that already has `tCt` in scope.
 */
function policyCardTitle(t: CardTitleT, changes: ChangeEntry[]): string {
  const events = new Set(changes.map((c) => c.policy_event ?? "changed"));
  const count = changes.length;
  const useSuffix = count > 1;
  if (events.size === 1) {
    const only = events.values().next().value;
    const args = { count };
    if (only === "first") {
      return useSuffix
        ? t("policy_card_first_suffix", args)
        : t("policy_card_first");
    }
    if (only === "same") {
      return useSuffix
        ? t("policy_card_same_suffix", args)
        : t("policy_card_same");
    }
    if (only === "changed") {
      return useSuffix
        ? t("policy_card_changed_suffix", args)
        : t("policy_card_changed");
    }
    if (only === "error") {
      return useSuffix
        ? t("policy_card_error_suffix", args)
        : t("policy_card_error");
    }
  }
  return useSuffix
    ? t("policy_card_mixed_suffix", { count })
    : t("policy_card_mixed");
}

/**
 * Card title for rows whose every entry is a wayback-attempt. Three
 * user-visible variants when the row is single-kind ("requested",
 * "failed to request", "no capture found"); falls back to the neutral
 * "archive activity" label when the row mixes kinds.
 */
function waybackAttemptCardTitle(
  t: CardTitleT,
  changes: ChangeEntry[]
): string {
  const events = new Set(changes.map((c) => c.wayback_event ?? "no_capture"));
  const count = changes.length;
  const useSuffix = count > 1;
  if (events.size === 1) {
    const only = events.values().next().value;
    const args = { count };
    if (only === "requested_snapshot") {
      return useSuffix
        ? t("wayback_card_requested_suffix", args)
        : t("wayback_card_requested");
    }
    if (only === "save_now_failed") {
      return useSuffix
        ? t("wayback_card_save_now_failed_suffix", args)
        : t("wayback_card_save_now_failed");
    }
    if (only === "no_capture") {
      return useSuffix
        ? t("wayback_card_no_capture_suffix", args)
        : t("wayback_card_no_capture");
    }
  }
  return useSuffix
    ? t("wayback_card_mixed_suffix", { count })
    : t("wayback_card_mixed");
}

export interface ChangelogTimelineFlagState {
  // Wave I — per-chart gates inside HistoryStatsStrip.
  chartsCategoryTrend: boolean;
  chartsTrendLegend: boolean;
  chartsTrendPresets: boolean;
  liveRows: boolean;
  matchesLiveSyncBadge: boolean;
  policyDiffToggle: boolean;
  policyPreviewToggle: boolean;
  reviewRows: boolean;
  reviewSnapshotChips: boolean;
  triggerPills: boolean;
  versionChip: boolean;
  waybackRows: boolean;
  waybackToggle: boolean;
}

export default function ChangelogTimeline({
  rows,
  defaultShowImported = true,
  appId,
  flags,
  hasMore = false,
}: {
  rows: ChangelogRow[];
  /**
   * Initial state of the "show Wayback imports" toggle, derived from the
   * `wayback_show_imported` setting. Users can still flip it locally here
   * without changing their global preference.
   */
  defaultShowImported?: boolean;
  /**
   * When provided, enables the "History stats" strip under the timeline
   * that calls `/api/apps/[id]/history-stats` to show category trend +
   * changes-per-quarter aggregates built partly from imported rows.
   */
  appId?: string;
  /**
   * Wave I — per-surface flag state. Each `flag.detail.timeline.*` flag
   * threads through here; missing flags fall back to true so legacy
   * callers stay rendering as before.
   */
  flags?: Partial<ChangelogTimelineFlagState>;
  /**
   * Whether rows older than `rows` exist server-side. When true (and
   * `appId` is set) a "Show older entries" control fetches the next page
   * from `/api/apps/[id]/changelog?before=…`.
   */
  hasMore?: boolean;
}) {
  // i18n — wayback badge / "Matches live sync" / preview/diff toggles /
  // wayback-toggle checkbox label all read from `timeline.*`. Per-row
  // ChangeEntry descriptions are dynamically composed strings stored
  // in the DB and remain English in v1.
  const tTimeline = useTranslations("timeline");
  const tCt = useTranslations("changelog_timeline");

  const tf: ChangelogTimelineFlagState = {
    liveRows: flags?.liveRows ?? true,
    waybackRows: flags?.waybackRows ?? true,
    waybackToggle: flags?.waybackToggle ?? true,
    triggerPills: flags?.triggerPills ?? true,
    versionChip: flags?.versionChip ?? true,
    matchesLiveSyncBadge: flags?.matchesLiveSyncBadge ?? true,
    reviewRows: flags?.reviewRows ?? true,
    reviewSnapshotChips: flags?.reviewSnapshotChips ?? true,
    policyPreviewToggle: flags?.policyPreviewToggle ?? true,
    policyDiffToggle: flags?.policyDiffToggle ?? true,
    chartsCategoryTrend: flags?.chartsCategoryTrend ?? true,
    chartsTrendPresets: flags?.chartsTrendPresets ?? true,
    chartsTrendLegend: flags?.chartsTrendLegend ?? true,
  };
  const chartsCategoryTrendOn = tf.chartsCategoryTrend;
  const chartsTrendPresetsOn = tf.chartsTrendPresets;
  const chartsTrendLegendOn = tf.chartsTrendLegend;
  // Keyed by the policy_version_id; we only fetch each version once per
  // session even if the same id appears on multiple entries (it can, if the
  // policy was rescraped with identical text and reused the deduped row).
  const [previews, setPreviews] = useState<Record<string, PreviewState>>({});
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});
  // Which `rowId:changeIndex` composite currently has its *preview* open.
  // We use a composite key because each timeline row can carry multiple
  // change entries, and in theory more than one could be a privacy-policy
  // event. Preview and diff track independently so users can inspect both
  // side-by-side for the same row.
  const [expandedPreview, setExpandedPreview] = useState<string | null>(null);
  const [expandedDiff, setExpandedDiff] = useState<string | null>(null);
  // Which snapshot row is currently flashing, and a monotonic "nonce" so
  // clicking the same link twice re-triggers the animation (each click
  // bumps the nonce, so the effect inside TimelineSnapshotItem restarts
  // even when the id hasn't changed). Kept at the top-level component so
  // review rows anywhere in the merged feed can pulse any snapshot.
  const [pulsed, setPulsed] = useState<{ id: string; nonce: number } | null>(
    null
  );
  // Which folded runs of quiet checks are open, by fold id (the id of the
  // run's first row, so an open fold stays open while older pages extend
  // it). Every fold starts closed on every visit, as on iOS.
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const toggleFold = (foldId: string) => {
    setExpandedFolds((prev) => {
      const next = new Set(prev);
      if (next.has(foldId)) {
        next.delete(foldId);
      } else {
        next.add(foldId);
      }
      return next;
    });
  };
  // Local override for the wayback-imports toggle. Initialises from the
  // server-provided `defaultShowImported`; any flip on this page is
  // intentionally session-local so the global preference isn't silently
  // rewritten from an ad-hoc inspection.
  const [showImported, setShowImported] = useState(defaultShowImported);
  // Re-sync local state if the settings prop changes (e.g. user saves a new
  // default in another tab and navigates back to the detail page).
  useEffect(() => {
    setShowImported(defaultShowImported);
  }, [defaultShowImported]);

  // "Show older entries". The detail payload carries only the newest page,
  // so a long run of no-change syncs can never push the reconstructed
  // 2021 history out of reach — older pages are fetched on demand and
  // appended. Reset whenever the parent hands over a fresh first page
  // (post-sync refetch), which also drops any stale older rows.
  const [olderRows, setOlderRows] = useState<ChangelogRow[]>([]);
  const [olderHasMore, setOlderHasMore] = useState(hasMore);
  const [olderLoading, setOlderLoading] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  useEffect(() => {
    setOlderRows([]);
    setOlderHasMore(hasMore);
    setOlderError(null);
  }, [rows, hasMore]);
  const allRows = useMemo(() => {
    if (olderRows.length === 0) {
      return rows;
    }
    const seen = new Set(rows.map((r) => r.id));
    return [...rows, ...olderRows.filter((r) => !seen.has(r.id))];
  }, [rows, olderRows]);
  const loadOlder = async () => {
    if (!appId || olderLoading || allRows.length === 0) {
      return;
    }
    const oldest = allRows[allRows.length - 1].scraped_at;
    setOlderLoading(true);
    setOlderError(null);
    try {
      const res = await fetch(
        `/api/apps/${encodeURIComponent(appId)}/changelog?before=${oldest}&limit=50`
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(data?.error ?? `Request failed (${res.status})`);
      }
      const data = (await res.json()) as {
        rows: ChangelogRow[];
        hasMore: boolean;
      };
      setOlderRows((prev) => [...prev, ...data.rows]);
      setOlderHasMore(data.hasMore);
    } catch (error) {
      setOlderError(error instanceof Error ? error.message : String(error));
    } finally {
      setOlderLoading(false);
    }
  };

  const waybackCount = useMemo(
    () =>
      allRows.filter((r) => r.kind === "snapshot" && r.source === "wayback")
        .length,
    [allRows]
  );
  const visibleRows = useMemo(() => {
    // Wave I — apply per-row flags before everything else. Each row is
    // dropped only when its kind/source's flag explicitly resolves off:
    //   liveRows         — synthetic "live" rows from scheduled/manual syncs
    //   waybackRows      — rows whose source = 'wayback' (archive imports)
    //   reviewRows       — review-action rows (mark reviewed / dismissed / snoozed)
    // The `showImported` toggle still gates wayback rows on top of the
    // flag — flipping the toggle off hides them regardless of the flag.
    const filtered = allRows.filter((r) => {
      if (r.kind === "review") {
        return tf.reviewRows;
      }
      if (r.kind === "snapshot") {
        if (r.source === "wayback") {
          return tf.waybackRows;
        }
        return tf.liveRows;
      }
      return true;
    });
    return showImported
      ? filtered
      : filtered.filter(
          (r) => !(r.kind === "snapshot" && r.source === "wayback")
        );
  }, [allRows, showImported, tf.liveRows, tf.waybackRows, tf.reviewRows]);

  // Index of the earliest (last-rendered) *snapshot* row — used to pick out the
  // "first scan recorded" marker. We compute it against the snapshot subset so
  // an interleaved review row never accidentally takes the "first-sync" slot.
  // Computed from `visibleRows` so a filtered-out wayback row at the tail
  // never claims the marker, and a live row newly-exposed by filtering can
  // legitimately take it.
  let lastSnapshotIndex = -1;
  for (let i = visibleRows.length - 1; i >= 0; i -= 1) {
    if (visibleRows[i].kind === "snapshot") {
      lastSnapshotIndex = i;
      break;
    }
  }
  // Same idea for the newest snapshot, so `dotClass` treats only the newest
  // snapshot as the "latest sync" visual anchor regardless of review rows
  // above it in the merged feed.
  let firstSnapshotIndex = -1;
  for (let i = 0; i < visibleRows.length; i += 1) {
    if (visibleRows[i].kind === "snapshot") {
      firstSnapshotIndex = i;
      break;
    }
  }
  // The row that will render as "First scan recorded" (or the archive
  // baseline): the oldest loaded snapshot with nothing to diff, once nothing
  // older is left to fetch. Named to the fold below so a legacy first scan
  // with no stored trigger is never counted as one more quiet check.
  const firstScanRow =
    !olderHasMore && lastSnapshotIndex >= 0
      ? visibleRows[lastSnapshotIndex]
      : null;
  const firstScanId =
    firstScanRow?.kind === "snapshot" &&
    (firstScanRow.changes_summary?.length ?? 0) === 0
      ? firstScanRow.id
      : null;
  // Runs of two or more quiet checks fold into one row (lib/timeline-fold.ts,
  // the rule the iOS companion uses). Folded over the first page and every
  // older page together, so a run grows as older pages arrive; each fold is
  // keyed on its first row, which stays put while the run grows.
  const items = useMemo(
    () =>
      foldTimeline(
        visibleRows,
        firstScanId ? { keep: new Set([firstScanId]) } : undefined
      ),
    [visibleRows, firstScanId]
  );
  const indexById = useMemo(
    () => new Map(visibleRows.map((row, index) => [row.id, index] as const)),
    [visibleRows]
  );
  const pulseSnapshot = (snapshotId: string) => {
    // A review row only links to rows that were flagged for review, which
    // never fold; should that change, open the fold holding the target so
    // the anchor exists to scroll to.
    const holder = items.find(
      (item) =>
        item.kind === "folded" && item.rows.some((row) => row.id === snapshotId)
    );
    if (holder && !expandedFolds.has(holder.id)) {
      setExpandedFolds((prev) => new Set(prev).add(holder.id));
    }
    // Nonce jumps each call so repeated clicks on the same row restart the
    // animation instead of being swallowed by React's identity check.
    setPulsed((prev) => ({
      id: snapshotId,
      nonce: (prev && prev.id === snapshotId ? prev.nonce : 0) + 1,
    }));
    // Scroll is done inside TimelineSnapshotItem's effect so it happens
    // after the element has the pulse class applied.
  };

  const togglePreview = (key: string, versionId: string) => {
    setExpandedPreview((prev) => (prev === key ? null : key));

    if (previews[versionId]) {
      return; // already loaded (or loading/error)
    }

    setPreviews((prev) => ({ ...prev, [versionId]: { status: "loading" } }));
    fetch(`/api/policy/version/${encodeURIComponent(versionId)}`)
      .then(async (res) => {
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          throw new Error(
            data?.error ?? tCt("request_failed", { status: res.status })
          );
        }
        return (await res.json()) as PolicyVersionResponse;
      })
      .then((data) => {
        setPreviews((prev) => ({
          ...prev,
          [versionId]: { status: "loaded", data },
        }));
      })
      .catch((error) => {
        setPreviews((prev) => ({
          ...prev,
          [versionId]: {
            status: "error",
            message:
              error instanceof Error ? error.message : tCt("load_failed"),
          },
        }));
      });
  };

  const toggleDiff = (key: string, versionId: string) => {
    setExpandedDiff((prev) => (prev === key ? null : key));

    if (diffs[versionId]) {
      return;
    }

    setDiffs((prev) => ({ ...prev, [versionId]: { status: "loading" } }));
    fetch(`/api/policy/version/${encodeURIComponent(versionId)}/diff`)
      .then(async (res) => {
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          // 404 is expected when there's no earlier version text on file —
          // either this is the first-ever scrape, or the change was
          // detected before the diff feature started persisting full text.
          // The old message read as a raw "not found"; the longer copy
          // here explains what's really going on and sets the expectation
          // that the *next* change will have a full diff.
          if (res.status === 404) {
            throw new Error(tCt("earlier_not_captured"));
          }
          throw new Error(
            data?.error ?? tCt("request_failed", { status: res.status })
          );
        }
        return (await res.json()) as PolicyDiffResponse;
      })
      .then((data) => {
        setDiffs((prev) => ({
          ...prev,
          [versionId]: { status: "loaded", data },
        }));
      })
      .catch((error) => {
        setDiffs((prev) => ({
          ...prev,
          [versionId]: {
            status: "error",
            message:
              error instanceof Error ? error.message : tCt("load_failed"),
          },
        }));
      });
  };

  if (allRows.length === 0) {
    return (
      <div className="empty-state" style={{ padding: "40px 0" }}>
        <div className="empty-state-icon">📜</div>
        <div className="empty-state-title">{tCt("empty_no_history_title")}</div>
        <p className="empty-state-text">{tCt("empty_no_history_body")}</p>
      </div>
    );
  }

  // One timeline row, rendered as it always was. `i` is the row's place in
  // `visibleRows`, which the first-scan marker, the latest-sync dot, the
  // previous-version lookup and the wayback change window all read: a fold
  // changes where a row paints, never where it sits in the history.
  const renderRow = (row: ChangelogRow) => {
    const i = indexById.get(row.id) ?? -1;
    if (row.kind === "review") {
      return (
        <ReviewTimelineItem
          key={row.id}
          onSnapshotClick={pulseSnapshot}
          row={row}
          showSnapshotChips={tf.reviewSnapshotChips}
        />
      );
    }

    // The oldest *loaded* row is only the first scan when nothing
    // older is left to fetch.
    const isFirst = i === lastSnapshotIndex && !olderHasMore;
    const snapshotPosition = i === firstSnapshotIndex ? 0 : 1;
    const previousLiveSnapshot = visibleRows
      .slice(i + 1)
      .find(
        (candidate): candidate is SnapshotRow =>
          candidate.kind === "snapshot" &&
          candidate.source !== "wayback" &&
          !!candidate.app_version
      );
    // A reconstructed change happened somewhere between the last
    // archived copy with the old labels and this one.
    const changeWindow = waybackChangeWindow(visibleRows, i);

    return (
      <TimelineSnapshotItem
        diffs={diffs}
        expandedDiff={expandedDiff}
        expandedPreview={expandedPreview}
        isFirst={isFirst}
        key={row.id}
        previews={previews}
        previousAppVersion={previousLiveSnapshot?.app_version ?? null}
        pulsed={pulsed}
        showMatchesLiveSyncBadge={tf.matchesLiveSyncBadge}
        showPolicyDiffToggle={tf.policyDiffToggle}
        showPolicyPreviewToggle={tf.policyPreviewToggle}
        showTriggerPills={tf.triggerPills}
        showVersionChip={tf.versionChip}
        snapshot={row}
        snapshotPosition={snapshotPosition}
        toggleDiff={toggleDiff}
        togglePreview={togglePreview}
        waybackChangedFrom={changeWindow?.fromMs ?? null}
      />
    );
  };

  return (
    <>
      {/* Per-page controls: only show the Wayback toggle when there's
          actually an imported row to toggle. Keeps the header clean on
          apps that have never been backfilled. Wave I: also gated on
          `flag.detail.timeline.wayback_toggle` so audiences who don't
          care about archive history don't see the inline checkbox. */}
      {tf.waybackToggle && waybackCount > 0 && (
        <div
          className="timeline-controls"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            padding: "8px 0 12px",
            borderBottom: "1px solid var(--border)",
            marginBottom: 12,
          }}
        >
          <div style={{ fontSize: 12, color: "var(--text-3)" }}>
            <span aria-hidden="true" style={{ marginRight: 6 }}>
              🕰
            </span>
            {tTimeline("wayback_import_count", { count: waybackCount })}
          </div>
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12,
              color: "var(--text-2)",
              cursor: "pointer",
            }}
          >
            <input
              checked={showImported}
              onChange={(e) => setShowImported(e.target.checked)}
              type="checkbox"
            />
            {tTimeline("show_wayback_imports")}
          </label>
        </div>
      )}

      {/* Wave I — `flag.detail.charts.category_trend` gates the entire
          history-stats strip (the per-quarter sparkline + the category
          trend totals). When off the chart never mounts; when on, the
          inner trend_presets / trend_legend flags fine-tune what's
          rendered. */}
      {chartsCategoryTrendOn && appId && (
        <HistoryStatsStrip
          appId={appId}
          showLegend={chartsTrendLegendOn}
          showPresets={chartsTrendPresetsOn}
        />
      )}

      <div className="timeline">
        {items.map((item) =>
          item.kind === "folded" ? (
            <FoldedTimelineRun
              expanded={expandedFolds.has(item.id)}
              key={item.id}
              onToggle={() => toggleFold(item.id)}
              run={item}
            >
              {item.rows.map((row) => renderRow(row))}
            </FoldedTimelineRun>
          ) : (
            renderRow(item.row)
          )
        )}
      </div>
      {appId && (olderHasMore || olderError) ? (
        <div
          className="timeline-load-older"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 6,
            padding: "12px 0 4px",
          }}
        >
          {olderError ? (
            <div
              role="alert"
              style={{ fontSize: 12, color: "var(--danger, #b91c1c)" }}
            >
              {tTimeline("show_older_failed", { message: olderError })}
            </div>
          ) : null}
          <button
            className="btn btn-secondary"
            disabled={olderLoading}
            onClick={() => void loadOlder()}
            type="button"
          >
            {olderLoading ? (
              <>
                <span className="spinner" /> {tTimeline("show_older_busy")}
              </>
            ) : (
              tTimeline("show_older")
            )}
          </button>
        </div>
      ) : null}
    </>
  );
}

/**
 * Two or more consecutive quiet checks folded into one compact row:
 * "Checked 14 times, 3 Jun to 9 Oct 2026, no change". The row is a real
 * button carrying `aria-expanded`, and its accessible name is the summary
 * (the chevron is hidden from assistive tech). Opening it renders the
 * run's rows beneath with their usual markup, so nothing is lost. Red
 * when any check in the run failed, and the summary says how many.
 * Mirrors `FoldedTimelineRunView` in the iOS companion.
 */
function FoldedTimelineRun({
  run,
  expanded,
  onToggle,
  children,
}: {
  run: FoldedRun;
  expanded: boolean;
  onToggle: () => void;
  /** The run's rows, rendered by the parent so they read as before. */
  children: ReactNode;
}) {
  const tTimeline = useTranslations("timeline");
  const dateMode = useDateFormat();
  const message = foldSummaryMessage(run, {
    sameDay: sameLocalDay(run.oldest, run.newest),
    // The first date drops a year the last one already shows ("3 Jun to
    // 9 Oct 2026"); the numeric and ISO preferences keep it.
    first: formatDateWithMode(run.oldest, dateMode, {
      omitYear: sameLocalYear(run.oldest, run.newest),
    }),
    last: formatShortDate(run.newest, dateMode),
  });
  const summary = tTimeline(message.key, message.values);

  return (
    <div
      className={`timeline-fold${run.includesErrors ? " timeline-fold-failed" : ""}${
        expanded ? " timeline-fold-expanded" : ""
      }`}
      data-fold-count={run.count}
      data-fold-failed={run.errorCount}
    >
      <span aria-hidden="true" className="timeline-fold-dot" />
      <button
        aria-expanded={expanded}
        className="timeline-fold-toggle"
        onClick={onToggle}
        type="button"
      >
        <span className="timeline-fold-summary">{summary}</span>
        <span aria-hidden="true" className="timeline-fold-chevron">
          {expanded ? "▴" : "▾"}
        </span>
      </button>
      {expanded ? <div className="timeline-fold-rows">{children}</div> : null}
    </div>
  );
}

/**
 * Individual snapshot row. Extracted from the inline map so we can:
 *  1. Bind an `id="snapshot-<id>"` DOM anchor for deep-links from review
 *     rows (see `pulseSnapshot` in the parent),
 *  2. Own a local `pulsing` state driven by the parent's `pulsed` prop so
 *     the CSS animation restarts on every link-click (even when the same
 *     snapshot is re-clicked), and
 *  3. Scroll itself into view once the pulse fires.
 *
 * The visual behaviour mirrors the Privacy Map card pulse
 * (`pmap-card-target-pulse`) — same 1.9 s teardown window, same
 * requestAnimationFrame primer — so users get a consistent "here's what
 * you came for" flash across the app.
 */
function TimelineSnapshotItem({
  snapshot,
  isFirst,
  snapshotPosition,
  previousAppVersion,
  pulsed,
  previews,
  diffs,
  expandedPreview,
  expandedDiff,
  togglePreview,
  toggleDiff,
  showTriggerPills = true,
  showVersionChip = true,
  showMatchesLiveSyncBadge = true,
  showPolicyPreviewToggle = true,
  showPolicyDiffToggle = true,
  waybackChangedFrom = null,
}: {
  snapshot: SnapshotRow;
  isFirst: boolean;
  snapshotPosition: number;
  previousAppVersion: string | null;
  pulsed: { id: string; nonce: number } | null;
  previews: Record<string, PreviewState>;
  diffs: Record<string, DiffState>;
  expandedPreview: string | null;
  expandedDiff: string | null;
  togglePreview: (key: string, versionId: string) => void;
  toggleDiff: (key: string, versionId: string) => void;
  /**
   * Wave I — per-row decorations. Each one stays in the layout when its
   * flag resolves on; defaults preserve legacy "all visible" behaviour.
   */
  showTriggerPills?: boolean;
  showVersionChip?: boolean;
  showMatchesLiveSyncBadge?: boolean;
  showPolicyPreviewToggle?: boolean;
  showPolicyDiffToggle?: boolean;
  /**
   * Wayback change rows only: when the unchanged archive copy just before
   * this one was taken, so the card can say the change happened between
   * the two dates (lib/wayback-timeline.ts).
   */
  waybackChangedFrom?: number | null;
}) {
  // Translation hook scoped to the timeline namespace — needed inside
  // this inner component so the linter's recent string-extraction
  // (matches_live_sync, preview_text_button, etc.) resolves at runtime.
  // Hooks rules: must run unconditionally on every render of this
  // component, which is fine — this is the component's first line.
  const tTimeline = useTranslations("timeline");
  const tCt = useTranslations("changelog_timeline");
  // Settings → Appearance → Date format. Routes through useDateFormat
  // so date strings re-render reactively when the user changes the
  // preference in another tab/session.
  const dateMode = useDateFormat();
  const changes = snapshot.changes_summary ?? [];
  const isWayback = snapshot.source === "wayback";
  const versionChangedWithoutLabelChanges =
    !(isFirst || isWayback) &&
    changes.length === 0 &&
    !!snapshot.app_version &&
    !!previousAppVersion &&
    snapshot.app_version !== previousAppVersion;
  // Reusing the row's own id as the dependency key: when `pulsed.id` is us,
  // we run the scroll+flash effect; the monotonic `nonce` is what restarts
  // the animation on repeat clicks of the same review → snapshot link.
  const isTarget = pulsed !== null && pulsed.id === snapshot.id;
  const pulseNonce = isTarget ? pulsed!.nonce : 0;
  const [pulsing, setPulsing] = useState(false);
  // "Changed between …", dropped when both dates read the same.
  const changedFrom =
    isWayback && waybackChangedFrom !== null
      ? formatShortDate(waybackChangedFrom, dateMode)
      : null;
  const changedTo = formatShortDate(snapshot.scraped_at, dateMode);
  const changedBetween =
    changedFrom && changedFrom !== changedTo
      ? { from: changedFrom, to: changedTo }
      : null;

  useEffect(() => {
    if (!isTarget || pulseNonce === 0) {
      return;
    }
    const el = document.getElementById(`snapshot-${snapshot.id}`);
    if (!el) {
      return;
    }
    return scrollPulse(el, { onPulse: setPulsing, block: "center" });
  }, [isTarget, pulseNonce, snapshot.id]);

  return (
    <div
      className={`timeline-item${isWayback ? " timeline-item-wayback" : ""}`}
      id={`snapshot-${snapshot.id}`}
    >
      <div className={`timeline-dot ${dotClass(snapshot, snapshotPosition)}`} />

      <div className="timeline-date">
        {formatDate(snapshot.scraped_at, dateMode)}
      </div>

      <div
        className={`timeline-card${isWayback ? " timeline-card-wayback" : ""}${
          pulsing ? " timeline-card-pulse" : ""
        }`}
      >
        <div
          className="timeline-badges"
          style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 }}
        >
          {isWayback && (
            <span
              className="wayback-badge"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 999,
                background: "var(--wayback-badge-bg, rgba(124, 58, 237, 0.12))",
                color: "var(--wayback-accent)",
                border: "1px solid var(--wayback-accent)",
              }}
              title={tCt("wayback_dot_title")}
            >
              <span aria-hidden="true">🕰</span>
              {formatWaybackTimestampLabel(tCt, snapshot.wayback_snapshot_url)}
            </span>
          )}
          {showTriggerPills && (
            <TriggerPill
              appVersion={snapshot.app_version ?? null}
              isWayback={isWayback}
              trigger={snapshot.triggered_by ?? null}
            />
          )}
          {/*
            Per-snapshot App Store version chip. Captures what Apple reported
            at the time of the sync so a privacy-label change can be
            cross-referenced with a release. We render the chip on every
            snapshot that has a version (including the "First scan recorded"
            marker), so users can see what version the baseline was pinned
            to. Release date is best-effort — Apple sometimes omits it.
          */}
          {/*
            Wayback rows now carry the version inside the TriggerPill
            ("Wayback sync · v3.4.1"), so the standalone version-chip
            is suppressed for them — otherwise the row would show the
            same `v3.4.1` twice in adjacent badges. Live/scheduled/
            manual/import rows keep the chip because their pill is
            just the subcategory label and the chip adds release-date
            context that the pill doesn't try to carry.
          */}
          {showVersionChip && snapshot.app_version && !isWayback && (
            <span
              className="version-chip"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 999,
                background: "rgba(15, 118, 110, 0.10)",
                color: "color-mix(in srgb, var(--teal) 80%, var(--text))",
                border:
                  "1px solid color-mix(in srgb, var(--teal) 80%, var(--text))",
              }}
              title={tCt("version_chip_title")}
            >
              <span aria-hidden="true">📱</span>
              {tTimeline("version_prefix", {
                version: bareVersion(snapshot.app_version),
              })}
              {snapshot.app_version_updated_at
                ? ` · ${tCt("version_released", {
                    date: formatShortDate(
                      snapshot.app_version_updated_at,
                      dateMode
                    ),
                  })}`
                : ""}
            </span>
          )}
          {showMatchesLiveSyncBadge &&
            isWayback &&
            snapshot.matches_live_sync && (
              <span
                className="match-live-sync-badge"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 11,
                  fontWeight: 600,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: "rgba(5, 150, 105, 0.12)",
                  color: "color-mix(in srgb, var(--green) 80%, var(--text))",
                  border:
                    "1px solid color-mix(in srgb, var(--green) 80%, var(--text))",
                }}
                title={tCt("matches_live_sync_title")}
              >
                <span aria-hidden="true">✓</span>
                {tTimeline("matches_live_sync")}
              </span>
            )}
        </div>
        {isFirst && changes.length === 0 ? (
          <div className="timeline-card-title">
            {isWayback ? tCt("card_wayback_baseline") : tCt("card_first_scan")}
          </div>
        ) : changes.length === 0 ? (
          <div
            className="timeline-card-title"
            style={{ color: "var(--text-2)" }}
          >
            {versionChangedWithoutLabelChanges
              ? tTimeline("version_updated_no_label_changes", {
                  version: bareVersion(snapshot.app_version ?? ""),
                })
              : isWayback
                ? tCt("card_wayback_no_diff")
                : tCt("card_no_changes")}
          </div>
        ) : (
          <>
            <div className="timeline-card-title">
              {isWayback
                ? tCt("card_wayback_reconstruction", {
                    count: changes.length,
                  })
                : changes.every(
                      (c) =>
                        c.category === "privacy-policy" || isPolicyFailure(c)
                    )
                  ? policyCardTitle(tCt, changes)
                  : changes.every((c) => c.category === "wayback-attempt")
                    ? waybackAttemptCardTitle(tCt, changes)
                    : tCt("card_changes_detected", {
                        count: changes.length,
                      })}
            </div>
            {changedBetween ? (
              <div
                className="timeline-card-caption"
                style={{
                  fontSize: 12,
                  color: "var(--text-3)",
                  marginBottom: 6,
                }}
                title={tCt("wayback_changed_between_title")}
              >
                {tCt("wayback_changed_between", changedBetween)}
              </div>
            ) : null}
            {/* Derived at read time by getChangelog: the first live scrape
                compared with the newest imported archive capture before
                it. Say so, and link the capture, so the row is never
                mistaken for a change the scraper observed itself. */}
            {snapshot.archive_bridge ? (
              <div
                className="timeline-card-caption"
                style={{
                  fontSize: 12,
                  color: "var(--text-3)",
                  marginBottom: 6,
                }}
              >
                <span aria-hidden="true" style={{ marginRight: 4 }}>
                  🕰
                </span>
                {tCt("archive_bridge_caption", {
                  date: formatShortDate(
                    snapshot.archive_bridge.from_scraped_at,
                    dateMode
                  ),
                })}
                {snapshot.archive_bridge.wayback_snapshot_url ? (
                  <>
                    {" · "}
                    <a
                      className="link-button-inline"
                      href={snapshot.archive_bridge.wayback_snapshot_url}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      {tTimeline("wayback_link")}
                    </a>
                  </>
                ) : null}
              </div>
            ) : null}
            {changes.map((c, ci) => {
              const isPolicyEntry = c.category === "privacy-policy";
              const isWaybackAttempt = c.category === "wayback-attempt";
              const hasVersion = isPolicyEntry && !!c.policy_version_id;
              const entryKey = `${snapshot.id}:${ci}`;
              const isPreviewOpen = expandedPreview === entryKey;
              const isDiffOpen = expandedDiff === entryKey;
              const preview = hasVersion
                ? previews[c.policy_version_id as string]
                : undefined;
              const diff = hasVersion
                ? diffs[c.policy_version_id as string]
                : undefined;

              // A failed check renders from what it says rather than the
              // stored English (lib/policy-event-copy.ts), so the raw
              // resolver error never reads like a security block.
              const policyFailure = describePolicyFailure(c);
              const isPolicyError = policyFailure !== null;
              let policyFailureTitle: string | null = null;
              let policyFailureReason: string | null = null;
              if (policyFailure) {
                const host = policyFailure.host;
                if (policyFailure.kind === "unusable") {
                  policyFailureTitle = host
                    ? tCt("policy_check_unusable_title", { host })
                    : tCt("policy_check_unusable_title_no_host");
                } else {
                  policyFailureTitle = host
                    ? tCt("policy_check_failed_title", { host })
                    : tCt("policy_check_failed_title_no_host");
                  if (policyFailure.reason === "unreachable") {
                    policyFailureReason = tCt(
                      "policy_check_reason_unreachable"
                    );
                  } else if (policyFailure.reason === "private_address") {
                    policyFailureReason = tCt(
                      "policy_check_reason_private_address"
                    );
                  } else if (policyFailure.reason === "timeout") {
                    policyFailureReason = tCt("policy_check_reason_timeout");
                  }
                }
              }
              const detailText =
                policyFailureReason ??
                (c.details && c.details.length > 0
                  ? c.details.join(", ")
                  : null);
              const isWaybackFailed =
                isWaybackAttempt && c.wayback_event === "save_now_failed";
              const showDiffToggle = hasVersion && c.policy_event === "changed";
              return (
                <div className="timeline-change" key={ci}>
                  <span
                    className={`timeline-change-icon ${c.type}${isPolicyError ? " policy-error" : ""}${isWaybackFailed ? " wayback-failed" : ""}`}
                    title={
                      isPolicyError
                        ? tCt("policy_rescrape_failed")
                        : isPolicyEntry
                          ? tCt("policy_change")
                          : isWaybackFailed
                            ? tCt("wayback_save_now_failed")
                            : isWaybackAttempt
                              ? tCt("wayback_save_now")
                              : undefined
                    }
                  >
                    {isPolicyError
                      ? "⚠"
                      : isPolicyEntry
                        ? "📄"
                        : isWaybackFailed
                          ? "⚠"
                          : isWaybackAttempt
                            ? "🕰"
                            : c.type === "added"
                              ? "＋"
                              : c.type === "removed"
                                ? "−"
                                : "~"}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div>
                      {(() => {
                        // Wayback-attempt rows ship structured fields
                        // (`wayback_event`, `target_date`); we localise from
                        // those instead of rendering the English description
                        // that lib/historical-import.ts composed at insert
                        // time. Older rows missing the structured tag still
                        // fall through to the stored description.
                        if (isWaybackAttempt && c.wayback_event) {
                          const quarter =
                            typeof c.target_date === "number"
                              ? formatQuarterLabelClient(c.target_date)
                              : tCt("wayback_attempt_quarter_fallback");
                          if (c.wayback_event === "requested_snapshot") {
                            return tCt("wayback_attempt_requested", {
                              quarter,
                            });
                          }
                          if (c.wayback_event === "save_now_failed") {
                            return tCt("wayback_attempt_save_now_failed", {
                              quarter,
                              error:
                                c.details?.[0] ||
                                tCt("wayback_attempt_save_now_failed_default"),
                            });
                          }
                          if (c.wayback_event === "no_capture") {
                            return tCt("wayback_attempt_no_capture", {
                              quarter,
                            });
                          }
                        }
                        return policyFailureTitle ?? c.description;
                      })()}
                    </div>
                    {detailText && (
                      <div
                        style={{
                          color: "var(--text-3)",
                          fontSize: 11,
                          marginTop: 2,
                        }}
                      >
                        {detailText}
                      </div>
                    )}
                    {isWaybackAttempt && c.save_now_url && (
                      <div style={{ marginTop: 4 }}>
                        <a
                          href={c.save_now_url}
                          rel="noopener noreferrer"
                          style={{
                            fontSize: 12,
                            color: "var(--wayback-accent)",
                            textDecoration: "underline dotted",
                          }}
                          target="_blank"
                        >
                          {tCt("view_requested_capture")}
                        </a>
                      </div>
                    )}

                    {hasVersion && (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 12,
                          marginTop: 6,
                        }}
                      >
                        {showPolicyPreviewToggle && (
                          <button
                            aria-expanded={isPreviewOpen}
                            className="unset-button"
                            onClick={() =>
                              togglePreview(
                                entryKey,
                                c.policy_version_id as string
                              )
                            }
                            style={{
                              cursor: "pointer",
                              fontSize: 12,
                              color: "var(--accent, #2563eb)",
                              textDecoration: "underline dotted",
                            }}
                            type="button"
                          >
                            {isPreviewOpen
                              ? tCt("hide_captured_text")
                              : `${tTimeline("preview_text_button")} ▾`}
                          </button>
                        )}
                        {showPolicyDiffToggle && showDiffToggle && (
                          <button
                            aria-expanded={isDiffOpen}
                            className="unset-button"
                            onClick={() =>
                              toggleDiff(
                                entryKey,
                                c.policy_version_id as string
                              )
                            }
                            style={{
                              cursor: "pointer",
                              fontSize: 12,
                              color: "var(--accent, #2563eb)",
                              textDecoration: "underline dotted",
                            }}
                            type="button"
                          >
                            {isDiffOpen
                              ? `${tTimeline("hide_diff_button")} ▲`
                              : `${tTimeline("show_diff_button")} ▾`}
                          </button>
                        )}
                      </div>
                    )}

                    {hasVersion && isPreviewOpen && (
                      <PolicyVersionPreview state={preview} />
                    )}
                    {showDiffToggle && isDiffOpen && (
                      <PolicyDiffPanel state={diff} />
                    )}
                  </div>
                </div>
              );
            })}
          </>
        )}
        {isWayback && snapshot.wayback_snapshot_url && (
          <div style={{ marginTop: 8 }}>
            <a
              href={snapshot.wayback_snapshot_url}
              rel="noopener noreferrer"
              style={{
                fontSize: 12,
                color: "var(--wayback-accent)",
                textDecoration: "underline dotted",
              }}
              target="_blank"
            >
              {tTimeline("wayback_link")} ↗
            </a>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Meta for each review action. Drives the timeline dot colour, icon,
 * and copy so the kind of acknowledgement (reviewed vs dismissed vs
 * snoozed vs unsnoozed) reads at a glance.
 *
 * `dotClass` on this list reuses timeline-dot states already styled in
 * globals.css (`no-changes`, `has-changes`, `first-sync`) rather than
 * introducing a new palette — dismissed actions borrow the muted
 * no-changes state; explicit reviews use the accent first-sync ring.
 */
const REVIEW_ACTION_META: Record<
  ReviewRow["action"],
  { icon: string; titleKey: string; dotClass: string }
> = {
  reviewed: { icon: "✓", titleKey: "ack_reviewed", dotClass: "first-sync" },
  dismissed: { icon: "✕", titleKey: "ack_dismissed", dotClass: "no-changes" },
  snoozed: { icon: "🔔", titleKey: "ack_snoozed", dotClass: "no-changes" },
  unsnoozed: { icon: "↻", titleKey: "ack_unsnoozed", dotClass: "no-changes" },
};

function formatSnoozeUntil(ts: number, mode: DateFormatMode) {
  // Same shape as formatShortDate above (date-only) — just kept under a
  // distinct name so the call sites read clearly. Routes through the
  // settings-aware shared formatter so a user with the preference set
  // to "ISO" sees `2026-05-09` instead of `9 May 2026` on this row.
  return formatDateWithMode(ts, mode);
}

/**
 * Timeline row for a `change_review_actions` entry. Renders a single line
 * noting what the user did, how many changes were covered at that moment,
 * and — for snoozed rows — when reminders resume.
 *
 * When the row carries a `covered_snapshot_ids` list (populated at write
 * time by `recordReviewAction`), we render each id as a clickable chip that
 * calls `onSnapshotClick` to scroll to + flash the snapshot. Older review
 * rows without the list degrade to just the count.
 */
function ReviewTimelineItem({
  row,
  onSnapshotClick,
  showSnapshotChips = true,
}: {
  row: ReviewRow;
  onSnapshotClick: (snapshotId: string) => void;
  /**
   * Wave I — `flag.detail.timeline.review_snapshot_chips`. When false the
   * row still renders the action header + duration extra; only the
   * "Linked to:" snapshot chip strip is hidden.
   */
  showSnapshotChips?: boolean;
}) {
  const tCt = useTranslations("changelog_timeline");
  // Settings → Appearance → Date format. Read once per render, used
  // by both the snooze-resume line and the timeline-date column below.
  const dateMode = useDateFormat();
  const meta = REVIEW_ACTION_META[row.action] ?? REVIEW_ACTION_META.reviewed;
  const coveredIds = row.covered_snapshot_ids ?? [];
  const coveredBlurb =
    row.covered_count > 0
      ? ` · ${tCt("ack_covered_count", { count: row.covered_count })}`
      : "";

  let extra: string | null = null;
  if (row.action === "snoozed" && row.snooze_until) {
    extra = tCt("ack_snooze_until", {
      date: formatSnoozeUntil(row.snooze_until, dateMode),
    });
  }

  return (
    <div className="timeline-item">
      <div className={`timeline-dot ${meta.dotClass}`} />
      <div className="timeline-date">
        {formatDate(row.scraped_at, dateMode)}
      </div>
      <div className="timeline-card">
        <div className="timeline-card-title" style={{ color: "var(--text-2)" }}>
          <span aria-hidden="true" style={{ marginRight: 6 }}>
            {meta.icon}
          </span>
          {tCt(meta.titleKey)}
          <span style={{ color: "var(--text-3)", fontWeight: "normal" }}>
            {coveredBlurb}
          </span>
        </div>
        {showSnapshotChips && coveredIds.length > 0 && (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 6,
              marginTop: 6,
              alignItems: "center",
            }}
          >
            <span style={{ fontSize: 11, color: "var(--text-3)" }}>
              {tCt("ack_linked_to")}
            </span>
            {coveredIds.map((id, idx) => (
              <button
                className="review-snapshot-chip unset-button"
                key={id}
                onClick={() => onSnapshotClick(id)}
                style={{
                  cursor: "pointer",
                  fontSize: 11,
                  fontWeight: 600,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: "var(--accent-soft, rgba(37, 99, 235, 0.10))",
                  color: "var(--accent, #2563eb)",
                  border: "1px solid var(--accent, #2563eb)",
                }}
                title={tCt("ack_jump_title")}
                type="button"
              >
                {tCt("ack_change_chip", { number: idx + 1 })}
              </button>
            ))}
          </div>
        )}
        {extra && (
          <div style={{ color: "var(--text-3)", fontSize: 12, marginTop: 4 }}>
            {extra}
          </div>
        )}
        {row.note && (
          <div
            style={{
              color: "var(--text-3)",
              fontSize: 12,
              marginTop: 4,
              fontStyle: "italic",
            }}
          >
            “{row.note}”
          </div>
        )}
      </div>
    </div>
  );
}

function PolicyVersionPreview({ state }: { state: PreviewState | undefined }) {
  const tCt = useTranslations("changelog_timeline");
  // Settings-aware date format for the "First seen: …" line below.
  const dateMode = useDateFormat();
  if (!state || state.status === "loading") {
    return (
      <div
        style={{
          fontSize: 12,
          color: "var(--text-3)",
          marginTop: 8,
          display: "flex",
          gap: 6,
          alignItems: "center",
        }}
      >
        <span className="spinner-sm" /> {tCt("preview_loading")}
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div style={{ fontSize: 12, color: "var(--red, #c03)", marginTop: 8 }}>
        ⚠ {state.message}
      </div>
    );
  }

  const { data } = state;
  const text = data.source_text ?? "";
  const truncated = text.length > PREVIEW_MAX_CHARS;
  const shown = truncated ? text.slice(0, PREVIEW_MAX_CHARS) : text;

  return (
    <div style={{ marginTop: 8 }}>
      <div
        style={{
          fontSize: 11,
          color: "var(--text-3)",
          marginBottom: 4,
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <span>
          {tCt("preview_word_count", { count: data.source_word_count })}
          {data.source_origin
            ? ` · ${tCt("preview_via_origin", { origin: data.source_origin })}`
            : ""}
        </span>
        {data.source_final_url && (
          <a
            href={data.source_final_url}
            rel="noopener noreferrer"
            style={{ color: "var(--text-3)", textDecoration: "underline" }}
            target="_blank"
          >
            {tCt("preview_source_url")}
          </a>
        )}
        {data.archive_url && (
          <a
            href={data.archive_url}
            rel="noopener noreferrer"
            style={{ color: "var(--text-3)", textDecoration: "underline" }}
            target="_blank"
            title={tCt("open_archive_title")}
          >
            {tCt("preview_wayback_backup")}
          </a>
        )}
        <span>
          {tCt("preview_first_seen", {
            date: formatDate(data.first_fetched_at, dateMode),
          })}
        </span>
      </div>
      <pre
        style={{
          margin: 0,
          padding: 10,
          background: "var(--surface-1)",
          border: "1px solid var(--border)",
          borderRadius: 6,
          fontSize: 12,
          lineHeight: 1.45,
          maxHeight: 320,
          overflow: "auto",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
        }}
      >
        {shown || tCt("preview_empty")}
      </pre>
      {truncated && (
        <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>
          {tCt("preview_truncated", {
            shown: PREVIEW_MAX_CHARS,
            total: text.length,
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Git-style unified diff between a policy version and its predecessor.
 * Fetched on demand via GET /api/policy/version/[id]/diff. Renders each
 * line as a monospace row with added/removed backgrounds; paired lines
 * additionally highlight the specific words that changed, so policy
 * rewrites don't drown the view in whole-paragraph flips.
 */
function PolicyDiffPanel({ state }: { state: DiffState | undefined }) {
  const tCt = useTranslations("changelog_timeline");
  // Settings-aware date format for the "Comparing X → Y" line below.
  const dateMode = useDateFormat();
  if (!state || state.status === "loading") {
    return (
      <div
        style={{
          fontSize: 12,
          color: "var(--text-3)",
          marginTop: 8,
          display: "flex",
          gap: 6,
          alignItems: "center",
        }}
      >
        <span className="spinner-sm" /> {tCt("diff_computing")}
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 8 }}>
        ⚠ {state.message}
      </div>
    );
  }

  const { data } = state;
  const { stats, lines } = data;
  const shown =
    lines.length > DIFF_MAX_LINES ? lines.slice(0, DIFF_MAX_LINES) : lines;
  const overflow = lines.length > DIFF_MAX_LINES;

  if (stats.added === 0 && stats.removed === 0) {
    return (
      <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 8 }}>
        {tCt("diff_no_differences")}
      </div>
    );
  }

  return (
    <div style={{ marginTop: 8 }}>
      <div
        style={{
          fontSize: 11,
          color: "var(--text-3)",
          marginBottom: 4,
          display: "flex",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <span>
          <span className="policy-diff-added-chip">+{stats.added}</span>{" "}
          <span className="policy-diff-removed-chip">−{stats.removed}</span>{" "}
          {tCt("diff_unchanged_count", { count: stats.unchanged })}
        </span>
        <span>
          {tCt("diff_comparing", {
            from: formatDate(data.previous.first_fetched_at, dateMode),
            to: formatDate(data.current.first_fetched_at, dateMode),
          })}
        </span>
        {stats.truncated && (
          <span style={{ color: "var(--orange, #c85c27)" }}>
            {tCt("diff_truncated_note")}
          </span>
        )}
      </div>
      <section aria-label={tCt("diff_view_aria")} className="policy-diff-view">
        {shown.map((line, idx) => (
          <div
            className={`policy-diff-line policy-diff-line-${line.type}`}
            key={idx}
          >
            <span aria-hidden="true" className="policy-diff-gutter">
              {line.type === "added"
                ? "+"
                : line.type === "removed"
                  ? "−"
                  : " "}
            </span>
            <span className="policy-diff-content">
              {line.words
                ? line.words.map((w, wi) => (
                    <span
                      className={`policy-diff-word policy-diff-word-${w.type}`}
                      key={wi}
                    >
                      {w.text}
                    </span>
                  ))
                : line.text || "\u00A0"}
            </span>
          </div>
        ))}
      </section>
      {overflow && (
        <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>
          {tCt("diff_overflow", {
            shown: DIFF_MAX_LINES,
            total: lines.length,
          })}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────
// History stats strip
// ─────────────────────────────────────────────

/**
 * Shape returned by GET /api/apps/[id]/history-stats. Kept loose on purpose
 * so a future additive field on the server doesn't force a client redeploy
 * in lockstep; the widget only reaches for fields it knows about.
 */
interface HistoryStatsResponse {
  appId: string;
  categoryTrend: {
    totalAdded: number;
    totalRemoved: number;
    netChange: number;
    buckets: Array<{
      startMs: number;
      endMs: number;
      label: string;
      added: number;
      removed: number;
    }>;
  };
  quarterly: Array<{
    startMs: number;
    endMs: number;
    label: string;
    changeEvents: number;
    changeEntries: number;
  }>;
}

type HistoryStatsState =
  | { status: "loading" }
  | { status: "loaded"; data: HistoryStatsResponse }
  | { status: "error"; message: string };

/**
 * Aggregated history widgets rendered above the timeline:
 *   - Category trend  : quarterly +/− bars pulled from the diff entries.
 *   - Changes/quarter : minimal sparkline of rows-with-changes per bucket.
 *
 * Both are driven by the same quarterly buckets computed server-side by
 * `computeCategoryTrend` / `computeQuarterlyChanges`, so the x-axes line
 * up exactly and users can visually match "that big bar" to "that spike".
 */
function HistoryStatsStrip({
  appId,
  showPresets = true,
  showLegend = true,
}: {
  appId: string;
  /** Wave I — toggle the 30d/90d/6m preset buttons. */
  showPresets?: boolean;
  /** Wave I — toggle the chart legend. */
  showLegend?: boolean;
}) {
  const tCt = useTranslations("changelog_timeline");
  const [state, setState] = useState<HistoryStatsState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetch(`/api/apps/${encodeURIComponent(appId)}/history-stats`)
      .then(async (res) => {
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          throw new Error(data?.error ?? `Request failed (${res.status})`);
        }
        return (await res.json()) as HistoryStatsResponse;
      })
      .then((data) => {
        if (!cancelled) {
          setState({ status: "loaded", data });
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setState({
            status: "error",
            message:
              error instanceof Error ? error.message : tCt("load_stats_failed"),
          });
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t* is a stable next-intl translator; including it forces a re-run on every render
  }, [appId]);

  if (state.status === "loading") {
    return (
      <div
        className="history-stats history-stats-loading"
        style={{ margin: "0 0 16px" }}
      >
        <div
          style={{
            fontSize: 12,
            color: "var(--text-3)",
            display: "flex",
            gap: 6,
            alignItems: "center",
          }}
        >
          <span className="spinner-sm" /> {tCt("stats_quarterly_loading")}
        </div>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div
        className="history-stats history-stats-error"
        style={{ margin: "0 0 16px" }}
      >
        <div style={{ fontSize: 12, color: "var(--text-3)" }}>
          {tCt("stats_quarterly_failed", { message: state.message })}
        </div>
      </div>
    );
  }

  const { categoryTrend, quarterly } = state.data;
  const hasAnyData =
    categoryTrend.totalAdded +
      categoryTrend.totalRemoved +
      quarterly.reduce((acc, q) => acc + q.changeEvents, 0) >
    0;

  if (!hasAnyData) {
    return null;
  }

  return (
    <div
      className="history-stats"
      style={{
        // AppChangeTimeline now owns the whole strip. The quarterly
        // sparkline ("Label changes per quarter") was removed because
        // it duplicated information the main stacked-area chart
        // already showed more clearly — you could already see
        // added/removed by bucket on the timeline, and the rollup by
        // quarter just added visual noise below it.
        margin: "0 0 16px",
        padding: 12,
        border: "1px solid var(--border)",
        borderRadius: 8,
        background: "var(--surface-1)",
      }}
    >
      <AppChangeTimeline
        appId={appId}
        showLegend={showLegend}
        showPresets={showPresets}
      />
    </div>
  );
}
